import { checksum } from '../foliate/crc32.js';
import { textRange } from '../foliate/publication.js';

interface HtmlPoint {
  offset: number;
  crc: string;
  fraction: number;
}

export function parseHtmlPosition(address: string): HtmlPoint | null {
  const match = /^html:1:(0|[1-9]\d{0,15}):([a-f0-9]{8}):(0|[1-9]\d{0,4})$/u.exec(address);
  if (match === null) return null;
  const offset = Number(match[1]);
  const fraction = Number(match[3]) / 10000;
  if (!Number.isSafeInteger(offset) || fraction > 1) return null;
  return { offset, crc: String(match[2]), fraction };
}

function scalarLength(value: string): number {
  return value.length - (value.match(/[\u{10000}-\u{10ffff}]/gu)?.length ?? 0);
}

function caret(doc: Document, x: number, y: number): Range | null {
  if (typeof doc.caretPositionFromPoint === 'function') {
    const point = doc.caretPositionFromPoint(x, y);
    if (point === null) return null;
    const range = doc.createRange();
    range.setStart(point.offsetNode, point.offset);
    return range;
  }
  // eslint-disable-next-line sonarjs/deprecation -- older Android WebViews expose only the Range API.
  return typeof doc.caretRangeFromPoint === 'function' ? doc.caretRangeFromPoint(x, y) : null;
}

export const inset = 12;

export function scrollBox(root: HTMLElement): {
  top: number;
  left: number;
  width: number;
  height: number;
  scale: number;
} {
  if (root === root.ownerDocument.documentElement)
    return { top: 0, left: 0, width: root.clientWidth, height: root.clientHeight, scale: 1 };
  const { top, left, width, height } = root.getBoundingClientRect();
  const scale = root.offsetHeight > 0 ? height / root.offsetHeight : 1;
  return {
    top: top + root.clientTop * scale,
    left: left + root.clientLeft * scale,
    width,
    height,
    scale,
  };
}

function floating(node: Node, root: HTMLElement): boolean {
  const win = node.ownerDocument?.defaultView;
  for (let el = node.parentElement; el !== null && el !== root; el = el.parentElement) {
    const position = win?.getComputedStyle(el).position;
    if (position === 'sticky' || position === 'fixed') return true;
  }
  return false;
}

function visibleText(root: HTMLElement): Range | undefined {
  const { left, top, width, height } = scrollBox(root);
  for (const y of [inset, 36, 72, height / 4]) {
    for (const x of [0.5, 0.3, 0.7]) {
      const range = caret(root.ownerDocument, left + x * width, top + y);
      if (range?.startContainer.nodeType !== 3 || !root.contains(range.startContainer)) continue;
      const rect = range.getBoundingClientRect();
      if (
        rect.height > 0 &&
        rect.bottom > top &&
        rect.top < top + height &&
        !floating(range.startContainer, root)
      )
        return range;
    }
  }
  return undefined;
}

// The sanitized text never changes. Index its nodes once instead of serializing
// a multi-megabyte range from the beginning of the article on every scroll.
export class HtmlPositions {
  private readonly text: string;
  private readonly starts = new WeakMap<Node, { units: number; scalars: number }>();
  private readonly length: number;
  constructor(private readonly doc: Document) {
    this.text = doc.body.textContent;
    let units = 0,
      scalars = 0;
    const walker = doc.createTreeWalker(doc.body, 4);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      this.starts.set(n, { units, scalars });
      const value = n.nodeValue ?? '';
      units += value.length;
      scalars += scalarLength(value);
    }
    this.length = scalars;
  }

  private context(units: number): string {
    const bytes = new TextEncoder().encode(this.text.slice(Math.max(0, units - 32), units + 32));
    return checksum(bytes).toString(16).padStart(8, '0');
  }
  private locate(range: Range): { offset: number; crc: string } {
    const start = this.starts.get(range.startContainer);
    if (start === undefined) throw new Error('Text outside the HTML snapshot.');
    const units = start.units + range.startOffset;
    return {
      offset: start.scalars + scalarLength(this.text.slice(start.units, units)),
      crc: this.context(units),
    };
  }
  sample(fraction: number, root: HTMLElement): { address: string; range: Range | undefined } {
    const range = visibleText(root);
    // End of text is reserved for image-only views, which resume by fraction.
    const { offset, crc } =
      range === undefined ? { offset: this.length, crc: '00000000' } : this.locate(range);
    return { range, address: `html:1:${offset}:${crc}:${Math.round(fraction * 10000)}` };
  }

  resolve(point: HtmlPoint): Range | null {
    if (point.fraction === 0 || point.fraction === 1 || point.offset >= this.length) return null;
    const range = textRange(this.doc, point.offset, point.offset + 1);
    return this.locate(range).crc === point.crc ? range : null;
  }
}
