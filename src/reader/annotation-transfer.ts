import { EditorView } from '@codemirror/view';
import {
  MarkdownView,
  type Editor,
  type FileManager,
  type MarkdownFileInfo,
  type TFile,
  type Workspace,
} from 'obsidian';
import {
  isConvertibleAnnotationType,
  type DocumentAnnotation,
} from '../document-core/annotations.js';
import { DEFAULT_PALETTE, type AnnotationPaletteEntry } from '../settings.js';
import { annotationTypeLabel } from './annotation-label.js';
import { formatAnnotation, unwrapLines } from './annotation-template.js';

export interface AnnotationHrefReference {
  readonly page?: number;
  readonly id?: string;
}

export type AnnotationHrefResolution =
  | {
      readonly status: 'resolved';
      readonly annotation: DocumentAnnotation;
    }
  | { readonly status: 'unresolved' }
  | { readonly status: 'ambiguous'; readonly candidates: readonly DocumentAnnotation[] };

export interface AnnotationTransfer {
  readonly href: string;
  readonly markdown: string;
  readonly plain: string;
}

type AttachmentManager = Pick<FileManager, 'generateMarkdownLink'> &
  Partial<Pick<FileManager, 'getAvailablePathForAttachment' | 'trashFile'>>;
export type AreaRenderer = (annotation: DocumentAnnotation) => Promise<Blob>;

export interface AnnotationTransferContext {
  readonly fileManager: AttachmentManager;
  readonly image?: string;
  readonly sourcePath: string;
  readonly palette?: readonly AnnotationPaletteEntry[] | undefined;
}

export class SavedAttachmentError extends Error {}

export interface AnnotationTransferFailure {
  readonly action: 'copy' | 'insert';
  readonly annotation: string;
  readonly file: string;
  readonly cause: unknown;
}

export interface AnnotationTransferServiceOptions {
  readonly fileManager: AttachmentManager;
  readonly workspace: Pick<Workspace, 'activeEditor' | 'getMostRecentLeaf'> &
    Partial<Pick<Workspace, 'getLeavesOfType'>>;
  readonly clipboard: Pick<Clipboard, 'writeText'>;
  readonly template: () => string;
  readonly palette?: () => readonly AnnotationPaletteEntry[];
  readonly onFailure: (failure: AnnotationTransferFailure) => void;
}

interface ImageTarget {
  readonly note: TFile;
  readonly editor: NonNullable<MarkdownFileInfo['editor']>;
  readonly backlink: AnnotationLinkTarget;
  readonly check: () => void;
}

function insertMarkdown(editor: Editor, markdown: string, cursor = editor.getCursor()): void {
  if (!markdown.startsWith('> [!')) {
    editor.replaceRange(markdown, cursor);
    return;
  }
  const { line, ch } = cursor;
  let block = markdown;
  if (ch > 0) block = `\n\n${block}`;
  else if (line > 0 && editor.getLine(line - 1).length > 0) block = `\n${block}`;
  let tail = '';
  if (ch < editor.getLine(line).length) tail = paragraphBreak(block);
  else if (needsBlankLine(editor, line, block)) tail = '\n';
  editor.replaceRange(block + tail, cursor);
  if (block.endsWith('\n')) {
    editor.setCursor({ line: line + block.split('\n').length - 1, ch: 0 });
    editor.focus();
  }
}

function paragraphBreak(block: string): string {
  if (block.endsWith('\n\n')) return '';
  return block.endsWith('\n') ? '\n' : '\n\n';
}

function needsBlankLine(editor: Editor, line: number, block: string): boolean {
  return (
    !block.endsWith('\n') && line + 1 < editor.lineCount() && editor.getLine(line + 1).length > 0
  );
}

function editableView(target: EventTarget | null): EditorView | null {
  const view = target === null ? null : EditorView.findFromDOM(target as HTMLElement);
  return view === null || view.state.readOnly || !view.state.facet(EditorView.editable)
    ? null
    : view;
}

interface DropTarget {
  readonly view: EditorView;
  readonly editor: Editor;
  readonly info: MarkdownFileInfo;
  readonly offset: number;
}

interface AreaOptions {
  readonly renderArea: AreaRenderer | undefined;
  readonly check?: (() => void) | undefined;
  readonly saved?: (path: string) => void;
}

interface PendingDrop {
  readonly token: string;
  readonly file: TFile;
  readonly resolve: () => Promise<DocumentAnnotation>;
  readonly renderArea: AreaRenderer | undefined;
  readonly abort: AbortController;
}

