// PDF.js 6.5 paints existing annotations into the page canvas in read mode and
// as SVGs in edit mode. The two surfaces are replaced in different frames.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/web/pdf_viewer.js
export class PdfAnnotationPaint {
  private readonly pages = new Map<number, () => void>();
  private entering = false;
  private cancelTimeout: (() => void) | null = null;

  begin(root: HTMLElement, entering: boolean): void {
    // A rapid re-entry can precede the passive repaint. Its canvas still lacks
    // the detached drawings, so retain those until the new editors are ready.
    if (entering && !this.entering) this.cancelTimeout?.();
    else this.clear();
    const owner = root.ownerDocument.defaultView;
    if (owner === null) {
      this.clear();
      return;
    }
    this.entering = entering;
    const viewport = root.getBoundingClientRect();
    if (viewport.height <= 0 || viewport.width <= 0) {
      this.clear();
      return;
    }
    for (const canvas of Array.from(
      root.querySelectorAll<HTMLCanvasElement>('.canvasWrapper > canvas:not(.detailView)'),
    )) {
      this.retainPage(canvas, viewport, owner.MutationObserver);
    }
    if (this.pages.size === 0) return;
    // A canceled render may never dispatch its completion event.
    const timer = owner.setTimeout(() => {
      this.clear();
    }, 1000);
    this.cancelTimeout = () => {
      owner.clearTimeout(timer);
    };
  }

  private retainPage(
    canvas: HTMLCanvasElement,
    viewport: DOMRect,
    Observer: typeof MutationObserver,
  ): void {
    const page = canvas.closest<HTMLElement>('[data-page-number]');
    const wrapper = canvas.parentElement;
    if (page === null || wrapper === null) return;
    if (this.pages.has(Number(page.dataset['pageNumber']))) return;
    if (page.querySelector('.highlightAnnotation, .inkAnnotation, .freeTextAnnotation') === null)
      return;
    const bounds = canvas.getBoundingClientRect();
    if (!intersects(bounds, viewport)) return;
    const release = this.entering
      ? retainCanvas(canvas, bounds, viewport)
      : retainDrawings(wrapper, Observer);
    if (release !== null) this.pages.set(Number(page.dataset['pageNumber']), release);
  }

  editorsReady(): void {
    if (this.entering) this.clear();
  }

  rendered(pageNumber: number): void {
    if (this.entering) return;
    this.pages.get(pageNumber)?.();
    this.pages.delete(pageNumber);
    if (this.pages.size === 0) this.clear();
  }

  clear(): void {
    this.cancelTimeout?.();
    this.cancelTimeout = null;
    for (const release of this.pages.values()) release();
    this.pages.clear();
  }
}

function intersects(bounds: DOMRect, viewport: DOMRect): boolean {
  return (
    bounds.bottom > viewport.top &&
    bounds.top < viewport.bottom &&
    bounds.right > viewport.left &&
    bounds.left < viewport.right
  );
}

function retainCanvas(
  canvas: HTMLCanvasElement,
  bounds: DOMRect,
  viewport: DOMRect,
): (() => void) | null {
  if (canvas.width === 0 || canvas.height === 0 || bounds.width <= 0 || bounds.height <= 0)
    return null;
  const left = Math.max(0, viewport.left - bounds.left);
  const top = Math.max(0, viewport.top - bounds.top);
  const width = Math.min(bounds.right, viewport.right) - bounds.left - left;
  const height = Math.min(bounds.bottom, viewport.bottom) - bounds.top - top;
  const sx = canvas.width / bounds.width;
  const sy = canvas.height / bounds.height;
  // Bound temporary memory even at high zoom or on Retina displays.
  const scale = Math.min(1, Math.sqrt(4_000_000 / (width * height * sx * sy)));
  const copy = canvas.ownerDocument.createElement('canvas');
  copy.width = Math.ceil(width * sx * scale);
  copy.height = Math.ceil(height * sy * scale);
  const context = copy.getContext('2d');
  if (context === null) return null;
  context.drawImage(
    canvas,
    left * sx,
    top * sy,
    width * sx,
    height * sy,
    0,
    0,
    copy.width,
    copy.height,
  );
  copy.setAttribute('aria-hidden', 'true');
  copy.classList.add('abyss-annotation-paint');
  copy.setCssProps({
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    height: `${height}px`,
  });
  canvas.after(copy);
  return () => {
    copy.remove();
    copy.width = copy.height = 0;
  };
}

function retainDrawings(
  wrapper: HTMLElement,
  Observer: typeof MutationObserver,
): (() => void) | null {
  const drawings = new Set(
    wrapper.querySelectorAll<SVGSVGElement>(':scope > svg.highlight, :scope > svg.draw'),
  );
  if (drawings.size === 0) return null;
  // Leave the page layout untouched until PDF.js has measured the viewport.
  // Mount the retained drawings together before paint, in their original order.
  const layer = wrapper.ownerDocument.createElement('div');
  layer.className = 'abyss-annotation-paint';
  layer.setAttribute('aria-hidden', 'true');
  const observer = new Observer(() => {
    const batch = wrapper.ownerDocument.createDocumentFragment();
    for (const drawing of drawings) {
      if (drawing.parentNode !== null) continue;
      batch.append(drawing);
      drawings.delete(drawing);
    }
    if (!batch.hasChildNodes()) return;
    if (drawings.size === 0) observer.disconnect();
    layer.append(batch);
    if (layer.parentNode === null) wrapper.append(layer);
  });
  observer.observe(wrapper, { childList: true });
  return () => {
    observer.disconnect();
    layer.remove();
  };
}
