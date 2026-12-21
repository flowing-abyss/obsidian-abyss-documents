import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/build/pdf.mjs';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentAnnotation } from '../../document-core/annotations.js';
import { renderAreaImage } from './pdf-area-image.js';

function area(x = 48, y = 12, width = 90, height = 40): DocumentAnnotation {
  return {
    type: 'area',
    anchor: {
      kind: 'fixed-page',
      pageIndex: 2,
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'rectangle', rectangle: { x, y, width, height } },
    },
  } as DocumentAnnotation;
}

function fixture(rotated = false) {
  const view = [10, 20, 2010, 1020];
  const getViewport = ({ scale }: { scale: number }) => ({
    convertToViewportPoint: (x: number, y: number) =>
      rotated ? [(y - 20) * scale, (x - 10) * scale] : [(x - 10) * scale, (1020 - y) * scale],
  });
  const doc = document.implementation.createHTMLDocument();
  let dimensions: number[] = [];
  const render = vi.fn(({ canvas }: Parameters<PDFPageProxy['render']>[0]) => {
    if (canvas?.ownerDocument !== doc) throw new Error('Wrong canvas document');
    dimensions = [canvas.width, canvas.height];
    return { promise: Promise.resolve() };
  });
  const getPage = vi.fn(
    async () => ({ view, userUnit: 1, getViewport, render }) as unknown as PDFPageProxy,
  );
  const pdf: Pick<PDFDocumentProxy, 'getPage'> = { getPage };
  const toBlob = vi
    .spyOn(HTMLCanvasElement.prototype, 'toBlob')
    .mockImplementation((emit, type) => {
      emit(new Blob(['data'], { type: type ?? 'unknown' }));
    });
  return { pdf, doc, render, toBlob, getPage, dimensions: () => dimensions };
}

describe('PDF area images', () => {
  it.each([
    { rotated: false, pixels: [270, 120], translation: [-114, -36] },
    { rotated: true, pixels: [120, 270], translation: [-2844, -114] },
  ])(
    'renders only the selected crop at 216 dpi with rotation=$rotated',
    async ({ rotated, pixels, translation }) => {
      const { pdf, doc, render, getPage, dimensions } = fixture(rotated);
      const png = await renderAreaImage(pdf, area(), doc);
      expect(png.type).toBe('image/png');
      expect(getPage).toHaveBeenCalledWith(3);
      expect(dimensions()).toEqual(pixels);
      const request = render.mock.calls[0]?.[0];
      expect(request?.transform).toEqual([1, 0, 0, 1, ...translation]);
      expect(request?.annotationMode).toBe(0);
      expect(request?.pageColors).toBeUndefined();
      expect(request?.canvas?.width).toBe(0);
    },
  );

  it('clips to the visible page and caps exports and thumbnails independently', async () => {
    const { pdf, doc, dimensions } = fixture();
    const item = area(-500, -20, 3000, 3000);
    await renderAreaImage(pdf, item, doc);
    expect(dimensions()).toEqual([2560, 1280]);
    await renderAreaImage(pdf, item, doc, true);
    expect(dimensions()).toEqual([448, 224]);
  });

  it('rejects invalid or off-page rectangles without starting a render', async () => {
    const { pdf, doc, render } = fixture();
    for (const item of [
      area(5000),
      area(100, 20, Number.NaN),
      { ...area(), type: 'rectangle' } as const,
    ]) {
      await expect(renderAreaImage(pdf, item, doc)).rejects.toThrow();
    }
    expect(render).not.toHaveBeenCalled();
  });

  it('releases the backing store if PNG encoding fails', async () => {
    const { pdf, doc, toBlob, render } = fixture();
    toBlob.mockImplementation((emit) => {
      emit(null);
    });
    await expect(renderAreaImage(pdf, area(), doc)).rejects.toThrow(/PNG/u);
    expect(render.mock.calls[0]?.[0].canvas?.width).toBe(0);
  });
});
