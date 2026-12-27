import type { TFile } from 'obsidian';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/build/pdf.mjs';
import type { AnnotationSink, DocumentAnnotation } from '../../document-core/annotations.js';
import type {
  DocumentCapability,
  DocumentDescriptor,
  DocumentLocation,
  DocumentOcr,
  DocumentSession,
  DocumentViewport,
  OutlineItem,
} from '../../document-core/document.js';
import type { DocumentEditingCapabilities } from '../../document-core/editable-document.js';
import { DocumentCancelledError, DocumentOpenError } from '../../document-core/errors.js';
import type { BaseToken, NativeEditableSaveSession } from '../../document-core/save-coordinator.js';
import type { PdfAnnotationCapabilities } from './pdf-annotation-capabilities.js';
import type { PdfAnnotationEditor } from './pdf-annotation-editor.js';
import { extractAnnotations } from './pdf-annotations.js';
import { renderAreaImage } from './pdf-area-image.js';
import { PdfEditableSession } from './pdf-editable-session.js';
import { isPdfAbortFailure, mapPdfOutline } from './pdf-mappers.js';
import { savePdfWithPosition, type PdfReadingPosition } from './pdf-reading-position.js';
import type { PdfRuntime } from './pdf-runtime.js';
import { PdfTextSearch } from './pdf-text-search.js';

const PDF_READ_CAPABILITIES: readonly DocumentCapability[] = [
  'page-previews',
  'page-navigation',
  'zoom',
  'page-layout',
  'reading-colors',
  'outline',
  'text-search',
  'text-selection',
  'selection-translation',
  'existing-annotations',
];

interface PdfPreviewViewport extends DocumentViewport {
  previewRendered?(pageNumber: number, pdfPage: PDFPageProxy): void;
}

export type PdfViewportFactory = (
  pdf: PDFDocumentProxy,
  pdfjsViewer: PdfRuntime['pdfjsViewer'],
  textSearch: PdfTextSearch,
  context: PdfViewportContext,
) => DocumentViewport | Promise<DocumentViewport>;

export interface PdfViewportContext {
  readonly annotationCapabilities: PdfAnnotationCapabilities;
  readonly sourcePath: string;
}

interface PdfSessionAnnotationAccess {
  readonly ocr?: DocumentOcr | undefined;
  readonly annotationCapabilities: PdfAnnotationCapabilities;
  readonly readingPosition?: PdfReadingPosition;
  readonly viewportFactory: PdfViewportFactory;
  readonly openedBaseToken?: BaseToken | null;
}

export class PdfDocumentSession implements DocumentSession {
  readonly descriptor: DocumentDescriptor;
  readonly ocr?: DocumentOcr;
  readonly initialReadingPosition: DocumentLocation | null;
  readonly annotationCacheKey: string;
  readonly capabilities: ReadonlySet<DocumentCapability>;
  readonly annotationCapabilities: PdfAnnotationCapabilities;
  readonly editingCapabilities: DocumentEditingCapabilities;

  private closePromise: Promise<void> | null = null;
  private search: PdfTextSearch | null = null;
  private editableSession: PdfEditableSession | null = null;
  private createdViewport: PdfPreviewViewport | null = null;

  constructor(
    private readonly file: TFile,
    private readonly pdf: PDFDocumentProxy,
    private readonly pdfjsViewer: PdfRuntime['pdfjsViewer'],
    private readonly annotationAccess: PdfSessionAnnotationAccess,
  ) {
    this.descriptor = Object.freeze({
      path: file.path,
      name: file.name,
      fingerprint: pdf.fingerprints[0] ?? file.path,
      pageCount: pdf.numPages,
    });
    // The primary PDF ID survives incremental saves. Reuse the digest the
    // adapter already computed and expire quotes from older extractors.
    const revision =
      annotationAccess.openedBaseToken?.sha256 ??
      pdf.fingerprints[1] ??
      this.descriptor.fingerprint;
    this.annotationCacheKey = `pdf-markup-6:${revision}`;
    const capabilities = new Set(PDF_READ_CAPABILITIES);
    if (annotationAccess.annotationCapabilities.readOnlyReason === null) {
      capabilities.add('annotation-write');
      if (annotationAccess.ocr !== undefined) {
        this.ocr = annotationAccess.ocr;
        capabilities.add('ocr');
      }
    }
    this.capabilities = capabilities;
    this.annotationCapabilities = annotationAccess.annotationCapabilities;
    this.initialReadingPosition = annotationAccess.readingPosition?.location ?? null;
    this.editingCapabilities = annotationAccess.annotationCapabilities.editing;
  }

  async getOutline(): Promise<readonly OutlineItem[]> {
    this.assertOpen();
    try {
      const outline = await this.pdf.getOutline();
      this.assertOpen();
      const mapped = await mapPdfOutline(this.pdf, outline);
      this.assertOpen();
      return mapped;
    } catch (cause) {
      if (cause instanceof DocumentOpenError) throw cause;
      if (isPdfAbortFailure(cause)) {
        throw new DocumentCancelledError(
          this.file.path,
          'Reading this PDF outline was cancelled.',
          cause,
        );
      }
      throw new DocumentOpenError(
        this.file.path,
        'Could not read this PDF outline. Try again.',
        cause,
      );
    }
  }

