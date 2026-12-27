import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import type { DocumentOcr } from '../../document-core/document.js';
import type { PdfRuntime } from './pdf-runtime.js';

interface OcrProxy extends PDFDocumentProxy {
  abyssOcr(output?: Uint8Array, pageIndex?: number): Promise<Uint8Array | null>;
}

// Interrupt only PDF.js waits. The external process must finish its own cleanup.
async function waitForWorker<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => {
      reject(signal.reason as Error);
    };
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function pdfOcr(current: PDFDocumentProxy, lib: PdfRuntime['pdfjsLib']): DocumentOcr {
  // Keep only a text-presence flag per page for this PDF.js document.
  const textPages = new Map<number, boolean>();
  return {
    async inspect(index, signal) {
      let withText = 0;
      for (let i = 0; i < current.numPages; i++) {
        signal.throwIfAborted();
        if (!textPages.has(i)) {
          const page = await current.getPage(i + 1);
          signal.throwIfAborted();
          const text = await page.getTextContent({ disableNormalization: true });
          signal.throwIfAborted();
          textPages.set(
            i,
            text.items.some((item) => 'str' in item && item.str.trim().length > 0),
          );
        }
        if (textPages.get(i) === true) withText++;
      }
      return { total: current.numPages, withText, currentHasText: textPages.get(index) === true };
    },
    async sample(index, canvas, signal) {
      const page = await current.getPage(index + 1);
      signal.throwIfAborted();
      const bounds = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1800 / Math.max(bounds.width, bounds.height) });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const render = page.render({ canvas, viewport, annotationMode: 0 });
      const cancel = (): void => {
        render.cancel();
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await render.promise;
        const blob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob(resolve);
        });
        if (blob === null) throw new Error('Could not render a language sample.');
        return new Uint8Array(await blob.arrayBuffer());
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    async process(original, recognize, pageIndex, signal) {
      // The editor can retain a proxy from before the last incremental save.
      // Always graft against the exact bytes that passed the vault revision check.
      signal.throwIfAborted();
      const task = lib.getDocument({ data: original });
      try {
        const pdf = (await waitForWorker(task.promise, signal)) as OcrProxy;
        signal.throwIfAborted();
        const stripped = await waitForWorker(pdf.abyssOcr(), signal);
        if (stripped === null) throw new Error('Could not prepare PDF for OCR.');
        signal.throwIfAborted();
        const output = await recognize(stripped);
        signal.throwIfAborted();
        return await waitForWorker(pdf.abyssOcr(output, pageIndex), signal);
      } finally {
        await task.destroy();
      }
    },
  };
}
