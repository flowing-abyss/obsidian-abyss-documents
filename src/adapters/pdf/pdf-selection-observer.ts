import type {
  SelectionRect as PdfSelectionRect,
  TextSelection,
} from '../../document-core/annotation-interaction.js';
import { PdfTextDrag } from './pdf-text-drag.js';
export interface PdfTextSelection extends TextSelection {
  readonly segments?: readonly TextSelection[];
}

export interface PdfSelectionObserver {
  onSelection(listener: (selection: PdfTextSelection | null) => void): () => void;
  validate(token: string): 'current' | 'stale';
  current?(token: string): PdfTextSelection | null;
  restore?(token: string): 'current' | 'stale';
  retain?(token: string): boolean;
  release?(token: string): boolean;
  resolveAnchor?(token: string): DOMRect | null;
  invalidate(): void;
}

interface SelectionIdentity {
  // Selection includes rendered line breaks. A restored DOM Range only includes text nodes.
  readonly rangeText: string;
  readonly anchorNode: Node;
  readonly anchorOffset: number;
  readonly focusNode: Node;
  readonly focusOffset: number;
  readonly layers: readonly HTMLElement[];
  readonly backward: boolean;
  readonly text: string;
  readonly pageIndex: number;
}

interface ActiveSelection extends CapturedSelection {
  readonly token: string;
}

type PageSelection = Omit<TextSelection, 'input' | 'token'>;

interface CapturedSelection extends SelectionIdentity {
  readonly pages: readonly PageSelection[];
  readonly input: PdfTextSelection['input'];
  readonly adjustable: boolean;
}

interface PendingSelectionPublication {
  readonly pageIndex: number | null;
  readonly selection: CapturedSelection | null;
}

let nextObserverSession = 0;
let nextSelectionIdentity = 0;

export class PdfDomSelectionObserver implements PdfSelectionObserver {
  private readonly ownerDocument: Document;
  private readonly ownerWindow: Window;
  private readonly listeners = new Set<(selection: PdfTextSelection | null) => void>();
  private readonly session = ++nextObserverSession;
  private active: ActiveSelection | null = null;
  private frame: number | null = null;
  private pendingPublication: PendingSelectionPublication | null = null;
  private revision = 0;
  private input: PdfTextSelection['input'] = 'keyboard';
  private readonly textDrag = new PdfTextDrag();
  get completedTextDrag(): boolean {
    return this.textDrag.completed;
  }

  private pointerGesture: {
    cancelled: boolean;
    readonly pointerId: number;
    readonly pointerType: string;
  } | null = null;
  private touchGesture = false;
  private adjustable = false;
  private suppressPointerSelection = false;
  private readonly selectionPreviews: HTMLElement[] = [];
  private retainedToken: string | null = null;
  private destroyed = false;

  constructor(private readonly root: HTMLElement) {
    this.ownerDocument = root.ownerDocument;
    const ownerWindow = this.ownerDocument.defaultView;
    if (ownerWindow === null) throw new DOMException('PDF selection owner has no window.');
    this.ownerWindow = ownerWindow;
    this.ownerDocument.addEventListener('selectionchange', this.onSelectionChange);
    this.root.addEventListener('pointerdown', this.onPointerDown, true);
    this.root.addEventListener('touchstart', this.onTouchStart, { passive: true });
    this.root.addEventListener('contextmenu', this.onTouchSelection, true);
    this.root.addEventListener('keydown', this.onKeyDown);
    this.ownerWindow.addEventListener('pointercancel', this.onPointerCancel, true);
    this.ownerWindow.addEventListener('pointermove', this.onPointerMove, true);
    this.ownerWindow.addEventListener('pointerup', this.onPointerUp, true);
    this.ownerWindow.addEventListener('touchcancel', this.onTouchCancel, true);
    this.ownerWindow.addEventListener('touchend', this.onTouchEnd, true);
  }

