interface Boundary {
  readonly node: Text;
  readonly offset: number;
}

interface Fragment {
  readonly node: HTMLElement;
  readonly rect: DOMRect;
}

interface Drag {
  page: Element;
  spans: Fragment[];
  readonly anchor: Boundary;
  readonly x: number;
  readonly y: number;
}

// PDF.js positions text runs over a canvas. Only intercept a narrow strip at a
// run edge, or explicit Shift drags through annotation hit surfaces.
export class PdfTextDrag {
  private gesture: Drag | null = null;
  completed = false;

  start(event: PointerEvent): void {
    this.finish();
    this.completed = false;
    const target = event.target;
    if (!canStart(event, target)) return;
    const page = target.closest('.page');
    if (page === null) return;
    const spans = fragments(page);
    const { clientX: x, clientY: y } = event;
    const first = nearest(spans, x, y);
    if (first === undefined || !acceptStart(first.rect, event)) return;
    const anchor = boundary(first, x, y);
    if (
      anchor === null ||
      typeof page.ownerDocument.getSelection()?.setBaseAndExtent !== 'function'
    )
      return;
    this.gesture = { page, spans, anchor, x, y };
    event.preventDefault();
  }

  move(event: PointerEvent): void {
    const drag = this.gesture;
    if (drag?.anchor.node.isConnected !== true) return;
    const { clientX: x, clientY: y } = event;
    if (!this.completed && Math.hypot(drag.x - x, drag.y - y) < 3) return;
    const page = eventPage(event.target);
    if (page !== null && needsFragments(drag, page)) {
      drag.page = page;
      drag.spans = fragments(page);
    }
    const last = nearest(drag.spans, x, y);
    if (last === undefined) return;
    const end = boundary(last, x, y);
    if (end === null) return;
    const { node, offset } = drag.anchor;
    node.ownerDocument.getSelection()?.setBaseAndExtent(node, offset, end.node, end.offset);
    this.completed = true;
    event.preventDefault();
  }

  finish(): void {
    this.gesture = null;
  }
}

function eventPage(target: EventTarget | null): Element | null {
  return target !== null && 'closest' in target ? (target as Element).closest('.page') : null;
}

function canStart(event: PointerEvent, target: EventTarget | null): target is Element {
  if (
    event.pointerType !== 'mouse' ||
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey
  )
    return false;
  if (target === null || !('closest' in target)) return false;
  const element = target as Element;
  if (
    element.closest(
      'a,button,input,textarea,select,[contenteditable=true],.inkEditing,.freeTextEditing,[data-erasing-ink]',
    ) !== null
  )
    return false;
  return (
    event.shiftKey ||
    element.closest(
      '.textLayer span,.annotationLayer,.annotationEditorLayer,[data-abyss-markup]',
    ) === null
  );
}

function acceptStart(rect: DOMRect, event: PointerEvent): boolean {
  const { clientX: x, clientY: y } = event;
  const gap = Math.max(rect.left - x, x - rect.right);
  return (
    y >= rect.top &&
    y <= rect.bottom &&
    gap <= Math.min(42, 1.4 * rect.height) &&
    (gap >= 0 || event.shiftKey)
  );
}

function fragments(page: Element): Fragment[] {
  return Array.from(
    page.querySelectorAll<HTMLElement>('.textLayer span:not(.markedContent,.highlight)'),
    (node) => ({ node, rect: node.getBoundingClientRect() }),
  ).filter(({ rect }) => rect.width > 0 && rect.height > 0);
}

function distance(rect: DOMRect, x: number, y: number): number {
  return Math.hypot(
    Math.max(0, rect.left - x, x - rect.right),
    2 * Math.max(0, rect.top - y, y - rect.bottom),
  );
}

function nearest(spans: Fragment[], x: number, y: number): Fragment | undefined {
  let best: Fragment | undefined,
    score = Infinity;
  for (const span of spans) {
    const d = distance(span.rect, x, y);
    if (d < score) {
      best = span;
      score = d;
    }
  }
  return best;
}

function boundary({ node }: Fragment, x: number, y: number): Boundary | null {
  const doc = node.ownerDocument;
  const range = doc.createRange();
  const walker = doc.createTreeWalker(node, 4);
  let result: Boundary | null = null,
    score = Infinity;
  const rtl = doc.defaultView?.getComputedStyle(node).direction === 'rtl';
  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    const text = next as Text;
    let offset = 0;
    for (const char of text.data) {
      range.setStart(text, offset);
      range.setEnd(text, offset + char.length);
      const rect = range.getBoundingClientRect();
      const d = distance(rect, x, y);
      if (rect.width > 0 && d < score) {
        const after = x >= rect.left + rect.width / 2 !== rtl;
        result = { node: text, offset: offset + Number(after) * char.length };
        score = d;
      }
      offset += char.length;
    }
  }
  return result;
}

function needsFragments(drag: Drag, page: Element): boolean {
  return page !== drag.page || drag.spans[0]?.node.isConnected !== true;
}
