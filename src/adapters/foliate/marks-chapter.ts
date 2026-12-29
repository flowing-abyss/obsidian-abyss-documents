import type { TextSelection } from '../../document-core/annotation-interaction.js';
import { matchesSource } from './book.js';
import { BookComments } from './comments.js';
import type { EpubMark } from './epub-state.js';
import { PenStroke } from './pen.js';
import { offsets, textRange } from './publication.js';

export function resolveMark(doc: Document, mark: EpubMark, strict = false): Range | null {
  const { start, end, prefix, exact, suffix } = mark;
  const text = doc.body.textContent;
  if (strict) return matchesSource(text, mark) ? textRange(doc, start, end) : null;
  const context = prefix + exact + suffix;
  const match = text.indexOf(context);
  if (match < 0) {
    return null;
  }
  const length = Array.from(exact).length;
  if (text.indexOf(context, match + 1) < 0) {
    const moved = Array.from(text.slice(0, match + prefix.length)).length;
    return textRange(doc, moved, moved + length);
  }
  if (end - start === length) {
    const from = start - Array.from(prefix).length;
    const to = end + Array.from(suffix).length;
    const characters = Array.from(text);
    if (from >= 0 && characters.slice(from, to).join('') === context) {
      return textRange(doc, start, end);
    }
  }
  return null;
}

function highlights(win: {
  CSS?: { highlights?: HighlightRegistry };
}): HighlightRegistry | undefined {
  return win.CSS?.highlights;
}

interface Events {
  readonly writable: boolean;
  allowHighlight(range: Range): boolean;
  readonly strict?: boolean;
  selection(value: TextSelection | null): void;
  focus(id: string | null, position: { x: number; y: number }, touch: boolean): boolean;
  error(cause: unknown): void;
}
interface Painted {
  mark: EpubMark;
  range: Range;
}

function sameSelector(a: EpubMark, b: EpubMark): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.exact === b.exact &&
    a.prefix === b.prefix &&
    a.suffix === b.suffix
  );
}

interface Selected {
  token: string;
  range: Range;
  text: string;
  retained: boolean;
}

function throughFrame(rect: DOMRect, frame: Element): DOMRect {
  const bounds = frame.getBoundingClientRect();
  const width = frame.clientWidth + 2 * frame.clientLeft;
  const height = frame.clientHeight + 2 * frame.clientTop;
  const sx = width === 0 ? 1 : bounds.width / width;
  const sy = height === 0 ? 1 : bounds.height / height;
  const owner = frame.ownerDocument.defaultView;
  if (owner === null) {
    throw new Error('The book frame has closed.');
  }
  return new owner.DOMRect(
    bounds.left + (frame.clientLeft + rect.left) * sx,
    bounds.top + (frame.clientTop + rect.top) * sy,
    rect.width * sx,
    rect.height * sy,
  );
}

function sameRange(a: Range, b: Range): boolean {
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}
function selectionRange(doc: Document): Range | null {
  const selection = doc.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) {
    return null;
  }
  const range = selection.getRangeAt(0);
  return doc.body.contains(range.commonAncestorContainer) ? range : null;
}

const fallback = 'abyss-selection';
const fallbackStyle = '::highlight(abyss-selection){background-color:#6199ff66}';

export class ChapterMarks {
  private readonly win: Window & typeof globalThis;
  private readonly abort: AbortController;
  private readonly comments: BookComments;
  private readonly ranges = new Map<string, Painted>();
  private rules = fallbackStyle;
  private readonly style: HTMLElement;
  private readonly registry: HighlightRegistry | undefined;
  private selected: Selected | null = null;
  private moving = false;
  private adjustable = false;
  private suppressClick = false;
  private selectionAtDown: string | undefined;
  private input: TextSelection['input'] = 'keyboard';

