import type { App, Plugin, TFile, Workspace } from 'obsidian';
import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { openEpubPreview } from './adapters/foliate/epub-preview.js';
import { openPdfPreview } from './adapters/pdf/pdf-preview.js';
import type { PdfRuntime, PdfRuntimeLoader } from './adapters/pdf/pdf-runtime.js';
import { DOCUMENT_VIEW_TYPE } from './reader/document-view.js';
import { ownerWindow } from './reader/owner-dom.js';

type Preview =
  | { kind: 'pdf'; pdf: PDFDocumentProxy; TextLayer: PdfRuntime['pdfjsLib']['TextLayer'] }
  | Awaited<ReturnType<typeof openEpubPreview>>;

interface PreviewProvider {
  open(file: TFile, signal: AbortSignal): Promise<Preview>;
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
  if (format === 'epub') {
    const bytes = await app.vault.readBinary(file);
    signal.throwIfAborted();
    return openEpubPreview(bytes, signal);
  }
  if (format !== 'pdf') throw new TypeError('Expected a PDF or EPUB.');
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

export function registerDocumentPreviews(plugin: Plugin, runtime: PdfRuntimeLoader): void {
  const closed = new AbortController();
  plugin.register(() => {
    closed.abort();
  });
  const service: PreviewProvider = {
    open: (file, signal) =>
      openPreview(plugin.app, runtime, file, AbortSignal.any([signal, closed.signal])),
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
