import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import type { DocumentOcr } from '../../document-core/document.js';
import type { PdfRuntime } from './pdf-runtime.js';

interface OcrProxy extends PDFDocumentProxy {
  abyssOcr(output?: Uint8Array, pageIndex?: number): Promise<Uint8Array | null>;
}

export function pdfOcr(current: PDFDocumentProxy, lib: PdfRuntime['pdfjsLib']): DocumentOcr {
  return {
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
      const task = lib.getDocument({ data: original });
      try {
        const pdf = (await task.promise) as OcrProxy;
        signal.throwIfAborted();
        const stripped = await pdf.abyssOcr();
        if (stripped === null) throw new Error('Could not prepare PDF for OCR.');
        signal.throwIfAborted();
        const output = await recognize(stripped);
        signal.throwIfAborted();
        return await pdf.abyssOcr(output, pageIndex);
      } finally {
        await task.destroy();
      }
    },
  };
}
