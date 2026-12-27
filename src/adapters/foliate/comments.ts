import { drawCommentIndicator, type IndicatorPosition } from '../comment-indicator.js';

// Keep decorations in the reader, outside the publication's text and CFI tree.
export class BookComments {
  private readonly comments = new Map<string, Range>();
  private readonly icons = new Map<string, HTMLElement>();
  private queued: number | undefined;

  constructor(
    private readonly frame: HTMLIFrameElement,
    private readonly rects: (range: Range) => DOMRect[],
  ) {}

  reset(): void {
    this.comments.clear();
  }
  observe(id: string, body: string, range: Range | undefined): void {
    if (range !== undefined && body.trim() !== '') this.comments.set(id, range);
  }
  schedule(): void {
    if (this.queued !== undefined || (this.comments.size === 0 && this.icons.size === 0)) return;
    this.queued = this.frame.ownerDocument.defaultView?.requestAnimationFrame(() => {
      this.queued = undefined;
      this.place();
    });
  }
  private measure(page: HTMLElement): Map<string, IndicatorPosition> {
    const positions = new Map<string, IndicatorPosition>();
    const box = this.frame.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return positions;
    for (const [id, range] of this.comments) {
      const first = this.rects(range).find(
        (rect) =>
          rect.right > box.left &&
          rect.left < box.right &&
          rect.bottom > box.top &&
          rect.top < box.bottom,
      );
      if (first !== undefined)
        positions.set(id, {
          page,
          x: (first.right - box.left) / box.width,
          y: (first.top - box.top) / box.height,
        });
    }
    return positions;
  }
  private place(): void {
    const page = this.frame.parentElement;
    if (page === null) return;
    const positions = this.measure(page);
    for (const [id, icon] of this.icons) {
      if (positions.has(id)) continue;
      icon.remove();
      this.icons.delete(id);
    }
    for (const [id, position] of positions)
      this.icons.set(
        id,
        drawCommentIndicator(position, 'abyss-book-comment-indicator', this.icons.get(id)),
      );
  }
  destroy(): void {
    if (this.queued !== undefined)
      this.frame.ownerDocument.defaultView?.cancelAnimationFrame(this.queued);
    for (const icon of this.icons.values()) icon.remove();
    this.icons.clear();
    this.comments.clear();
  }
}
