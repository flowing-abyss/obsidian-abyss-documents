interface Caret {
  node: Node;
  offset: number;
}

function caret(doc: Document, event: PointerEvent): Caret | null {
  const { clientX: x, clientY: y } = event;
  const point =
    typeof doc.caretPositionFromPoint === 'function' ? doc.caretPositionFromPoint(x, y) : null;
  if (point !== null) return { node: point.offsetNode, offset: point.offset };
  // Safari and older Android WebViews expose the Range API only.
  // eslint-disable-next-line sonarjs/deprecation -- fallback for WebViews without caretPositionFromPoint.
  const range = doc.caretRangeFromPoint(x, y);
  return range === null ? null : { node: range.startContainer, offset: range.startOffset };
}

// Android sends a parallel touch stream to the paginator for each pen stroke.
// Only claim that stream when the nib actually starts over selectable text.
export class PenStroke {
  private stroke: { id: number; start: Caret; x: number; y: number; moved: boolean } | null = null;
  constructor(
    private readonly doc: Document,
    signal: AbortSignal,
  ) {
    const options = { capture: true, passive: false, signal };
    doc.addEventListener(
      'touchmove',
      (e) => {
        if (this.stroke !== null) {
          e.stopPropagation();
          e.preventDefault();
        }
      },
      options,
    );
    doc.addEventListener(
      'pointermove',
      (e) => {
        this.move(e);
      },
      options,
    );
  }

  start(event: PointerEvent): boolean {
    if (this.stroke !== null) return false;
    if (event.pointerType !== 'pen' || event.button !== 0) return true;
    const start = caret(this.doc, event);
    if (
      start?.node.nodeType !== 3 ||
      start.node.parentElement?.closest('[data-book-href],button') != null
    )
      return true;
    this.stroke = { id: event.pointerId, start, x: event.clientX, y: event.clientY, moved: false };
    event.preventDefault();
    return true;
  }

  private move(event: PointerEvent): void {
    const stroke = this.stroke;
    if (stroke?.id !== event.pointerId) return;
    if (!stroke.moved && Math.hypot(event.clientX - stroke.x, event.clientY - stroke.y) < 3) return;
    const end = caret(this.doc, event);
    if (end === null) return;
    stroke.moved = true;
    const { node, offset } = stroke.start;
    this.doc.getSelection()?.setBaseAndExtent(node, offset, end.node, end.offset);
    event.preventDefault();
  }

  finish(event: PointerEvent): boolean {
    if (this.stroke === null) return true;
    if (event.pointerId !== this.stroke.id) return false;
    if (event.type === 'pointerup') this.move(event);
    else if (this.stroke.moved) this.doc.getSelection()?.removeAllRanges();
    this.stroke = null;
    return true;
  }
}