async function copyAreaImage(doc: Document, render: () => Promise<Blob>): Promise<void> {
  const owner = doc.defaultView;
  const clipboard = owner?.navigator.clipboard;
  if (typeof owner?.ClipboardItem !== 'function' || typeof clipboard?.write !== 'function')
    throw new Error('Image clipboard unavailable. Save as PNG instead.');
  // Start the write within the user gesture, before PDF.js finishes the crop.
  await clipboard.write([new owner.ClipboardItem({ 'image/png': render() })]);
}

export class AnnotationTransferService {
  private lastFailureKey: string | null = null;
  constructor(private readonly options: AnnotationTransferServiceOptions) {}

  build(annotation: DocumentAnnotation, file: TFile): AnnotationTransfer {
    return buildAnnotationTransfer(annotation, file, this.options.template(), {
      fileManager: this.options.fileManager,
      sourcePath: '',
      palette: this.options.palette?.(),
    });
  }

  private pending: PendingDrop | null = null;

  clearDrop(): void {
    this.pending?.abort.abort();
    this.pending = null;
  }

  deferDrop(
    data: DataTransfer,
    doc: Document,
    source: Pick<PendingDrop, 'file' | 'resolve' | 'renderArea'>,
  ): void {
    this.clearDrop();
    const token = crypto.randomUUID();
    data.setData(PENDING_DRAG_TYPE, token);
    const abort = new AbortController();
    this.pending = { token, ...source, abort };
    doc.addEventListener(
      'dragend',
      () => {
        this.clearDrop();
      },
      {
        capture: true,
        once: true,
        signal: abort.signal,
      },
    );
  }

  readonly drop = (event: DragEvent, editor: Editor, info: MarkdownFileInfo): void => {
    const data = event.dataTransfer;
    if (event.defaultPrevented || data === null) return;
    const pending = this.pending?.token === data.getData(PENDING_DRAG_TYPE) ? this.pending : null;
    if (pending === null && data.getData(CALLOUT_DRAG_TYPE) !== '1') return;
    const view = editableView(event.target);
    if (view === null) return;
    // Allow an estimated position on empty lines, where an exact hit can be unavailable.
    const offset = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    event.preventDefault();
    if (pending === null) {
      insertMarkdown(editor, data.getData('text/markdown'), editor.offsetToPos(offset));
      return;
    }
    this.clearDrop();
    void this.finishDrop(pending, { view, editor, info, offset }).catch((cause: unknown) => {
      this.options.onFailure({ action: 'insert', annotation: '', file: pending.file.path, cause });
    });
  };

  private async finishDrop(
    pending: PendingDrop,
    { view, editor, info, offset }: DropTarget,
  ): Promise<void> {
    const note = info.file;
    if (note === null) throw new Error('Open a Markdown note.');
    const path = note.path;
    const original = view.state.doc;
    const check = (): void => {
      if (
        !view.dom.isConnected ||
        info.file !== note ||
        note.path !== path ||
        view.state.doc !== original ||
        view.state.readOnly
      )
        throw new Error('The destination note changed.');
    };
    const annotation = await pending.resolve();
    check();
    await this.deliver(annotation, pending.file, path, {
      renderArea: pending.renderArea,
      check,
      write: (text) => {
        insertMarkdown(editor, text, editor.offsetToPos(offset));
      },
    });
  }

  private async deliver(
    annotation: DocumentAnnotation,
    file: TFile,
    path: string,
    { renderArea, check, write }: AreaOptions & { write: (text: string) => void | Promise<void> },
  ): Promise<void> {
    const context = {
      fileManager: this.options.fileManager,
      sourcePath: path,
      palette: this.options.palette?.(),
    };
    const template = this.options.template();
    let savedPath: string | undefined;
    try {
      const text =
        annotation.type === 'area' && renderArea !== undefined
          ? await annotationWithAttachment(annotation, file, template, {
              ...context,
              renderArea,
              check,
              saved: (saved) => {
                savedPath = saved;
              },
            })
          : buildAnnotationTransfer(annotation, file, template, context).markdown;
      check?.();
      await write(text);
    } catch (cause) {
      if (savedPath === undefined) throw cause;
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new SavedAttachmentError(`${reason} The image was saved to ${savedPath}.`);
    }
  }

  async copyAnnotation(
    annotation: DocumentAnnotation,
    file: TFile,
    doc?: Document,
    renderArea?: AreaRenderer,
  ): Promise<void> {
    try {
      const clipboard = doc?.defaultView?.navigator.clipboard ?? this.options.clipboard;
      const notePath = doc === undefined ? undefined : this.windowEditor(doc)?.file?.path;
      const path = renderArea === undefined ? '' : (notePath ?? file.path);
      await this.deliver(annotation, file, path, {
        renderArea,
        write: (text) => clipboard.writeText(text),
      });
      this.lastFailureKey = null;
    } catch (cause) {
      this.reportFailure('copy', annotation, file, cause);
    }
  }

