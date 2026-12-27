// Resizing a paginated chapter changes every line on the spread. Keep its
// original height during text entry and move only the visible window over it.
export class ReadingSheet {
  private readonly original: DOMRect;
  private readonly lineBottom: number;

  constructor(
    private readonly host: HTMLElement,
    anchor: DOMRect,
  ) {
    this.original = host.getBoundingClientRect();
    this.lineBottom = anchor.bottom - this.original.top;
    host.style.setProperty('--abyss-reading-height', `${String(this.original.height)}px`);
  }
  place(sheetTop: number, visibleBottom: number): boolean {
    const box = this.host.getBoundingClientRect();
    if (Math.abs(box.width - this.original.width) > 1 || box.height > this.original.height + 1) {
      this.release();
      return false;
    }
    const available = sheetTop - box.top;
    const keyboardOpen =
      box.height < this.original.height - 1 || visibleBottom < this.original.bottom - 1;
    const lift = keyboardOpen ? Math.min(0, available - this.lineBottom - 16) : 0;
    this.host.style.setProperty('--abyss-reading-lift', `${String(lift)}px`);
    return true;
  }
  release(): void {
    this.host.style.removeProperty('--abyss-reading-height');
    this.host.style.removeProperty('--abyss-reading-lift');
  }
}