  constructor(
    private readonly doc: Document,
    readonly source: string,
    private readonly outer: HTMLIFrameElement,
    private readonly events: Events,
  ) {
    const win = doc.defaultView;
    if (win === null) {
      throw new Error('Missing chapter window.');
    }
    this.win = win;
    this.comments = new BookComments(outer, (range) => this.rects(range));
    this.registry = highlights(win);
    this.abort = new win.AbortController();
    const options = { signal: this.abort.signal, capture: true };
    this.bindPointers(doc, options);
    doc.addEventListener(
      'selectionchange',
      () => {
        this.capture();
      },
      options,
    );
    doc.addEventListener(
      'keydown',
      () => {
        this.adjustable = false;
        this.input = 'keyboard';
      },
      options,
    );
    doc.addEventListener(
      'click',
      (event) => {
        this.click(event);
      },
      options,
    );
    this.style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
    doc.head.append(this.style);
  }

  private bindPointers(doc: Document, options: { signal: AbortSignal; capture: boolean }): void {
    const pen = new PenStroke(doc, options.signal);
    doc.addEventListener(
      'pointerdown',
      (event) => {
        if (!pen.start(event)) return;
        this.adjustable = false;
        this.input = event.pointerType === 'touch' ? 'touch' : 'pointer';
        this.moving = true;
        this.selectionAtDown = this.selected?.token;
        this.suppressClick = false;
      },
      options,
    );
    doc.addEventListener(
      'pointerup',
      (event) => {
        if (!pen.finish(event)) return;
        this.moving = false;
        this.suppressClick = selectionRange(doc) !== null;
        this.capture();
      },
      options,
    );
    doc.addEventListener(
      'contextmenu',
      (event) => {
        if (this.input === 'touch' && selectionRange(doc) !== null) {
          this.adjustable = true;
          this.moving = false;
          this.capture();
          if (this.events.writable) event.preventDefault();
        }
      },
      options,
    );
    doc.addEventListener(
      'pointercancel',
      (event) => {
        if (!pen.finish(event)) return;
        this.moving = false;
        if (this.input === 'touch') {
          this.adjustable = true;
          this.capture();
        }
      },
      options,
    );
  }

  private project(rect: DOMRect): DOMRect {
    const frame = this.win.frameElement;
    const inner = frame === null || frame === this.outer ? rect : throughFrame(rect, frame);
    return throughFrame(inner, this.outer);
  }

  private rects(range: Range): DOMRect[] {
    return Array.from(range.getClientRects())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((rect) => this.project(rect));
  }

  anchor(key: string): DOMRect | null {
    const range = this.selected?.token === key ? this.selected.range : this.ranges.get(key)?.range;
    return range === undefined ? null : (this.rects(range).pop() ?? null);
  }

  private capture(): void {
    if (this.moving) {
      return;
    }
    const range = selectionRange(this.doc);
    if (range === null) {
      this.collapsed();
      return;
    }
    this.registry?.delete(fallback);
    if (this.selected !== null && sameRange(this.selected.range, range)) {
      return;
    }
    const text = range.toString();
    const clientRects = this.rects(range);
    const clientRect = clientRects[clientRects.length - 1];
    if (text.trim() === '' || clientRect === undefined) {
      return;
    }
    const token = `selection:${this.win.crypto.randomUUID()}`;
    this.selected = { range: range.cloneRange(), token, text, retained: false };
    this.events.selection({
      token,
      text,
      input: this.input,
      adjustable: this.adjustable,
      clientRect,
      clientRects,
    });
  }

  private collapsed(): void {
    if (this.selected === null) {
      return;
    }
    if (this.selected.retained) {
      this.registry?.set(fallback, new this.win.Highlight(this.selected.range));
    } else {
      this.selected = null;
      this.events.selection(null);
    }
  }

  selectedText(
    token: string,
  ): Pick<EpubMark, 'source' | 'start' | 'end' | 'exact' | 'prefix' | 'suffix'> | null {
    const active = this.selected;
    if (
      active?.token !== token ||
      active.range.toString() !== active.text ||
      /\p{Surrogate}/u.test(active.text)
    ) {
      return null;
    }
    const current = selectionRange(this.doc);
    if (current === null ? !active.retained : !sameRange(current, active.range)) {
      return null;
    }
    if (!this.events.allowHighlight(active.range)) return null;
    return { source: this.source, ...offsets(active.range) };
  }