  async copyAnnotationQuote(
    annotation: DocumentAnnotation,
    file: TFile,
    doc?: Document,
  ): Promise<void> {
    if (annotation.selectedText === null) return;
    try {
      await (doc?.defaultView?.navigator.clipboard ?? this.options.clipboard).writeText(
        isConvertibleAnnotationType(annotation.type)
          ? unwrapLines(annotation.selectedText)
          : annotation.selectedText,
      );
      this.lastFailureKey = null;
    } catch (cause) {
      this.reportFailure('copy', annotation, file, cause);
    }
  }

  async copyAnnotationLink(
    annotation: DocumentAnnotation,
    file: TFile,
    doc?: Document,
  ): Promise<void> {
    try {
      const link = generateAnnotationLink(
        file,
        annotationLinkTarget(annotation),
        this.options.fileManager,
        '',
      );
      await (doc?.defaultView?.navigator.clipboard ?? this.options.clipboard).writeText(link);
      this.lastFailureKey = null;
    } catch (cause) {
      this.reportFailure('copy', annotation, file, cause);
    }
  }

  insertAnnotationIntoActiveMarkdown(
    annotation: DocumentAnnotation,
    file: TFile,
    doc?: Document,
    renderArea?: AreaRenderer,
  ): void {
    try {
      if (doc !== undefined && renderArea !== undefined) {
        const target = this.imageTarget(doc, annotation);
        const cursor = target.editor.getCursor();
        void this.deliver(annotation, file, target.note.path, {
          renderArea,
          check: target.check,
          write: (text) => {
            insertMarkdown(target.editor, text, cursor);
            this.lastFailureKey = null;
          },
        }).catch((cause: unknown) => {
          this.reportFailure('insert', annotation, file, cause);
        });
        return;
      }
      const active = doc === undefined ? this.markdownEditor() : this.windowEditor(doc);
      if (active?.editor === undefined || active.file === null)
        throw new DOMException('No active Markdown editor is available.', 'InvalidStateError');
      const transfer = buildAnnotationTransfer(annotation, file, this.options.template(), {
        fileManager: this.options.fileManager,
        sourcePath: active.file.path,
        palette: this.options.palette?.(),
      });
      insertMarkdown(active.editor, transfer.markdown);
      if (active === this.options.workspace.activeEditor) active.editor.focus();
      this.lastFailureKey = null;
    } catch (cause) {
      this.reportFailure('insert', annotation, file, cause);
    }
  }

  async transferAreaImage(
    annotation: DocumentAnnotation,
    file: TFile,
    action: 'copy' | 'save' | 'insert',
    { doc, render }: { doc: Document; render: () => Promise<Blob> },
  ): Promise<TFile | null> {
    if (annotation.type !== 'area' || annotation.anchor.kind !== 'fixed-page')
      throw new Error('Select an area annotation.');
    if (action === 'copy') {
      await copyAreaImage(doc, render);
      return null;
    }
    const target = action === 'insert' ? this.imageTarget(doc, annotation) : null;
    const sourcePath = target?.note.path ?? file.path;
    const image = await saveAreaAttachment(annotation, file, {
      fileManager: this.options.fileManager,
      sourcePath,
      renderArea: render,
      check: target?.check,
    });
    return target === null ? image : this.insertAreaImage(target, image, file);
  }

