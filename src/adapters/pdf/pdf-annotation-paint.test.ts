import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfAnnotationPaint } from './pdf-annotation-paint.js';

function fixture() {
  const root = document.body.createDiv();
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 300));
  const page = root.createDiv({ cls: 'page', attr: { 'data-page-number': '2' } });
  const wrapper = page.createDiv({ cls: 'canvasWrapper' });
  const canvas = wrapper.createEl('canvas');
  canvas.width = 1000;
  canvas.height = 1400;
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -50, 500, 700));
  page.createDiv({ cls: 'annotationLayer' }).createDiv({ cls: 'highlightAnnotation' });
  const paint = new PdfAnnotationPaint();
  return { root, wrapper, canvas, paint };
}

describe('PDF.js annotation paint during a mode change', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.empty();
  });

  it('holds only the visible canvas until the native editors are ready', () => {
    const { root, wrapper, canvas, paint } = fixture();
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    paint.begin(root, true);
    canvas.remove();
    paint.rendered(2);
    expect(drawImage).toHaveBeenCalledWith(canvas, 0, 100, 1000, 600, 0, 0, 1000, 600);
    expect(wrapper.querySelector('canvas')?.getAttribute('aria-hidden')).toBe('true');
    paint.editorsReady();
    expect(wrapper.querySelector('canvas')).toBeNull();
  });

  it('skips hidden, offscreen and unannotated pages without allocating a surface', () => {
    const { root, wrapper, canvas, paint } = fixture();
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValueOnce(new DOMRect());
    paint.begin(root, true);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValueOnce(new DOMRect(0, 301, 500, 700));
    paint.begin(root, true);
    root.querySelector('.annotationLayer')?.remove();
    paint.begin(root, true);
    paint.begin(root, false);
    expect(context).not.toHaveBeenCalled();
    expect(wrapper.children).toHaveLength(1);
  });

  it('leaves the live page intact if the browser cannot allocate a canvas context', () => {
    const { root, wrapper, canvas, paint } = fixture();
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    paint.begin(root, true);
    expect(context).toHaveBeenCalledOnce();
    expect(Array.from(wrapper.children)).toEqual([canvas]);
  });

  it('retains the removed drawings without duplicating live ones until this page is repainted', async () => {
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('highlight');
    const ink = svg.cloneNode(false) as SVGSVGElement;
    ink.classList.replace('highlight', 'draw');
    wrapper.append(svg, ink);
    paint.begin(root, false);
    svg.remove();
    await Promise.resolve();
    paint.editorsReady();
    paint.rendered(1);
    expect(wrapper.querySelectorAll('svg')).toHaveLength(2);
    expect(svg.parentElement?.getAttribute('aria-hidden')).toBe('true');
    paint.rendered(2);
    expect(Array.from(wrapper.querySelectorAll('svg'))).toEqual([ink]);
  });

  it('restores a batch of detached SVG drawings in one mutation and in paint order', async () => {
    const { root, wrapper, paint } = fixture();
    const drawings = Array.from({ length: 100 }, () => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.classList.add('highlight');
      return svg;
    });
    wrapper.append(...drawings);
    paint.begin(root, false);
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(wrapper, { childList: true, subtree: true });
    for (const drawing of [...drawings].reverse()) drawing.remove();
    await Promise.resolve();
    const mutations = [...records, ...observer.takeRecords()].filter(
      (mutation) => mutation.addedNodes.length > 0,
    );
    observer.disconnect();
    expect(mutations).toHaveLength(1);
    const layer = wrapper.querySelector('.abyss-annotation-paint');
    if (layer === null) throw new Error('Expected the temporary paint layer.');
    drawings.forEach((drawing, index) => {
      expect(layer.children.item(index)).toBe(drawing);
    });
    expect(layer.children).toHaveLength(drawings.length);
    paint.rendered(2);
    expect(layer.isConnected).toBe(false);
  });

  it('keeps detached highlights visible across rapid exit and re-entry', async () => {
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('highlight');
    wrapper.append(svg);
    paint.begin(root, false);
    svg.remove();
    await Promise.resolve();
    paint.begin(root, true);
    expect(svg.isConnected).toBe(true);
    paint.editorsReady();
    expect(svg.isConnected).toBe(false);
  });

  it('releases retained drawings and observers even if rendering stalls', async () => {
    vi.useFakeTimers();
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('draw');
    wrapper.append(svg);
    paint.begin(root, false);
    svg.remove();
    await Promise.resolve();
    expect(svg.isConnected).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(svg.isConnected).toBe(false);
    paint.clear();
  });
});