  retain(token: string): boolean {
    if (this.selected?.token !== token) {
      return false;
    }
    this.selected.retained = true;
    return true;
  }
  release(token: string): boolean {
    if (this.selected?.token !== token) {
      return false;
    }
    const native = selectionRange(this.doc);
    if (native !== null && sameRange(this.selected.range, native)) {
      this.doc.getSelection()?.removeAllRanges();
    }
    this.selected = null;
    this.registry?.delete(fallback);
    return true;
  }

  get hasSelection(): boolean {
    return this.selected !== null;
  }

  private click(event: MouseEvent): void {
    // Android may collapse the old native range only after click. A new
    // selection has a different token, and still owns its finishing click.
    const existing =
      this.selectionAtDown !== undefined && this.selectionAtDown === this.selected?.token;
    this.selectionAtDown = undefined;
    const suppress = this.suppressClick;
    this.suppressClick = false;
    if (!existing && (suppress || selectionRange(this.doc) !== null)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (
      event.target instanceof this.win.Element &&
      event.target.closest('[data-book-href],.abyss-note-back,[data-abyss-label],img,svg') !== null
    ) {
      return;
    }
    const { clientX: x, clientY: y } = event;
    const point = this.project(new this.win.DOMRect(x, y));
    const touch = this.input === 'touch';
    const found = this.hitTest(x, y, touch);
    if (this.events.focus(found, point, touch)) {
      // Some WebViews dispatch non-cancelable clicks. Consuming the event must
      // not depend on preventDefault being reflected in defaultPrevented.
      event.preventDefault();
      event.stopPropagation();
    }
  }

  private hitTest(x: number, y: number, touch: boolean): string | null {
    let found: string | null = null;
    let nearest = touch ? 4 : 0;
    for (const [id, { range }] of this.ranges) {
      for (const r of Array.from(range.getClientRects())) {
        const distance = Math.max(0, r.left - x, x - r.right, r.top - y, y - r.bottom);
        if (distance <= nearest) {
          nearest = distance;
          found = id;
        }
      }
    }
    return found;
  }

  clearMarks(keep?: Set<string>): void {
    for (const id of this.ranges.keys()) {
      if (keep?.has(id) === true) {
        continue;
      }
      this.registry?.delete(`abyss-${id}`);
      this.ranges.delete(id);
    }
  }

  private paintMark(mark: EpubMark): string {
    const cached = this.ranges.get(mark.id);
    const name = `abyss-${mark.id}`;
    if (cached === undefined || !sameSelector(mark, cached.mark)) {
      const range = resolveMark(this.doc, mark, this.events.strict);
      if (range === null) {
        return '';
      }
      if (this.registry === undefined) {
        throw new Error('Highlights are unavailable in this WebView.');
      }
      this.registry.set(name, new this.win.Highlight(range));
      this.ranges.set(mark.id, { range, mark });
    }
    this.comments.observe(mark.id, mark.comment, this.ranges.get(mark.id)?.range);
    const color = /^#[\da-f]{6}$/iu.test(mark.color) ? mark.color : '#ffd400';
    return `::highlight(${name}){background-color:${color}66}`;
  }

  indicate(id: string | null): void {
    this.style.textContent =
      this.rules +
      (id !== null && this.ranges.has(id)
        ? `::highlight(abyss-${id}){text-decoration:underline}`
        : '');
  }

  positionComments(): void {
    this.comments.schedule();
  }

  paint(marks: readonly EpubMark[], active: string | null): void {
    this.comments.reset();
    const keep = new Set<string>();
    let rules = fallbackStyle;
    try {
      for (const mark of marks) {
        if (mark.source !== this.source) {
          continue;
        }
        const rule = this.paintMark(mark);
        if (rule !== '') {
          rules += rule;
          keep.add(mark.id);
        }
      }
    } catch (cause) {
      this.events.error(cause);
    }
    this.clearMarks(keep);
    this.rules = rules;
    this.indicate(active);
    this.positionComments();
  }

  destroy(): void {
    this.comments.destroy();
    this.abort.abort();
    this.clearMarks();
    this.style.remove();
    this.registry?.delete(fallback);
    if (this.selected !== null) {
      this.selected = null;
      this.events.selection(null);
    }
  }
}
