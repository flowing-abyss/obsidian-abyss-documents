import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import type {
  AnnotationActivationSource,
  AnnotationFocus,
  AnnotationTool,
  AnnotationUpdate,
  SelectionAction,
  TextSelection,
} from '../../document-core/annotation-interaction.js';
import {
  isConvertibleAnnotationType,
  isMarkupTool,
  type AnnotationPoint,
  type DocumentAnnotation,
  type MarkupTool,
} from '../../document-core/annotations.js';
import type { ViewportAnnotationChange } from '../../document-core/document.js';
import { markCommentIndicator } from './pdf-comment-indicators.js';
import { clearFrame } from './pdf-frame.js';
import {
  asDocumentMark,
  importedMark,
  markPoint,
  newMark,
  paintMark,
  rgb,
  shape,
  textMark,
  TYPES,
  type Mark,
  type MarkupView,
} from './pdf-markup-geometry.js';

import { markupIdentity } from './pdf-annotations.js';
import { completeSpan, MAX_SPAN_PAGES } from './pdf-markup-span.js';
import type { PdfTextSelection } from './pdf-selection-observer.js';

interface MarkupHost {
  readonly root: HTMLElement;
  readonly storage: Pick<PDFDocumentProxy['annotationStorage'], 'setValue' | 'remove'>;
  view(index: number): MarkupView | undefined;
  command(cmd: () => void, undo: () => void): void;
  focus(focus: AnnotationFocus, id: string): void;
  clear(): void;
  change(change: ViewportAnnotationChange): void;
  fail(error: unknown): void;
}

interface Drag {
  readonly mark: Mark;
  readonly start: AnnotationPoint;
  readonly pointerId: number;
  readonly view: MarkupView;
  preview?: SVGSVGElement;
}

export class PdfMarkup {
  color = '#ffd400';
  private tool: MarkupTool | null = null;
  private readonly indicators = new WeakMap<SVGSVGElement, HTMLElement>();
  private readonly marks = new Map<string, Mark>();
  private readonly ambiguous = new Set<string>();
  private readonly touched = new Set<string>();
  private readonly abort: AbortController;
  private drag: Drag | null = null;
  private readonly idleListeners = new Set<() => void>();
  private selected: string | null = null;
  private activeFragment: string | null = null;
  private suppressClick = false;

  constructor(private readonly host: MarkupHost) {
    const root = host.root;
    this.abort = new (root.win as Window & typeof globalThis).AbortController();
    const opts = { capture: true, signal: this.abort.signal };
    root.addEventListener('pointerdown', this.down, opts);
    root.win.addEventListener('pointermove', this.move, opts);
    root.win.addEventListener('pointerup', this.up, opts);
    root.win.addEventListener('pointercancel', this.cancel, opts);
    root.win.addEventListener('blur', this.cancel, opts);
    root.addEventListener('click', this.click, opts);
  }

  destroy(): void {
    this.abort.abort();
    this.cancel();
    this.marks.clear();
    this.touched.clear();
  }

  setTool(tool: AnnotationTool): void {
    this.cancel();
    this.tool = isMarkupTool(tool) ? tool : null;
    this.host.root.toggleAttribute('data-drawing-markup', this.drawing);
  }
  private get drawing(): boolean {
    return this.tool !== null && this.tool !== 'underline' && this.tool !== 'strikeout';
  }
  whenIdle(): Promise<void> {
    return this.pending
      ? new Promise<void>((resolve) => this.idleListeners.add(resolve))
      : Promise.resolve();
  }

  get pending(): boolean {
    return this.drag !== null;
  }

  render(index: number): void {
    const view = this.host.view(index);
    if (view === undefined) return;
    const raw = view.annotationLayer?.abyssAnnotations;
    if (raw != null) this.load(raw, index);
    for (const mark of this.marks.values()) {
      if (mark.pageIndex === index && this.node(mark.key) === null) this.paint(view, mark);
    }
  }

