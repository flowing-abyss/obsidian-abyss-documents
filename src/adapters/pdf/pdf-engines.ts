import type * as Library from 'pdfjs-dist/legacy/build/pdf.mjs';
import type * as Viewer from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
export async function loadEngines(): Promise<{
  pdfjsLib: typeof Library;
  pdfjsViewer: typeof Viewer;
}> {
  const [pdfjsLib, pdfjsViewer] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/web/pdf_viewer.mjs'),
  ]);
  return { pdfjsLib, pdfjsViewer };
}
