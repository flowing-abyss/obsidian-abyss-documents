import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import type { DocumentAnnotation } from '../../document-core/annotations.js';

const PDFJS_ANNOTATIONS_DISABLED = 0;

export async function renderAreaImage(
  pdf: Pick<PDFDocumentProxy, 'getPage'>,
  annotation: DocumentAnnotation,
  doc: Document,
  thumbnail = false,
): Promise<Blob> {
  const { anchor } = annotation;
  if (
    annotation.type !== 'area' ||
    anchor.kind !== 'fixed-page' ||
    anchor.geometry.kind !== 'rectangle'
  )
    throw new Error('Select an area annotation.');
  const { x, y, width, height } = anchor.geometry.rectangle;
  const page = await pdf.getPage(anchor.pageIndex + 1);
  // Fixed-page x is absolute. Only y is relative to the top of the crop box.
  const [minX, minY, maxX, maxY] = page.view as [number, number, number, number];
  const left = Math.max(x, minX);
  const right = Math.min(x + width, maxX);
  const top = Math.min(maxY - y, maxY);
  const bottom = Math.max(maxY - y - height, minY);
  if (!(right > left && top > bottom)) throw new Error('The area is outside this page.');

  const limit = thumbnail ? 448 : 2560;
  const scale = Math.min(3, limit / (Math.max(right - left, top - bottom) * page.userUnit));
  const viewport = page.getViewport({ scale });
  const [x1, y1] = viewport.convertToViewportPoint(left, top) as [number, number];
  const [x2, y2] = viewport.convertToViewportPoint(right, bottom) as [number, number];
  const canvas = doc.createElement('canvas');
  canvas.width = Math.min(limit, Math.ceil(Math.abs(x2 - x1)));
  canvas.height = Math.min(limit, Math.ceil(Math.abs(y2 - y1)));
  try {
    await page.render({
      canvas,
      viewport,
      transform: [1, 0, 0, 1, -Math.min(x1, x2), -Math.min(y1, y2)],
      annotationMode: PDFJS_ANNOTATIONS_DISABLED,
    }).promise;
    const blob = await encodePng(canvas);
    if (blob === null) throw new Error('Could not encode the selected area as PNG.');
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function encodePng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(resolve, 'image/png');
  });
}