  async renderPagePreview(
    index: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
  ): Promise<void> {
    this.assertOpen();
    const page = await this.pdf.getPage(index + 1);
    if (signal.aborted) return;
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 448 / Math.max(width, height) });
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const task = page.render({ canvas, viewport, annotationMode: 0 });
    const cancel = (): void => {
      task.cancel();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await task.promise;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (this.closePromise === null) {
        if (this.createdViewport?.previewRendered !== undefined)
          this.createdViewport.previewRendered(index + 1, page);
        else page.cleanup();
      }
    }
  }

  async renderAreaImage(
    annotation: DocumentAnnotation,
    doc: Document,
    thumbnail = false,
  ): Promise<Blob> {
    this.assertOpen();
    if (this.annotationCapabilities.canCopyText !== true)
      throw new Error('This PDF does not allow copying.');
    return renderAreaImage(this.pdf, annotation, doc, thumbnail);
  }

  async listAnnotations(signal: AbortSignal, sink: AnnotationSink): Promise<void> {
    this.assertOpen();
    try {
      let incomplete: DocumentOpenError | undefined;
      await extractAnnotations(this.pdf, signal, sink, (pageNumber, cause) => {
        incomplete ??= new DocumentOpenError(
          this.file.path,
          `Could not read annotations on page ${String(pageNumber)}. Try reopening the PDF.`,
          cause,
        );
        console.error('[abyss-documents] Could not read PDF annotations', { pageNumber, cause });
      });
      this.assertOpen();
      if (incomplete !== undefined) throw incomplete;
    } catch (cause) {
      if (signal.aborted || isPdfAbortFailure(cause)) {
        throw new DocumentCancelledError(
          this.file.path,
          'Reading PDF annotations was cancelled.',
          cause,
        );
      }
      if (cause instanceof DocumentOpenError) throw cause;
      throw new DocumentOpenError(
        this.file.path,
        'Could not read annotations from this PDF. Try reopening it.',
        cause,
      );
    }
  }

  async createViewport(): Promise<DocumentViewport> {
    this.assertOpen();
    this.search ??= new PdfTextSearch(this.pdf);
    let viewport: DocumentViewport;
    try {
      const context = this.viewportContext();
      viewport = await this.annotationAccess.viewportFactory(
        this.pdf,
        this.pdfjsViewer,
        this.search,
        context,
      );
    } catch (cause) {
      if (this.closePromise !== null) throw this.cancelled(cause);
      if (cause instanceof DocumentOpenError) throw cause;
      if (isPdfAbortFailure(cause)) {
        throw new DocumentCancelledError(
          this.file.path,
          'Creating this PDF view was cancelled.',
          cause,
        );
      }
      throw new DocumentOpenError(
        this.file.path,
        'Could not create this PDF view. Try reopening the document.',
        cause,
      );
    }
    if (this.closePromise !== null) {
      let destroyFailure: unknown;
      try {
        await viewport.destroy();
      } catch (cause) {
        destroyFailure = cause;
      }
      throw this.cancelled(destroyFailure);
    }
    this.createdViewport = viewport;
    return viewport;
  }

  private viewportContext(): PdfViewportContext {
    return {
      annotationCapabilities: this.annotationCapabilities,
      sourcePath: this.descriptor.path,
    };
  }

  createNativeEditableSession(
    onRevision: (revision: number) => void,
  ): NativeEditableSaveSession | null {
    if (this.editableSession !== null) return this.editableSession;
    const openedBaseToken = this.annotationAccess.openedBaseToken ?? null;
    if (
      openedBaseToken === null ||
      this.createdViewport === null ||
      this.annotationCapabilities.readOnlyReason !== null
    )
      return null;
    const editor = annotationEditorOf(this.createdViewport);
    if (editor === null) return null;
    const codec = this.annotationAccess.readingPosition;
    this.editableSession = new PdfEditableSession(
      this.descriptor.path,
      openedBaseToken,
      codec === undefined
        ? editor
        : {
            onDirty: (listener) => editor.onDirty(listener),
            save: (signal, position) => editor.save(signal, position),
            position: {
              codec,
              viewport: this.createdViewport,
              saveOnly: (json) => savePdfWithPosition(this.pdf, json, true),
            },
          },
      onRevision,
    );
    return this.editableSession;
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    this.editableSession?.destroy();
    this.editableSession = null;
    this.createdViewport = null;
    this.search?.dispose();
    this.search = null;

    // PDF.js 6.5 rejects cleanup() while any page is rendering. Destroying
    // the loading task cancels those renders and releases the document and worker.
    // https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/api.js
    try {
      await this.pdf.loadingTask.destroy();
    } catch (failure) {
      throw new DocumentOpenError(
        this.file.path,
        'Could not close this PDF cleanly. Restart Obsidian before reopening it.',
        failure,
      );
    }
  }

  private assertOpen(): void {
    if (this.closePromise !== null) throw this.cancelled();
  }

  private cancelled(cause?: unknown): DocumentCancelledError {
    return new DocumentCancelledError(
      this.file.path,
      'This PDF session is already closed. Open the document again.',
      cause,
    );
  }
}

function annotationEditorOf(viewport: DocumentViewport): PdfAnnotationEditor | null {
  const candidate = viewport as DocumentViewport & { readonly annotationEditor?: unknown };
  const editor = candidate.annotationEditor as Partial<PdfAnnotationEditor> | null | undefined;
  return typeof editor?.save === 'function' && typeof editor.onDirty === 'function'
    ? (editor as PdfAnnotationEditor)
    : null;
}
