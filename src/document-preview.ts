import type { App, Plugin, TFile, Workspace } from 'obsidian';
import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { openBookPreview, supportsBook } from './adapters/book-preview.js';
import { openPdfPreview } from './adapters/pdf/pdf-preview.js';
import type { PdfRuntime, PdfRuntimeLoader } from './adapters/pdf/pdf-runtime.js';
import { type WordPreviews, type WordSource } from './adapters/word/preview.js';
import { DOCUMENT_VIEW_TYPE } from './reader/document-view.js';
import { ownerWindow } from './reader/owner-dom.js';

type Preview =
  | { kind: 'pdf'; pdf: PDFDocumentProxy; TextLayer: PdfRuntime['pdfjsLib']['TextLayer'] }
  | Awaited<ReturnType<typeof openBookPreview>>
  | Awaited<ReturnType<WordPreviews['preview']>>;

interface PreviewProvider {
  signal: AbortSignal;
  canOpen(file: TFile): boolean;
  open(file: TFile, signal: AbortSignal, source?: WordSource): Promise<Preview>;
}

declare global {
  interface DocumentEventMap {
    'abyss-documents:preview-v1': CustomEvent<(service: PreviewProvider) => void>;
  }
}

function borrowedPdf(workspace: Workspace, file: TFile): PDFDocumentProxy | undefined {
  for (const { view } of workspace.getLeavesOfType(DOCUMENT_VIEW_TYPE)) {
    if (!('file' in view) || view.file !== file) continue;
    const root = view.containerEl.querySelector<HTMLElement>('[data-document-viewport]');
    if (root === null) continue;
    let borrowed: PDFDocumentProxy | undefined;
    root.dispatchEvent(
      new (ownerWindow(root).CustomEvent)('hybrid-search:borrow-pdf-v1', {
        detail: (pdf: PDFDocumentProxy) => {
          borrowed = pdf;
        },
      }),
    );
    if (borrowed !== undefined) return borrowed;
  }
  return undefined;
}

async function openPreview(
  app: App,
  runtime: PdfRuntimeLoader,
  file: TFile,
  signal: AbortSignal,
): Promise<Preview> {
  signal.throwIfAborted();
  const format = file.extension.toLowerCase();
  if (supportsBook(format)) {
    const bytes = await app.vault.readBinary(file);
    signal.throwIfAborted();
    return openBookPreview(format, bytes, signal);
  }
  if (format !== 'pdf') throw new TypeError('Unsupported preview format.');
  const engine = await runtime.load();
  signal.throwIfAborted();
  const TextLayer = engine.pdfjsLib.TextLayer;
  const borrowed = borrowedPdf(app.workspace, file);
  if (borrowed !== undefined) return { kind: 'pdf', pdf: borrowed, TextLayer };
  const bytes = await app.vault.readBinary(file);
  signal.throwIfAborted();
  const pdf = await openPdfPreview(bytes, engine, signal);
  return { kind: 'pdf', pdf, TextLayer };
}

export function registerDocumentPreviews(
  plugin: Plugin,
  runtime: PdfRuntimeLoader,
  word: WordPreviews,
): void {
  const closed = new AbortController();
  plugin.register(() => {
    closed.abort();
  });

  const service: PreviewProvider = {
    signal: closed.signal,
    canOpen: (file) => word.canOpen(file),
    async open(file, signal, source) {
      const current = AbortSignal.any([signal, closed.signal]);
      current.throwIfAborted();
      if (['doc', 'docx'].includes(file.extension.toLowerCase()))
        return word.preview(file, current, source);
      return openPreview(plugin.app, runtime, file, current);
    },
  };
  const listen = (doc: Document): void => {
    plugin.registerDomEvent(doc, 'abyss-documents:preview-v1', (event) => {
      if (typeof event.detail === 'function') event.detail(service);
    });
  };
  const workspace = plugin.app.workspace;
  listen(workspace.containerEl.ownerDocument);
  plugin.registerEvent(
    workspace.on('window-open', (_workspaceWindow, win) => {
      listen(win.document);
    }),
  );
}
