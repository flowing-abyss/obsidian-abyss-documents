interface RetainedPage {
  readonly canvas: HTMLCanvasElement;
  readonly release: () => void;
}

// PDF.js 6.5 paints existing annotations into the page canvas in read mode and
// as SVGs in edit mode. The two surfaces are replaced in different frames.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/web/pdf_viewer.js
export class PdfAnnotationPaint {
  private readonly pages = new Map<number, RetainedPage>();
  private entering = false;
  private cancelTimeout: (() => void) | null = null;

  begin(root: HTMLElement, entering: boolean): void {
    // A rapid re-entry can precede the passive repaint. Its canvas still lacks
    // the drawings, so retain those until the new editors are ready.
    if (this.entering && !entering) this.clear();
    else this.cancelTimeout?.();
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
      root.querySelectorAll<HTMLCanvasElement>(
        '.canvasWrapper > canvas:not(.detailView, .abyss-annotation-paint)',
      ),
    )) {
      this.retainPage(canvas, viewport);
    }
    if (this.pages.size === 0) return;
    // Discard canceled renders and temporary bitmaps. Background tabs can
    // pause a passive repaint for seconds while the old canvas is still live.
    const timer = owner.setTimeout(() => {
      if (this.entering) this.clear();
      else for (const number of this.pages.keys()) this.rendered(number);
    }, 1000);
    this.cancelTimeout = () => {
      owner.clearTimeout(timer);
    };
  }

  private retainPage(canvas: HTMLCanvasElement, viewport: DOMRect): void {
    const page = canvas.closest<HTMLElement>('[data-page-number]');
    const wrapper = canvas.parentElement;
    if (page === null || wrapper === null) return;
    if (this.pages.has(Number(page.dataset['pageNumber']))) return;
    if (
      this.entering &&
      page.querySelector('.highlightAnnotation, .inkAnnotation, .freeTextAnnotation') === null
    )
      return;
    const bounds = canvas.getBoundingClientRect();
    if (!intersects(bounds, viewport)) return;
    const release = this.entering
      ? retainCanvas(canvas, bounds, viewport)
      : retainDrawings(wrapper);
    if (release !== null) this.pages.set(Number(page.dataset['pageNumber']), { canvas, release });
  }

  editorsReady(): void {
    if (this.entering) this.clear();
    else
      for (const { canvas } of this.pages.values()) {
        // A clean page may keep its canvas. Later removals are real edits.
        const wrapper: DrawingSurface | null = canvas.parentElement;
        if (wrapper !== null) delete wrapper.abyssRetainDrawing;
      }
  }

  rendered(pageNumber: number): void {
    if (this.entering) return;
    const page = this.pages.get(pageNumber);
    // A late event for the previous render cannot replace the retained SVGs.
    if (page === undefined || page.canvas.isConnected) return;
    page.release();
    this.pages.delete(pageNumber);
    if (this.pages.size === 0) this.clear();
  }

  clear(): void {
    this.cancelTimeout?.();
    this.cancelTimeout = null;
    for (const page of this.pages.values()) page.release();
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

interface DrawingSurface extends HTMLElement {
  abyssRetainDrawing?: (drawing: SVGSVGElement) => boolean;
}

function retainDrawings(wrapper: DrawingSurface): (() => void) | null {
  const drawings = new Set(
    wrapper.querySelectorAll<SVGSVGElement>(':scope > svg.highlight, :scope > svg.draw'),
  );
  if (drawings.size === 0) return null;
  // Keep the original SVGs in paint order. Only take ownership when the
  // bundled DrawLayer releases one, never for a live or newly created editor.
  const retained: SVGSVGElement[] = [];
  wrapper.abyssRetainDrawing = (drawing) => {
    if (!drawings.has(drawing)) return false;
    retained.push(drawing);
    return true;
  };
  return () => {
    delete wrapper.abyssRetainDrawing;
    for (const drawing of retained) {
      if (drawing.parentElement === wrapper) drawing.remove();
    }
  };
}