  load(raw: readonly unknown[], index: number): void {
    for (const data of raw) {
      const mark = importedMark(data, index);
      if (mark === null || this.touched.has(mark.key)) continue;
      const previous = this.marks.get(mark.key);
      if (previous !== undefined && previous.id !== mark.id) this.ambiguous.add(mark.key);
      this.marks.set(mark.key, mark);
    }
  }
  private paint(view: MarkupView, mark: Mark): void {
    const svg = paintMark(view, mark);
    if (mark.abyssKind !== 'text-note' && mark.comment.trim().length > 0)
      this.indicators.set(svg, markCommentIndicator(view, mark));
    if (mark.key === this.selected) this.frame(mark, svg, view);
  }
  private frame(mark: Mark, svg: SVGSVGElement, view: MarkupView): void {
    clearFrame(this.host.root);
    svg.firstElementChild?.setAttribute('data-abyss-annotation-selected', 'true');
    const [left, bottom, right, top] = mark.rect as [number, number, number, number];
    const rect = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.classList.add('abyss-annotation-frame');
    rect.setAttribute('transform', `matrix(${view.viewport.transform.join(' ')})`);
    const pad = 3 / Math.hypot(view.viewport.transform[0] ?? 1, view.viewport.transform[1] ?? 0);
    rect.setAttribute('x', String(left - pad));
    rect.setAttribute('y', String(bottom - pad));
    rect.setAttribute('width', String(right - left + 2 * pad));
    rect.setAttribute('height', String(top - bottom + 2 * pad));
    svg.append(rect);
  }

  private removeMark(id: string): void {
    const svg = this.node(id)?.ownerSVGElement;
    if (svg == null) return;
    this.indicators.get(svg)?.remove();
    svg.remove();
  }
  private node(id: string): SVGPathElement | null {
    const mark = this.marks.get(id);
    if (mark === undefined) return null;
    return (
      this.host
        .view(mark.pageIndex)
        ?.div.querySelector<SVGPathElement>(
          `[data-abyss-markup][data-annotation-id="${CSS.escape(id)}"]`,
        ) ?? null
    );
  }
  has(id: string): boolean {
    return this.members(id).length > 0;
  }
  anchor(id: string): DOMRect | null {
    if (this.activeFragment !== null && this.primary(this.activeFragment)?.key === id) {
      const active = this.node(this.activeFragment);
      if (active !== null) return active.getBoundingClientRect();
    }
    return this.node(id)?.getBoundingClientRect() ?? null;
  }
  select(id: string | null): boolean {
    this.selected = id;
    if (id === null) this.activeFragment = null;
    clearFrame(this.host.root);
    if (id === null) return false;
    const node = this.node(id);
    const mark = this.marks.get(id);
    if (mark === undefined || node?.ownerSVGElement == null) return false;
    const view = this.host.view(mark.pageIndex);
    if (view === undefined) return false;
    this.frame(mark, node.ownerSVGElement, view);
    return true;
  }
  private position(id: string): { x: number; y: number } {
    const rect = this.anchor(id);
    return { x: rect?.left ?? 0, y: rect?.bottom ?? 0 };
  }

  continuationOf(id: string): { id: string; pageIndex: number } | undefined {
    const part = this.marks.get(id);
    if (part?.abyssSpan === undefined || part.abyssSpan[0] === 0) return;
    const pageIndex = part.pageIndex - part.abyssSpan[0];
    return { id: markupIdentity(part.abyssId, pageIndex), pageIndex };
  }

  primary(id: string): Mark | undefined {
    return this.members(id)[0];
  }

  missingPages(id: string): number[] {
    const mark = this.marks.get(id);
    if (mark?.abyssSpan === undefined) return [];
    const [offset, count] = mark.abyssSpan;
    const start = mark.pageIndex - offset;
    return Array.from({ length: count }, (_, i) => start + i).filter(
      (i) => !this.marks.has(markupIdentity(mark.abyssId, i)),
    );
  }

