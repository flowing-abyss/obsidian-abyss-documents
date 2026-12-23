import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfAnnotationPaint } from './pdf-annotation-paint.js';

function releaseDrawing(drawing: SVGSVGElement) {
  const wrapper = drawing.parentElement as HTMLElement & {
    abyssRetainDrawing?: (node: SVGSVGElement) => boolean;
  };
  if (wrapper.abyssRetainDrawing?.(drawing) !== true) drawing.remove();
}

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

  it('retains only released drawings until this page is repainted', () => {
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('highlight');
    const ink = svg.cloneNode(false) as SVGSVGElement;
    ink.classList.replace('highlight', 'draw');
    wrapper.append(svg, ink);
    paint.begin(root, false);
    releaseDrawing(svg);
    const later = ink.cloneNode(false) as SVGSVGElement;
    wrapper.append(later);
    releaseDrawing(later);
    expect(later.isConnected).toBe(false);
    paint.editorsReady();
    paint.rendered(1);
    expect(wrapper.querySelectorAll('svg')).toHaveLength(2);
    expect(svg.parentElement).toBe(wrapper);
    paint.rendered(2);
    expect(svg.isConnected).toBe(true);
    wrapper.querySelector('canvas')?.replaceWith(document.createElement('canvas'));
    paint.rendered(2);
    expect(Array.from(wrapper.querySelectorAll('svg'))).toEqual([ink]);
    expect(wrapper).not.toHaveProperty('abyssRetainDrawing');
  });

  it('does not retain an undo or delete after leaving edit mode on an unchanged page', () => {
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('highlight');
    const original = svg.cloneNode(false) as SVGSVGElement;
    wrapper.append(original, svg);
    paint.begin(root, false);
    releaseDrawing(original);
    paint.editorsReady();
    releaseDrawing(svg);
    expect(svg.isConnected).toBe(false);
    expect(original.isConnected).toBe(true);
    paint.clear();
  });

  it('preserves paint order with zero DOM mutations while PDF.js releases a batch', () => {
    const { root, wrapper, paint } = fixture();
    const drawings = Array.from({ length: 100 }, () => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.classList.add('highlight');
      return svg;
    });
    wrapper.append(...drawings);
    paint.begin(root, false);
    const observer = new MutationObserver(vi.fn());
    observer.observe(wrapper, { childList: true, subtree: true });
    for (const drawing of [...drawings].reverse()) releaseDrawing(drawing);
    const mutations = observer.takeRecords();
    observer.disconnect();
    expect(mutations).toHaveLength(0);
    expect(Array.from(wrapper.querySelectorAll('svg'))).toEqual(drawings);
    wrapper.querySelector('canvas')?.replaceWith(document.createElement('canvas'));
    paint.rendered(2);
    expect(wrapper.querySelector('svg')).toBeNull();
  });

  it('does not remove drawings that now belong to another surface', () => {
    const first = fixture();
    const second = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('draw');
    first.wrapper.append(svg);
    first.paint.begin(first.root, false);
    releaseDrawing(svg);
    second.wrapper.append(svg);
    first.paint.clear();
    expect(svg.parentElement).toBe(second.wrapper);
    expect(first.wrapper).not.toHaveProperty('abyssRetainDrawing');
  });

  it('frees an abandoned surface on the fallback timer', () => {
    vi.useFakeTimers();
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('draw');
    wrapper.append(svg);
    paint.begin(root, false);
    releaseDrawing(svg);
    root.remove();
    vi.advanceTimersByTime(1500);
    expect(wrapper).not.toHaveProperty('abyssRetainDrawing');
    expect(wrapper.querySelector('svg')).toBeNull();
  });

  it('keeps released highlights visible across rapid exit and re-entry', () => {
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('highlight');
    wrapper.append(svg);
    paint.begin(root, false);
    releaseDrawing(svg);
    paint.begin(root, true);
    expect(svg.isConnected).toBe(true);
    paint.editorsReady();
    expect(svg.isConnected).toBe(false);
  });

  it('keeps the original drawings through a repeated exit while sections are being rebuilt', () => {
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('highlight');
    wrapper.append(svg);
    root.querySelector('.annotationLayer')?.remove();
    paint.begin(root, false);
    releaseDrawing(svg);
    paint.begin(root, false);
    expect(svg.isConnected).toBe(true);
    paint.clear();
    expect(svg.isConnected).toBe(false);
  });

  it('never drops released drawings from a slow page until its replacement arrives', () => {
    vi.useFakeTimers();
    const { root, wrapper, paint } = fixture();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('draw');
    wrapper.append(svg);
    paint.begin(root, false);
    releaseDrawing(svg);
    expect(svg.isConnected).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(svg.isConnected).toBe(true);
    wrapper.querySelector('canvas')?.replaceWith(document.createElement('canvas'));
    paint.rendered(2);
    expect(svg.isConnected).toBe(false);
    expect(wrapper).not.toHaveProperty('abyssRetainDrawing');
    paint.clear();
  });
});