  private insertAreaImage(target: ImageTarget, image: TFile, file: TFile): TFile {
    try {
      target.check();
      const manager = this.options.fileManager;
      const embed = manager.generateMarkdownLink(image, target.note.path).replace(/^!/u, '');
      const link = generateAnnotationLink(file, target.backlink, manager, target.note.path);
      target.editor.replaceRange(`!${embed}\n${link}`, target.editor.getCursor());
      return target.note;
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`${reason} The image was saved to ${image.path}.`);
    }
  }

  private imageTarget(doc: Document, annotation: DocumentAnnotation): ImageTarget {
    const backlink = annotationLinkTarget(annotation);
    const view = this.windowEditor(doc);
    if (view?.editor === undefined || view.file === null)
      throw new Error('Open one Markdown note in this window.');
    const { editor, file: note } = view;
    const path = note.path;
    const snapshot = editor.getValue();
    const check = (): void => {
      const current = this.windowEditor(doc);
      if (
        current?.file !== note ||
        current.editor !== editor ||
        note.path !== path ||
        editor.getValue() !== snapshot
      )
        throw new Error('The destination note changed.');
    };
    return { backlink, note, editor, check };
  }

  private windowEditor(doc: Document): MarkdownFileInfo | null {
    const recent = this.markdownEditor();
    if (recent instanceof MarkdownView && recent.containerEl.doc === doc) return recent;
    const views = this.options.workspace
      .getLeavesOfType?.('markdown')
      .map(({ view }) => view)
      .filter(
        (view): view is MarkdownView =>
          view instanceof MarkdownView && view.containerEl.doc === doc,
      );
    if (recent !== null) {
      const match = views?.find(
        (view) => view.file === recent.file && view.editor === recent.editor,
      );
      if (match !== undefined) return match;
    }
    return views?.length === 1 ? (views[0] ?? null) : null;
  }

  private markdownEditor(): MarkdownFileInfo | null {
    const active = this.options.workspace.activeEditor;
    if (active?.editor !== undefined && active.file !== null) return active;
    const recent = this.options.workspace.getMostRecentLeaf()?.view;
    if (recent instanceof MarkdownView && recent.file !== null) return recent;
    return null;
  }

  private reportFailure(
    action: AnnotationTransferFailure['action'],
    annotation: DocumentAnnotation,
    file: TFile,
    cause: unknown,
  ): void {
    const identity = annotationIdentity(annotation);
    const reason = cause instanceof Error ? cause.message : String(cause);
    const key = `${action}\u0000${file.path}\u0000${identity}\u0000${reason}`;
    if (key === this.lastFailureKey) return;
    this.lastFailureKey = key;
    this.options.onFailure({ action, annotation: identity, file: file.path, cause });
  }
}

interface AnnotationLinkTarget {
  readonly href: string;
  readonly page?: number;
}

function annotationLinkId({ identity }: DocumentAnnotation): string | null {
  if (identity.kind !== 'stable') return null;
  return identity.linkId === undefined ? identity.id : identity.linkId;
}

export function annotationLinkTarget(annotation: DocumentAnnotation): AnnotationLinkTarget {
  const id = annotationLinkId(annotation);
  if (id === null)
    throw new DOMException('Save the PDF annotation before creating a link.', 'InvalidStateError');
  if (annotation.anchor.kind === 'reflowable-text' && annotation.anchor.location !== undefined)
    return { href: `#annotation=${encodeURIComponent(id)}` };
  if (annotation.anchor.kind !== 'fixed-page')
    throw new DOMException(
      'A fixed-page PDF annotation is required before creating a link.',
      'InvalidStateError',
    );
  const page = annotation.anchor.pageIndex + 1;
  return { href: `#page=${page}&annotation=${encodeURIComponent(id)}`, page };
}