  private members(id: string): Mark[] {
    const mark = this.editableMark(id);
    if (mark === undefined) return [];
    if (mark.abyssSpan === undefined) return [mark];
    const [offset, count] = mark.abyssSpan;
    const parts: Mark[] = [];
    for (let i = 0; i < count; i++) {
      const part = this.editableMark(markupIdentity(mark.abyssId, mark.pageIndex - offset + i));
      if (part === undefined) return [];
      parts.push(part);
    }
    return completeSpan(parts) ? parts : [];
  }

  private editableMark(id: string): Mark | undefined {
    if (this.ambiguous.has(id)) throw new Error('Duplicate annotation name on this page.');
    return this.marks.get(id);
  }

  activate(id: string, source: AnnotationActivationSource | null): boolean {
    const parts = this.members(id);
    const mark = parts[0];
    if (mark === undefined) return false;
    const view = this.host.view(mark.pageIndex);
    if (view === undefined) return false;
    this.activeFragment = mark.abyssSpan === undefined ? null : id;
    this.select(id);
    const position = source?.clientPosition ?? this.position(id);

    this.host.focus(
      {
        ...markupFocusOptions(source),
        position,
        annotations: [documentMark(parts, view)],
        editable: true,
      },
      mark.key,
    );
    return true;
  }

  createText(
    segments: readonly TextSelection[],
    action: SelectionAction,
    focus?: TextSelection['clientRect'],
  ): DocumentAnnotation {
    const kind = action.textStyle ?? 'highlight';
    const comment = action.kind === 'comment' ? action.seed : '';
    const parts = this.spanMarks(segments, kind, action.color, comment);
    const first = parts[0];
    const view = first === undefined ? undefined : this.host.view(first.pageIndex);
    if (view === undefined || (parts.length > 1 && !completeSpan(parts)))
      throw new Error('Invalid PDF selection.');
    const annotation = documentMark(parts, view);
    this.host.root.ownerDocument.getSelection()?.removeAllRanges();
    this.commit([], parts);
    const index = segments.findIndex(
      (segment) => focus !== undefined && segment.clientRects.includes(focus),
    );
    this.activeFragment = parts[index]?.key ?? null;
    return annotation;
  }
  private spanMarks(
    segments: readonly TextSelection[],
    kind: Mark['abyssKind'],
    color: string,
    comment: string,
  ): Mark[] {
    if (segments.length > MAX_SPAN_PAGES) throw new Error('Too many pages selected.');
    const parts: Mark[] = [];
    for (const segment of segments) {
      if (segment.pageIndex === undefined) throw new Error('Missing page number.');
      const view = this.host.view(segment.pageIndex);
      const mark = view === undefined ? null : textMark(view, segment, kind, color);
      if (mark === null) throw new Error('The selected PDF text is no longer visible.');
      if (segments.length === 1) return [{ ...mark, comment }];
      const abyssId = parts[0]?.abyssId ?? mark.abyssId;
      parts.push({
        ...mark,
        abyssId,
        key: markupIdentity(abyssId, mark.pageIndex),
        abyssSpan: [parts.length, segments.length],
        comment,
      });
    }
    return parts;
  }

  get preferredMarkup(): TextSelection['preferredMarkup'] {
    return this.tool === 'underline' || this.tool === 'strikeout'
      ? { style: this.tool, color: this.color }
      : undefined;
  }
  selection(selection: PdfTextSelection): boolean {
    if (selection.adjustable === true || selection.pageIndex === undefined) return false;
    return this.commitTextTool(selection, selection.pageIndex);
  }