  onSelection(listener: (selection: PdfTextSelection | null) => void): () => void {
    if (this.destroyed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  validate(token: string): 'current' | 'stale' {
    const active = this.active;
    if (token !== active?.token) return 'stale';
    const identity = this.selectionIdentity();
    if (identity === null || !sameSelection(identity, active)) return 'stale';
    return 'current';
  }

  current(token: string): PdfTextSelection | null {
    const active = this.active;
    if (active?.token !== token) return null;
    const captured = this.captureSelection();
    if (captured === null || !sameSelection(captured, active)) return null;
    return publishedSelection({ ...active, pages: captured.pages });
  }

  restore(token: string): 'current' | 'stale' {
    const active = this.active;
    if (token !== active?.token || this.currentRange(active) === null) return 'stale';
    const selection = this.ownerDocument.getSelection();
    if (selection === null) return 'stale';
    this.preserveCommentCaret();
    try {
      selection.setBaseAndExtent(
        active.anchorNode,
        active.anchorOffset,
        active.focusNode,
        active.focusOffset,
      );
    } catch {
      return 'stale';
    }
    return this.validate(token);
  }

  private preserveCommentCaret(): void {
    const field = this.ownerDocument.activeElement;
    if (field?.matches('textarea.abyss-annotation-editor-comment') !== true) return;
    const comment = field as HTMLTextAreaElement;
    const { selectionStart, selectionEnd, selectionDirection } = comment;
    // WebView loses the textarea caret even when the field stays focused.
    // PDF.js consumes the document range synchronously before this microtask.
    this.ownerWindow.queueMicrotask(() => {
      if (!this.destroyed && field === this.ownerDocument.activeElement)
        comment.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    });
  }

  release(token: string): boolean {
    if (token !== this.active?.token) return false;
    this.dismissPublishedSelection();
    return true;
  }

  retain(token: string): boolean {
    if (this.destroyed || token !== this.active?.token) return false;
    this.retainedToken = token;
    return true;
  }

  resolveAnchor(token: string): DOMRect | null {
    const active = this.active;
    if (token !== active?.token) return null;
    const range = this.currentRange(active);
    if (range === null) return null;
    if (active.layers.length > 1) return focusRect(active, range);
    const rects = Array.from(range.getClientRects());
    rects.reverse();
    const rect =
      rects.find(({ width, height }) => width > 0 && height > 0) ?? range.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0 ? null : DOMRect.fromRect(rect);
  }

  handlePageChange(pageIndex: number): void {
    // Scrolling can change PDF.js's current page before the next pointer or
    // native handle update. Explicit navigation already invalidates in goTo.
    if (this.pointerGesture?.cancelled === false || this.touchGesture) return;
    const selection = this.pendingPublication?.selection ?? this.active;
    if (selection !== null && this.hasCurrentLayers(selection)) {
      const margin = selection.adjustable ? 1 : 0;
      if (
        selection.pages.some(
          (page) => page.pageIndex !== undefined && Math.abs(page.pageIndex - pageIndex) <= margin,
        )
      )
        return;
    }
    this.invalidate();
  }

  handleTextLayerRendered(pageIndex: number): void {
    if (this.destroyed) return;
    const pending = this.pendingPublication;
    if (pending !== null) {
      if (pending.pageIndex !== pageIndex && !includesPage(pending.selection, pageIndex)) return;
      this.publishPendingSelection();
      return;
    }
    const active = this.active;
    if (!includesPage(active, pageIndex)) return;
    if (this.hasCurrentLayers(active)) return;
    this.dismissPublishedSelection();
  }

  invalidate(): void {
    if (this.destroyed) return;
    this.revision += 1;
    this.active = null;
    this.retainedToken = null;
    this.clearSelectionPreview();
    this.pendingPublication = null;
    this.textDrag.finish();
    this.pointerGesture = null;
    this.touchGesture = false;
    this.suppressPointerSelection = true;
    this.cancelFrame();
    this.emit(null);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.active = null;
    this.retainedToken = null;
    this.clearSelectionPreview();
    this.pendingPublication = null;
    this.cancelFrame();
    this.ownerDocument.removeEventListener('selectionchange', this.onSelectionChange);
    this.root.removeEventListener('pointerdown', this.onPointerDown, true);
    this.root.removeEventListener('touchstart', this.onTouchStart);
    this.root.removeEventListener('contextmenu', this.onTouchSelection, true);
    this.root.removeEventListener('keydown', this.onKeyDown);
    this.ownerWindow.removeEventListener('pointercancel', this.onPointerCancel, true);
    this.ownerWindow.removeEventListener('pointermove', this.onPointerMove, true);
    this.ownerWindow.removeEventListener('pointerup', this.onPointerUp, true);
    this.ownerWindow.removeEventListener('touchcancel', this.onTouchCancel, true);
    this.ownerWindow.removeEventListener('touchend', this.onTouchEnd, true);
    this.listeners.clear();
  }

  private readonly onSelectionChange = (): void => {
    if (this.selectionChangeIsSuppressed()) return;
    if (this.pendingPublication !== null && this.input !== 'keyboard' && !this.adjustable) return;
    const publication = this.capturePendingPublication();
    this.syncSelectionPreview(publication.selection !== null);
    if (this.shouldKeepPublishedSelection(publication)) return;
    this.schedulePublication(publication);
  };

  private selectionChangeIsSuppressed(): boolean {
    return (
      this.destroyed ||
      this.pointerGesture !== null ||
      this.touchGesture ||
      this.suppressPointerSelection
    );
  }

  private shouldKeepPublishedSelection(publication: PendingSelectionPublication): boolean {
    if (publication.selection !== null || this.active === null) return false;
    return this.input !== 'keyboard' || this.retainedToken === this.active.token;
  }

  private schedulePublication(publication: PendingSelectionPublication): void {
    if (this.destroyed) return;
    this.pendingPublication = publication;
    if (this.frame !== null) return;
    this.frame = this.ownerWindow.requestAnimationFrame(() => {
      this.frame = null;
      this.publishPendingSelection();
    });
  }

  private publishPendingSelection(): void {
    const publication = this.pendingPublication;
    if (publication === null) return;
    this.pendingPublication = null;
    this.cancelFrame();
    if (publication.selection !== null && !this.hasCurrentLayers(publication.selection)) {
      this.suppressPointerSelection = true;
      this.publishCapturedSelection(null);
      return;
    }
    this.publishCapturedSelection(publication.selection);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!isPrimaryPointer(event) || isAnnotationEditorEvent(event)) return;
    this.adjustable = false;
    this.textDrag.start(event);
    this.input = event.pointerType === 'touch' || event.pointerType === 'pen' ? 'touch' : 'pointer';
    this.suppressPointerSelection = false;
    this.pointerGesture = {
      cancelled: false,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
    };
    this.dismissPublishedSelection();
  };

  private readonly onTouchStart = (event: TouchEvent): void => {
    if (isAnnotationEditorEvent(event)) return;
    this.adjustable = false;
    this.input = 'touch';
    this.suppressPointerSelection = false;
    this.touchGesture = true;
    this.dismissPublishedSelection();
  };

  // Android transfers a long press to native handles with contextmenu followed
  // by pointercancel/touchcancel. A scroll cancellation has no such selection.
  private readonly onTouchSelection = (): void => {
    if (
      this.input !== 'touch' ||
      (!this.touchGesture && this.pointerGesture?.pointerType !== 'pen')
    )
      return;
    const publication = this.capturePendingPublication();
    if (publication.selection === null) return;
    this.adjustable = true;
    this.touchGesture = false;
    this.pointerGesture = null;
    this.schedulePublication({
      ...publication,
      selection: { ...publication.selection, adjustable: true },
    });
  };

  private readonly onKeyDown = (): void => {
    if (this.pointerGesture !== null || this.touchGesture) return;
    this.adjustable = false;
    this.input = 'keyboard';
    this.suppressPointerSelection = false;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const gesture = this.pointerGesture;
    if (gesture === null || !samePointer(event, gesture.pointerId) || gesture.cancelled) return;
    if (eventTargetInside(event, this.root)) {
      this.textDrag.move(event);
      return;
    }
    gesture.cancelled = true;
    if (gesture.pointerType === 'touch') this.touchGesture = false;
    this.dismissPublishedSelection();
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    const gesture = this.pointerGesture;
    if (gesture === null || !samePointer(event, gesture.pointerId)) return;
    gesture.cancelled = true;
    if (gesture.pointerType === 'touch') this.touchGesture = false;
    this.textDrag.finish();
    this.pointerGesture = null;
    this.suppressPointerSelection = true;
    this.dismissPublishedSelection();
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const gesture = this.pointerGesture;
    if (gesture === null || !samePointer(event, gesture.pointerId)) return;
    const cancelled = gesture.cancelled || !eventTargetInside(event, this.root);
    if (!cancelled) this.textDrag.move(event);
    if (gesture.pointerType === 'touch') this.touchGesture = false;
    this.textDrag.finish();
    this.pointerGesture = null;
    if (cancelled) {
      this.suppressPointerSelection = true;
      this.dismissPublishedSelection();
      return;
    }
    this.suppressPointerSelection = false;
    this.schedulePublication(this.capturePendingPublication(event));
  };

  private readonly onTouchCancel = (): void => {
    if (!this.touchGesture) return;
    this.touchGesture = false;
    this.suppressPointerSelection = true;
    this.dismissPublishedSelection();
  };

  private readonly onTouchEnd = (event: TouchEvent): void => {
    if (!this.touchGesture) return;
    this.touchGesture = false;
    if (!eventTargetInside(event, this.root)) {
      this.suppressPointerSelection = true;
      this.dismissPublishedSelection();
      return;
    }
    this.suppressPointerSelection = false;
    this.schedulePublication(this.capturePendingPublication(event));
  };

  private publishCapturedSelection(selection: CapturedSelection | null): void {
    if (selection === null) {
      this.revision += 1;
      this.active = null;
      this.retainedToken = null;
      this.clearSelectionPreview();
      this.emit(null);
      return;
    }
    if (this.active !== null && sameSelection(selection, this.active)) return;
    this.revision += 1;
    const token = `${this.session}.${this.revision}.${++nextSelectionIdentity}`;
    this.active = { ...selection, token };
    this.retainedToken = null;
    this.renderSelectionPreview(selection);
    this.emit(publishedSelection(this.active));
  }

  private capturePendingPublication(event?: Event): PendingSelectionPublication {
    const selection = this.captureSelection();
    return {
      selection,
      pageIndex:
        selection?.pageIndex ?? eventPageIndex(event, this.root) ?? this.active?.pageIndex ?? null,
    };
  }

  private captureSelection(): CapturedSelection | null {
    const identity = this.selectionIdentity();
    if (identity === null) return null;
    const range = this.ownerDocument.getSelection()?.getRangeAt(0);
    if (range === undefined) return null;
    const pages = capturePages(identity, range);
    if (pages === null) return null;
    return { ...identity, pages, input: this.input, adjustable: this.adjustable };
  }

  private selectionIdentity(): SelectionIdentity | null {
    const selection = this.ownerDocument.getSelection();
    if (!hasRange(selection)) return null;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    const text = selection.toString();
    if (text.trim().length === 0) return null;
    const anchorLayer = closestTextLayer(anchorNode, this.root);
    const focusLayer = closestTextLayer(focusNode, this.root);
    if (anchorLayer === null || focusLayer === null) return null;
    const range = selection.getRangeAt(0);
    const backward = range.startContainer === focusNode && range.startOffset === focusOffset;
    const pageIndex = selectionPageIndex(backward ? focusLayer : anchorLayer);
    if (pageIndex === null) return null;
    const layers =
      anchorLayer === focusLayer
        ? [anchorLayer]
        : Array.from(this.root.querySelectorAll<HTMLElement>('.textLayer')).filter((layer) =>
            range.intersectsNode(layer),
          );
    const identity = {
      anchorNode,
      anchorOffset,
      focusNode,
      focusOffset,
      backward,
      layers,
      rangeText: range.toString(),
      text,
      pageIndex,
    };
    return this.hasCurrentLayers(identity) ? identity : null;
  }

  private hasCurrentLayers(selection: SelectionIdentity): boolean {
    const { layers, backward, anchorNode, focusNode, pageIndex } = selection;
    return (
      layers[backward ? layers.length - 1 : 0]?.contains(anchorNode) === true &&
      layers[backward ? 0 : layers.length - 1]?.contains(focusNode) === true &&
      layers.every((layer, index) => {
        const page = layer.closest('[data-page-number]');
        return (
          layer.isConnected &&
          this.root.contains(page) &&
          page?.querySelector('.textLayer') === layer &&
          selectionPageIndex(layer) === pageIndex + index
        );
      })
    );
  }

  private currentRange(selection: SelectionIdentity): Range | null {
    if (!this.hasCurrentLayers(selection)) return null;
    const range = this.ownerDocument.createRange();
    const { backward, anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    try {
      range.setStart(backward ? focusNode : anchorNode, backward ? focusOffset : anchorOffset);
      range.setEnd(backward ? anchorNode : focusNode, backward ? anchorOffset : focusOffset);
    } catch {
      return null;
    }
    return range.toString() === selection.rangeText ? range : null;
  }

  private emit(selection: PdfTextSelection | null): void {
    for (const listener of this.listeners) listener(selection);
  }

  private dismissPublishedSelection(): void {
    this.cancelFrame();
    this.pendingPublication = null;
    this.retainedToken = null;
    if (this.active === null) return;
    this.revision += 1;
    this.active = null;
    this.clearSelectionPreview();
    this.emit(null);
  }

  private renderSelectionPreview(selection: CapturedSelection): void {
    this.clearSelectionPreview();
    selection.layers.forEach((textLayer, index) => {
      const page = selection.pages[index];
      if (page !== undefined) this.renderPagePreview(textLayer, page);
    });
    this.syncSelectionPreview(this.ownerDocument.getSelection()?.isCollapsed === false);
  }

  private renderPagePreview(textLayer: HTMLElement, selection: PageSelection): void {
    const layerBounds = textLayer.getBoundingClientRect();
    const scaleX =
      layerBounds.width > 0 && textLayer.clientWidth > 0
        ? textLayer.clientWidth / layerBounds.width
        : 1;
    const scaleY =
      layerBounds.height > 0 && textLayer.clientHeight > 0
        ? textLayer.clientHeight / layerBounds.height
        : 1;
    const preview = textLayer.createDiv({ cls: 'abyss-pdf-selection-preview' });
    preview.dataset['abyssSelectionPreview'] = '';
    preview.setAttribute('aria-hidden', 'true');
    for (const rect of selection.clientRects) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      const box = preview.createSpan();
      box.dataset['abyssSelectionPreviewRect'] = '';
      box.style.left = `${String((rect.left - layerBounds.left) * scaleX)}px`;
      box.style.top = `${String((rect.top - layerBounds.top) * scaleY)}px`;
      box.style.width = `${String(rect.width * scaleX)}px`;
      box.style.height = `${String(rect.height * scaleY)}px`;
    }
    if (preview.childElementCount === 0) {
      preview.remove();
      return;
    }
    this.selectionPreviews.push(preview);
  }

  private syncSelectionPreview(native: boolean): void {
    // Only paint the fallback when the native text selection disappears.
    for (const preview of this.selectionPreviews) preview.hidden = native;
  }

  private clearSelectionPreview(): void {
    for (const preview of this.selectionPreviews) preview.remove();
    this.selectionPreviews.length = 0;
  }

  private cancelFrame(): void {
    if (this.frame === null) return;
    this.ownerWindow.cancelAnimationFrame(this.frame);
    this.frame = null;
  }
}

function isPrimaryPointer(event: PointerEvent): boolean {
  return event.button === 0 && event.isPrimary !== false;
}

function isAnnotationEditorEvent(event: Event): boolean {
  return event
    .composedPath()
    .some(
      (target) => hasClosest(target) && target.closest('[data-annotation-editor-popover]') !== null,
    );
}

function hasClosest(
  target: EventTarget | null,
): target is EventTarget & { closest(selector: string): Element | null } {
  return target !== null && 'closest' in target && typeof target.closest === 'function';
}

function samePointer(event: PointerEvent, pointerId: number): boolean {
  return event.pointerId === pointerId || event.pointerId === 0 || pointerId === 0;
}

function eventTargetInside(event: Event, root: HTMLElement): boolean {
  const point = eventClientPoint(event);
  if (point !== null && pointOutside(point, root.getBoundingClientRect())) return false;
  const target = event.target;
  return target !== null && 'nodeType' in target && root.contains(target as Node);
}

function eventPageIndex(event: Event | undefined, root: HTMLElement): number | null {
  const target = event?.target;
  if (target === null || target === undefined || !('nodeType' in target)) return null;
  const node = target as Node;
  if (!root.contains(node)) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return element === null ? null : selectionPageIndex(element);
}

function eventClientPoint(event: Event): { readonly x: number; readonly y: number } | null {
  if (
    'clientX' in event &&
    'clientY' in event &&
    typeof event.clientX === 'number' &&
    typeof event.clientY === 'number'
  )
    return { x: event.clientX, y: event.clientY };
  if (!('changedTouches' in event)) return null;
  const touch = (event.changedTouches as readonly Touch[] | undefined)?.[0];
  return touch === undefined ? null : { x: touch.clientX, y: touch.clientY };
}

function pointOutside(point: { readonly x: number; readonly y: number }, bounds: DOMRect): boolean {
  if (bounds.width <= 0 && bounds.height <= 0) return false;
  return (
    point.x < bounds.left ||
    point.x > bounds.right ||
    point.y < bounds.top ||
    point.y > bounds.bottom
  );
}

function closestTextLayer(node: Node, root: HTMLElement): HTMLElement | null {
  if (!root.contains(node)) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const textLayer = element?.closest<HTMLElement>('.textLayer') ?? null;
  return textLayer !== null && root.contains(textLayer) ? textLayer : null;
}

function hasRange(
  selection: Selection | null,
): selection is Selection & { anchorNode: Node; focusNode: Node } {
  return (
    selection?.rangeCount === 1 &&
    !selection.isCollapsed &&
    selection.anchorNode !== null &&
    selection.focusNode !== null
  );
}

function selectionPageIndex(textLayer: Element): number | null {
  const pageNumber = Number(
    textLayer.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber'],
  );
  return Number.isInteger(pageNumber) && pageNumber >= 1 ? pageNumber - 1 : null;
}

function includesPage(
  selection: CapturedSelection | null,
  pageIndex: number,
): selection is CapturedSelection {
  return selection?.pages.some((page) => page.pageIndex === pageIndex) === true;
}

function focusRect({ layers, backward }: SelectionIdentity, range: Range): DOMRect | null {
  const layer = layers[backward ? 0 : layers.length - 1];
  if (layer === undefined) return null;
  const { clientRects } = selectedTextRuns(layer, range);
  const rect = clientRects[backward ? 0 : clientRects.length - 1];
  return rect === undefined ? null : new DOMRect(rect.left, rect.top, rect.width, rect.height);
}

function publishedSelection(active: ActiveSelection): PdfTextSelection {
  const { token, input, adjustable, pages, pageIndex, backward } = active;
  const segments = pages.map((page) => ({
    ...page,
    token,
    input,
    ...(adjustable ? { adjustable } : {}),
  }));
  const focus = segments[backward ? 0 : segments.length - 1];
  if (focus === undefined) throw new DOMException('Missing selection page.');
  if (segments.length === 1) return focus;
  const clientRects = backward ? [...focus.clientRects].reverse() : focus.clientRects;
  return {
    ...focus,
    segments,
    pageIndex,
    clientRects,
    clientRect: clientRects[clientRects.length - 1] ?? focus.clientRect,
    text: segments.map((page) => page.text).join('\n'),
  };
}

function capturePages(identity: SelectionIdentity, range: Range): PageSelection[] | null {
  const { pageIndex, text, layers } = identity;
  if (layers.length === 1)
    return [
      { pageIndex, text, clientRect: selectionRect(range), clientRects: selectionRects(range) },
    ];
  const pages: PageSelection[] = [];
  for (const layer of layers) {
    const runs = selectedTextRuns(layer, range);
    const clientRect = runs.clientRects[0];
    if (clientRect === undefined || runs.text.length === 0) return null;
    pages.push({ ...runs, clientRect, pageIndex: pageIndex + pages.length });
  }
  return pages;
}

// A cross-page DOM range also covers the canvases, annotation layers and PDF.js
// end markers. Measure only selected text nodes so none becomes a highlight quad.
function selectedTextRuns(
  layer: HTMLElement,
  range: Range,
): Pick<PageSelection, 'text' | 'clientRects'> {
  const doc = layer.ownerDocument;
  const walker = doc.createTreeWalker(
    layer,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    (node) => {
      if (node.nodeType === Node.TEXT_NODE || node.nodeName === 'BR')
        return NodeFilter.FILTER_ACCEPT;
      return (node as Element).matches('.editToolbar,.endOfContent,[data-abyss-selection-preview]')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP;
    },
  );
  const slice = doc.createRange();
  const clientRects: PdfSelectionRect[] = [];
  let text = '';
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node.nodeName === 'BR') {
      text += '\n';
      continue;
    }
    slice.selectNodeContents(node);
    if (node === range.startContainer) slice.setStart(node, range.startOffset);
    if (node === range.endContainer) slice.setEnd(node, range.endOffset);
    text += slice.toString();
    clientRects.push(...selectionRects(slice).filter((rect) => rect.width > 0 && rect.height > 0));
  }
  return { text: text.trim(), clientRects };
}

function sameSelection(left: SelectionIdentity, right: SelectionIdentity): boolean {
  return (
    left.anchorNode === right.anchorNode &&
    left.anchorOffset === right.anchorOffset &&
    left.focusNode === right.focusNode &&
    left.focusOffset === right.focusOffset &&
    left.layers.length === right.layers.length &&
    left.layers.every((layer, index) => layer === right.layers[index]) &&
    left.text === right.text &&
    left.pageIndex === right.pageIndex
  );
}

function selectionRect(range: Range): PdfSelectionRect {
  if (typeof range.getBoundingClientRect !== 'function')
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const { left, top, right, bottom, width, height } = range.getBoundingClientRect();
  return { left, top, right, bottom, width, height };
}

function selectionRects(range: Range): readonly PdfSelectionRect[] {
  if (typeof range.getClientRects !== 'function') return [];
  return Array.from(range.getClientRects(), ({ left, top, right, bottom, width, height }) => ({
    left,
    top,
    right,
    bottom,
    width,
    height,
  }));
}
