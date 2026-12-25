import { Platform, setIcon } from 'obsidian';
import { commentedAnnotationIds } from './pdf-annotations.js';
import type { Mark, MarkupView } from './pdf-markup-geometry.js';

export interface AnnotationPageBox {
  readonly view: Pick<MarkupView, 'div' | 'annotationLayer'>;
  readonly box: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
}

interface Position {
  readonly page: HTMLElement;
  readonly x: number;
  readonly y: number;
}

function draw({ page, x, y }: Position, previous?: HTMLElement): HTMLElement {
  const icon = previous ?? page.ownerDocument.createElement('span');
  if (previous === undefined) {
    icon.className = 'abyss-pdf-comment-indicator';
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', 'Has comment');
    icon.setAttribute('data-no-tooltip', '');
    // On dense pages a nested SVG per comment adds thousands of DOM nodes.
    // Mobile uses a single CSS speech bubble with the same accessible label.
    if (!Platform.isMobile) setIcon(icon, 'message-square-text');
  }
  icon.style.setProperty('--abyss-comment-x', `${100 * x}%`);
  icon.style.setProperty('--abyss-comment-y', `${100 * y}%`);
  if (icon.parentElement !== page) page.append(icon);
  return icon;
}

// Use the same PDF-to-page matrix as the SVG. No forced layout after painting a mark.
export function markCommentIndicator({ div: page, viewport }: MarkupView, mark: Mark): HTMLElement {
  const [a, b, c, d, e, f] = viewport.transform as [number, number, number, number, number, number];
  const [l, bottom, r, t] = mark.rect as [number, number, number, number];
  return draw({
    page,
    x: (Math.max(a * l, a * r) + Math.max(c * t, c * bottom) + e) / viewport.width,
    y: (Math.min(b * l, b * r) + Math.min(d * t, d * bottom) + f) / viewport.height,
  });
}

// Native editors can coexist with their hidden originals. Stage one marker per
// stable id and apply changes only after the viewport has finished measuring.
export class PdfCommentIndicators {
  private readonly original = new WeakMap<readonly unknown[], ReadonlySet<string>>();
  private readonly visible = new Map<string, HTMLElement>();
  private readonly pending = new Map<string, Position | 'keep' | null>();

  private saved(raw: readonly unknown[] | null | undefined, id: string): boolean {
    if (raw == null) return false;
    let ids = this.original.get(raw);
    if (ids === undefined) {
      ids = commentedAnnotationIds(raw);
      this.original.set(raw, ids);
    }
    return ids.has(id);
  }

  observe(
    node: HTMLElement,
    id: string,
    measured: { page: AnnotationPageBox | null; rect: DOMRect },
    hasComment: boolean | undefined,
  ): void {
    const { page, rect } = measured;
    if (page === null || node.classList.contains('textAnnotation')) return;
    const { view, box } = page;
    if (hasComment === undefined && this.pending.has(id)) return;
    const comment = node.dataset['comment'];
    const show =
      hasComment ??
      (comment !== undefined
        ? comment.trim().length > 0
        : this.saved(view.annotationLayer?.abyssAnnotations, id));
    if (!show) {
      if (hasComment === false) this.pending.set(id, null);
      return;
    }
    this.position(id, view.div, box, rect);
  }

  private position(
    id: string,
    page: HTMLElement,
    box: AnnotationPageBox['box'],
    rect: DOMRect,
  ): void {
    if (box.width <= 0 || box.height <= 0 || rect.width === 0) {
      // A neighbouring page can finish repainting while this layer is still hidden.
      if (!this.pending.has(id) && this.visible.get(id)?.parentElement === page)
        this.pending.set(id, 'keep');
      return;
    }
    this.pending.set(id, {
      page,
      x: (rect.right - box.left) / box.width,
      y: (rect.top - box.top) / box.height,
    });
  }

  flush(page: HTMLElement | null = null): void {
    this.removeMissing(page);
    for (const [id, position] of this.pending)
      if (position !== null && position !== 'keep')
        this.visible.set(id, draw(position, this.visible.get(id)));
    this.pending.clear();
  }

  private removeMissing(page: HTMLElement | null): void {
    const viewer = page?.closest('.pdfViewer');
    for (const [id, icon] of this.visible) {
      if (icon.parentElement !== page && viewer?.contains(icon) === true) continue;
      if (this.pending.get(id) != null) continue;
      icon.remove();
      this.visible.delete(id);
    }
  }

  clear(): void {
    this.pending.clear();
    this.flush();
  }
}