  private commitTextTool(selection: PdfTextSelection, pageIndex: number): boolean {
    if (this.tool !== 'underline' && this.tool !== 'strikeout') return false;
    if (selection.segments !== undefined) {
      try {
        const annotation = this.createText(
          selection.segments,
          {
            kind: 'highlight',
            textStyle: this.tool,
            color: this.color,
          },
          selection.clientRect,
        );
        if (annotation.identity.kind === 'stable')
          this.activate(this.activeFragment ?? annotation.identity.id, null);
      } catch (error) {
        this.host.fail(error);
      }
      return true;
    }
    const view = this.host.view(pageIndex);
    if (view === undefined) return false;
    const mark = textMark(view, selection, this.tool, this.color);
    if (mark === null) return false;
    this.host.root.ownerDocument.getSelection()?.removeAllRanges();
    this.create(mark);
    return true;
  }

  update(id: string, update: Omit<AnnotationUpdate, 'annotations'>): boolean {
    const before = this.members(id);
    const first = before[0];
    if (first === undefined) return false;
    if (update.textStyle !== undefined && !isConvertibleAnnotationType(first.abyssKind))
      return false;
    const abyssKind = update.textStyle ?? first.abyssKind;
    this.commit(
      before,
      before.map((mark) => ({
        ...mark,
        abyssKind,
        annotationType: TYPES[abyssKind],
        color: update.color !== undefined ? rgb(update.color) : mark.color,
        comment: update.comment ?? mark.comment,
      })),
    );
    return true;
  }
  remove(id: string): boolean {
    const before = this.members(id);
    if (before.length === 0) return false;
    this.commit(before, []);
    return true;
  }

  private create(mark: Mark): void {
    this.commit([], [mark]);
    this.activate(mark.key, null);
  }
  private commit(before: readonly Mark[], after: readonly Mark[]): void {
    this.host.command(
      () => {
        this.apply(after, before);
      },
      () => {
        this.apply(before, after);
      },
    );
  }
  private apply(current: readonly Mark[], previous: readonly Mark[]): void {
    const deleted = current.length === 0;
    const parts = deleted ? previous : current;
    const first = parts[0];
    if (first === undefined) return;
    this.applyParts(parts, previous, deleted);
    if (deleted) this.host.change({ operation: 'remove', nativeId: first.key });
    else {
      const view = this.host.view(first.pageIndex);
      if (view !== undefined) this.publish(first, documentMark(parts, view));
    }
  }

  private applyParts(parts: readonly Mark[], previous: readonly Mark[], deleted: boolean): void {
    // PDF.js executes the command before registering its undo callback.
    const started: Mark[] = [];
    try {
      for (const mark of parts) {
        started.push(previous[started.length] ?? mark);
        this.applyPart(mark, deleted);
      }
    } catch (error) {
      if (parts.length > 1) this.rollbackParts(started, previous.length === 0);
      throw error;
    }
  }

  private rollbackParts(started: readonly Mark[], deleted: boolean): void {
    for (const mark of started) {
      try {
        this.applyPart(mark, deleted);
      } catch (cause) {
        this.host.fail(cause);
      }
    }
  }

  private applyPart(mark: Mark, deleted: boolean): void {
    const { key: nativeId, pageIndex } = mark;
    const key = `pdfjs_internal_editor_abyss_${nativeId}`;
    if (deleted && mark.id === undefined) this.host.storage.remove(key);
    else this.host.storage.setValue(key, { ...mark, deleted });
    this.touched.add(nativeId);
    this.removeMark(nativeId);
    if (deleted) {
      this.marks.delete(nativeId);
      return;
    }
    this.marks.set(nativeId, mark);
    const view = this.host.view(pageIndex);
    if (view === undefined) return;
    this.paint(view, mark);
  }

  private publish(mark: Mark, annotation: DocumentAnnotation): void {
    const { key: nativeId, pageIndex } = mark;

    const { color, comment, tags, links, selectedText, type } = annotation;
    const geometry = annotation.anchor.kind === 'fixed-page' ? annotation.anchor.geometry : null;
    const rects = geometry?.kind === 'rectangle' ? [geometry.rectangle] : [];
    this.host.change({
      operation: 'upsert',
      annotation: {
        nativeId,
        pageIndex,
        type,
        color: color ?? this.color,
        comment,
        tags,
        links,
        selectedText: selectedText ?? '',
        rects,
        writable: true,
        authoritative: true,
        geometry: geometry ?? undefined,
      },
    });
  }