export function parseAnnotationHref(value: string): AnnotationHrefReference | null {
  const book = /^#?annotation=([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/iu.exec(value);
  if (book?.[1] !== undefined) return { id: book[1] };
  const match = /^#?page=([1-9]\d*)(?:&annotation=([^&#\s]+))?$/u.exec(value);
  if (match === null) return null;
  const page = Number(match[1]);
  if (!Number.isSafeInteger(page)) return null;
  if (match[2] === undefined) return { page };
  try {
    return { page, id: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}

export function resolveAnnotationHref(
  reference: AnnotationHrefReference,
  annotations: readonly DocumentAnnotation[],
): AnnotationHrefResolution {
  const { id } = reference;
  if (id === undefined) return { status: 'unresolved' };
  const candidates = annotations.filter(
    (annotation) =>
      (annotation.anchor.kind === 'fixed-page'
        ? annotation.anchor.pageIndex + 1 === reference.page
        : reference.page === undefined) && annotationLinkId(annotation) === id,
  );
  if (candidates.length > 1) return { status: 'ambiguous', candidates };
  const annotation = candidates[0];
  return annotation === undefined ? { status: 'unresolved' } : { status: 'resolved', annotation };
}

function generateAnnotationLink(
  file: TFile,
  target: AnnotationLinkTarget,
  fileManager: AnnotationTransferContext['fileManager'],
  sourcePath: string,
): string {
  const title = file.basename.replace(/[\n\r|[\]]/gu, ' ').trim();
  return fileManager
    .generateMarkdownLink(
      file,
      sourcePath,
      target.href,
      target.page === undefined ? title : `${title}, p. ${target.page}`,
    )
    .replace(/^!/u, '');
}

export function buildAnnotationTransfer(
  annotation: DocumentAnnotation,
  file: TFile,
  template: string,
  context: AnnotationTransferContext,
): AnnotationTransfer {
  const target = annotationLinkTarget(annotation);
  const link = generateAnnotationLink(file, target, context.fileManager, context.sourcePath);
  const markdown = renderAnnotationMarkdown(annotation, template, link, {
    file,
    palette: context.palette,
    image: context.image,
  });
  return Object.freeze({ href: target.href, markdown, plain: markdown });
}

type AreaAttachment = AnnotationTransferContext &
  AreaOptions & { readonly renderArea: AreaRenderer };

async function saveAreaAttachment(
  annotation: DocumentAnnotation,
  file: TFile,
  { fileManager: manager, sourcePath, renderArea: render, check }: AreaAttachment,
): Promise<TFile> {
  if (
    annotation.anchor.kind !== 'fixed-page' ||
    manager.getAvailablePathForAttachment === undefined
  )
    throw new Error('Attachment storage is unavailable.');
  const data = await (await render(annotation)).arrayBuffer();
  check?.();
  const name = `${file.basename} - page ${annotation.anchor.pageIndex + 1}.png`;
  const path = await manager.getAvailablePathForAttachment(name, sourcePath);
  check?.();
  return file.vault.createBinary(path, data);
}

export async function annotationWithAttachment(
  annotation: DocumentAnnotation,
  file: TFile,
  template: string,
  context: AreaAttachment,
): Promise<string> {
  const format = (image: string): string =>
    buildAnnotationTransfer(annotation, file, template, { ...context, image }).markdown;
  const marker = '\u0000image\u0000';
  if (!format(marker).includes(marker)) return format('');
  const image = await saveAreaAttachment(annotation, file, context);
  context.saved?.(image.path);
  context.check?.();
  const embed = context.fileManager.generateMarkdownLink(image, context.sourcePath);
  return format(`!${embed.replace(/^!/u, '')}`);
}

function annotationLabels(
  annotation: DocumentAnnotation,
  palette: readonly AnnotationPaletteEntry[],
): Record<'color' | 'type' | 'meaning' | 'title' | 'colorName', string> {
  const color = annotation.color ?? '';
  const entry = palette.find((item) => item.color.toLowerCase() === color.toLowerCase());
  const type = annotationTypeLabel(annotation);
  const meaning = entry?.meaning.trim() ?? '';
  return {
    color,
    type,
    meaning,
    title: meaning.length > 0 ? meaning : type,
    colorName: entry?.name ?? '',
  };
}

export function renderAnnotationMarkdown(
  annotation: DocumentAnnotation,
  template: string,
  link: string,
  {
    file,
    image = '',
    palette = DEFAULT_PALETTE,
  }: {
    file: TFile;
    image?: string | undefined;
    palette?: readonly AnnotationPaletteEntry[] | undefined;
  },
): string {
  return formatAnnotation(template, {
    ...annotationLabels(annotation, palette),
    image,
    quote: escapeTemplateValue(annotation.selectedText ?? ''),
    comment: escapeTemplateValue(annotation.comment),
    link,
    file: file.basename,
    path: file.path,
    page: annotation.anchor.kind === 'fixed-page' ? String(annotation.anchor.pageIndex + 1) : '',
    author: annotation.author,
    created: annotation.createdAt ?? '',
    updated: annotation.modifiedAt ?? '',
    id: annotationLinkId(annotation) ?? '',
  });
}

const CALLOUT_DRAG_TYPE = 'application/x-abyss-documents-callout';

const PENDING_DRAG_TYPE = 'application/x-abyss-documents-annotation';

export function applyAnnotationTransfer(
  transfer: Pick<DataTransfer, 'setData'>,
  payload: AnnotationTransfer,
): void {
  transfer.setData('text/plain', payload.plain);
  transfer.setData('text/markdown', payload.markdown);
  if (payload.markdown.startsWith('> [!')) transfer.setData(CALLOUT_DRAG_TYPE, '1');
}

function escapeTemplateValue(value: string): string {
  return value.replaceAll(']]>', ']\\]>').replaceAll('{{', '\\{{').replaceAll('}}', '\\}}');
}

function annotationIdentity(annotation: DocumentAnnotation): string {
  return annotation.identity.kind === 'stable'
    ? annotation.identity.id
    : annotation.identity.fingerprint;
}

export function isTransferableAnnotation(annotation: DocumentAnnotation): boolean {
  return (
    annotation.identity.kind === 'stable' &&
    annotation.identity.linkId !== null &&
    (annotation.anchor.kind === 'fixed-page' || annotation.anchor.location !== undefined)
  );
}
