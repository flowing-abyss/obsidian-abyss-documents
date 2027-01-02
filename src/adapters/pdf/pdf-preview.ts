import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { waitForDocument } from './pdf-adapter.js';
import { PdfBinaryDataFactory, type PdfRuntime } from './pdf-runtime.js';

export async function openPdfPreview(
  bytes: ArrayBuffer,
  runtime: PdfRuntime,
  signal: AbortSignal,
): Promise<PDFDocumentProxy> {
  const task = runtime.pdfjsLib.getDocument({
    data: bytes,
    disableAutoFetch: true,
    useWorkerFetch: false,
    BinaryDataFactory: PdfBinaryDataFactory,
  });
  const close = (): void => {
    void task.destroy().catch((cause: unknown) => {
      console.error('[abyss-documents] Could not close PDF preview', { cause });
    });
  };
  try {
    const pdf = await waitForDocument(task, signal);
    signal.throwIfAborted();
    signal.addEventListener('abort', close, { once: true });
    return pdf;
  } catch (cause) {
    close();
    throw cause;
  }
}