  readonly cancel = (): void => {
    if (this.drag !== null) {
      const { view, pointerId } = this.drag;
      if (typeof view.div.hasPointerCapture === 'function' && view.div.hasPointerCapture(pointerId))
        view.div.releasePointerCapture(pointerId);
    }
    this.drag?.preview?.remove();
    this.drag = null;
    for (const notify of this.idleListeners) notify();
    this.idleListeners.clear();
  };
  private readonly down = (event: PointerEvent): void => {
    this.suppressClick = false;
    if (this.drag !== null) {
      this.cancel();
      return;
    }
    if (!this.drawing || this.tool === null || event.button !== 0 || !event.isPrimary) return;
    this.start(event, this.tool);
  };
  private start(event: PointerEvent, tool: MarkupTool): void {
    const target = event.target as Element;
    if (
      target.closest(
        'input, textarea, select, button, [contenteditable]:not([contenteditable=false])',
      ) !== null
    )
      return;
    const page = target.closest<HTMLElement>('.page[data-page-number]');
    if (page === null) return;
    const index = Number(page.dataset['pageNumber']) - 1;
    const view = this.host.view(index);
    if (view?.div !== page) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    // Canceling the pointer event also suppresses the browser's normal focus transfer.
    this.host.root.focus({ preventScroll: true });
    if (event.isTrusted && typeof page.setPointerCapture === 'function')
      page.setPointerCapture(event.pointerId);
    this.suppressClick = true;
    this.drag = {
      view,
      mark: newMark(view, index, tool, this.color),
      start: markPoint(view, event.clientX, event.clientY),
      pointerId: event.pointerId,
    };
  }
  private readonly click = (event: MouseEvent): void => {
    if (!this.suppressClick) return;
    this.suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  private readonly move = (event: PointerEvent): void => {
    const drag = this.drag;
    if (drag?.pointerId !== event.pointerId) return;
    const end = markPoint(drag.view, event.clientX, event.clientY);
    drag.preview?.remove();
    drag.preview = paintMark(drag.view, shape(drag.mark, drag.start, end, drag.view), true);
  };
  private readonly up = (event: PointerEvent): void => {
    const drag = this.drag;
    if (drag?.pointerId !== event.pointerId) return;
    this.cancel();
    const { mark, view, start } = drag;
    const end = markPoint(view, event.clientX, event.clientY);
    if (!validGesture(mark.abyssKind, start, end)) {
      this.host.clear();
      return;
    }
    try {
      this.create(shape(mark, start, end, view));
    } catch (error) {
      this.host.fail(error);
    }
  };
}

function validGesture(kind: Mark['abyssKind'], a: AnnotationPoint, b: AnnotationPoint): boolean {
  if (kind === 'text-note') return true;
  const w = Math.abs(a.x - b.x),
    h = Math.abs(a.y - b.y);
  return kind === 'arrow' ? Math.hypot(w, h) > 3 : Math.min(w, h) > 2;
}

function markupFocusOptions(
  source: AnnotationActivationSource | null,
): Pick<AnnotationFocus, 'activation' | 'focusComment'> {
  if (source?.kind === 'sidebar' && source.rowId !== undefined)
    return { activation: { kind: 'sidebar', rowId: source.rowId } };
  return { focusComment: source?.kind === 'root-click' && source.preserveNativeSelection !== true };
}

function documentMark(parts: readonly Mark[], view: MarkupView): DocumentAnnotation {
  const first = parts[0];
  if (first === undefined) throw new Error('Missing PDF annotation.');
  return asDocumentMark(
    parts.length === 1
      ? first
      : { ...first, abyssQuote: parts.map((p) => p.abyssQuote).join('\n') },
    view,
  );
}
