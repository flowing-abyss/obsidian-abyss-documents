import { Component, Platform } from 'obsidian';
import type {
  DocumentLocation,
  DocumentViewport,
  PageLocation,
  ViewportEvent,
} from '../../document-core/document.js';
import {
  DEFAULT_READER_LAYOUT,
  type ReaderLayout,
  type ReaderScale,
} from '../../document-core/reading.js';
import { type CbzArchive, ComicError } from './cbz-archive.js';
import { decodeComicImage } from './cbz-image.js';
import {
  type ComicAnchors,
  type ComicLayout,
  type ComicView,
  type PageBox,
  comicLayout,
  offsetFor,
  pinchPoint,
  visiblePoint,
} from './cbz-layout.js';
import type { ComicPosition } from './cbz-position.js';

function paint(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement | HTMLCanvasElement,
  { width, height }: { width: number; height: number },
  target?: RasterTarget,
): void {
  const limit = target === undefined ? 448 : 8192;
  const ratio = Math.min(
    target?.ratio ?? 1,
    limit / Math.max(width, height),
    Math.sqrt((target?.pixels ?? 448 ** 2) / (width * height)),
  );
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext('2d');
  if (context === null) throw new ComicError('Canvas unavailable.');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

export class ComicRaster {
  private readonly painted = new Map<number, HTMLCanvasElement>();
  private readonly foreground: Array<() => void> = [];
  private readonly previews: Array<() => void> = [];
  private readonly closed = new AbortController();
  private active = 0;
  constructor(private readonly archive: CbzArchive) {}
  stop(): void {
    this.closed.abort();
    this.painted.clear();
  }
  private wait(abort: AbortSignal, queue: Array<() => void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cancel = (): void => {
        queue.splice(queue.indexOf(start), 1);
        reject(
          abort.reason instanceof Error
            ? abort.reason
            : new DOMException('Drawing aborted', 'AbortError'),
        );
      };
      const start = (): void => {
        abort.removeEventListener('abort', cancel);
        resolve();
      };
      abort.addEventListener('abort', cancel, { once: true });
      queue.push(start);
    });
  }
  private preview(index: number, canvas: HTMLCanvasElement): boolean {
    const page = this.painted.get(index);
    if (page === undefined || page === canvas) return false;
    paint(canvas, page, page);
    return true;
  }
  private remember(index: number, canvas: HTMLCanvasElement, abort: AbortSignal): void {
    if (this.painted.get(index) === canvas) return;
    this.painted.set(index, canvas);
    abort.addEventListener(
      'abort',
      () => {
        if (this.painted.get(index) === canvas) this.painted.delete(index);
      },
      { once: true },
    );
  }
  async draw(
    index: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
    target?: RasterTarget,
  ): Promise<void> {
    const abort = AbortSignal.any([signal, this.closed.signal]);
    abort.throwIfAborted();
    if (target === undefined && this.preview(index, canvas)) return;
    if (this.active >= (Platform.isMobile ? 1 : 2))
      await this.wait(abort, target === undefined ? this.previews : this.foreground);
    else this.active++;
    try {
      abort.throwIfAborted();
      if (target === undefined && this.preview(index, canvas)) return;
      const blob = await this.archive.blob(index);
      const { width, height } = this.archive.pages[index] as { width: number; height: number };
      await decodeComicImage(blob, canvas.win, abort, (image) => {
        paint(canvas, image, { width, height }, target);
        if (target !== undefined) this.remember(index, canvas, abort);
      });
    } finally {
      this.release();
    }
  }
  private release(): void {
    const next = this.foreground.shift() ?? this.previews.shift();
    if (next !== undefined) next();
    else this.active--;
  }
}

interface RasterTarget {
  ratio: number;
  pixels: number;
}
interface Tile extends RasterTarget {
  painted: number | null;
  busy: boolean;
  node: HTMLElement;
  canvas: HTMLCanvasElement;
  abort: AbortController;
}
function place(node: HTMLElement, box: PageBox): void {
  node.setCssStyles({
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  });
}
function distance(box: PageBox, view: ComicView): number {
  return Math.max(
    0,
    box.top - view.top - view.height,
    view.top - box.top - box.height,
    box.left - view.left - view.width,
    view.left - box.left - box.width,
  );
}
function windowBoxes(layout: ComicLayout, view: ComicView, target: number): PageBox[] {
  const nearby = layout.boxes.filter(
    (box) => distance(box, view) <= view.height || Math.abs(box.pageIndex - target) <= 1,
  );
  const order = (box: PageBox): number => (box.pageIndex === target ? -1 : distance(box, view));
  nearby.sort((a, b) => order(a) - order(b));
  const visible = nearby.filter((box) => distance(box, view) === 0).length;
  return nearby.slice(0, Math.max(visible, Platform.isMobile ? 6 : 8));
}

function manualScale(scale: number): number {
  return Math.round(Math.min(25, Math.max(0.1, scale)) * 1000) / 1000;
}

function relativeScale(ratio: number, factor: number): number | null {
  const next = manualScale(ratio * factor);
  // A fitted spread can be outside the manual range. Never reverse the gesture.
  if (next !== ratio && (next - ratio) * (factor - 1) <= 0) return null;
  return next;
}

const defaultPoint: ComicPosition = {
  pageIndex: 0,
  x: 0.5,
  y: 0,
  viewX: 0.5,
  viewY: 0,
  scale: 'page-width',
};

export class ComicViewport implements DocumentViewport {
  readonly resumeIncludesScale = true;
  private readonly life = new Component();
  private readonly listeners = new Set<(e: ViewportEvent) => void>();
  private readonly tiles = new Map<number, Tile>();
  private layout: ReaderLayout | null = null;
  private geometry: ComicLayout | null = null;
  private point = defaultPoint;
  private current: PageLocation | null = null;
  private anchor: PageLocation | null = null;
  private root: HTMLElement | null = null;
  private stage: HTMLElement | null = null;
  private last: ComicView | null = null;
  private page = 0;
  private frame: number | null = null;
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private pinch: ({ start: number } & ReturnType<typeof pinchPoint>) | null = null;
  constructor(
    private readonly archive: CbzArchive,
    private readonly anchors: ComicAnchors,
    private readonly raster = new ComicRaster(archive),
  ) {}
  get pageCount(): number {
    return this.archive.pages.length;
  }
  get readingAnchor(): PageLocation | null {
    this.capture();
    return this.anchor;
  }
  get resumeLocation(): PageLocation | null {
    this.capture();
    return this.current;
  }
  onEvent(listener: (event: ViewportEvent) => void): () => void {
    this.listeners.add(listener);
    // The reader activates the viewport just after subscribing.
    const pageIndex = this.page;
    queueMicrotask(() => {
      if (this.listeners.has(listener) && this.page === pageIndex)
        listener({ type: 'page-change', pageIndex });
    });
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit(event: ViewportEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  async mount(host: HTMLElement): Promise<void> {
    const root = host.createDiv({
      cls: 'abyss-comic',
      attr: { 'data-document-viewport': '', 'aria-label': 'Comic pages' },
    });
    root.tabIndex = 0;
    this.root = root;
    this.stage = root.createDiv({ cls: 'abyss-comic-stage' });
    this.life.load();
    this.life.registerDomEvent(root, 'scroll', () => {
      this.capture();
      this.schedule();
    });
    // A close gesture can detach the leaf before Blink delivers the pending scroll.
    const capture = (): void => {
      this.capture();
    };
    for (const event of ['pointerdown', 'pointerup', 'keydown', 'keyup', 'blur'] as const)
      this.life.registerDomEvent(root.win, event, capture, true);
    const resize = (): void => {
      this.refit();
    };
    this.life.registerDomEvent(root.win, 'resize', resize);
    const Observer = (root.win as Window & typeof globalThis).ResizeObserver;
    if (typeof Observer === 'function') {
      const observer = new Observer(() => {
        this.schedule();
      });
      observer.observe(root);
      this.life.register(() => {
        observer.disconnect();
      });
    }
    this.gestures(root);
    this.refit();
  }
  focus(): void {
    this.root?.focus({ preventScroll: true });
  }
  private view(): ComicView | null {
    const root = this.root;
    if (root === null || root.clientWidth === 0 || root.clientHeight === 0) return null;
    return {
      width: root.clientWidth,
      height: root.clientHeight,
      left: root.scrollLeft,
      top: root.scrollTop,
    };
  }
  private capture(): void {
    const view = this.view();
    if (view === null || this.last === null || this.geometry === null) return;
    if (this.last.width !== view.width || this.last.height !== view.height) return;
    if (this.last.left === view.left && this.last.top === view.top) return;
    this.last = view;
    const point = visiblePoint(this.geometry, view, this.page);
    if (point !== null) this.publish(point, true);
  }
  private publish(point: ComicPosition, changed: boolean, page = point.pageIndex): void {
    const old = this.page;
    this.page = page;
    this.point = point;
    this.current = this.anchors.location(point, this.archive.pages[point.pageIndex]);
    if (changed) this.anchor = this.current;
    if (this.page !== old) this.emit({ type: 'page-change', pageIndex: this.page });
    if (changed) this.emit({ type: 'reading-position', location: this.current });
  }
  private refit(pin?: ComicPosition, changed = false, destination?: number): void {
    const view = this.view();
    const root = this.root;
    if (pin === undefined) this.capture();
    const point = pin ?? this.point;
    if (root === null || view === null) {
      this.publish(point, changed);
      return;
    }
    const { geometry, size } = this.measure(point, view);
    this.geometry = geometry;
    const offset = offsetFor(geometry, point, size);
    root.scrollLeft = offset.left;
    root.scrollTop = offset.top;
    const after = this.view() ?? view;
    const moved = changed && this.moved(point, after);
    this.last = after;
    // A short destination can be fully visible while a neighbor owns the reading anchor.
    this.publish(this.settledPoint(point, geometry, after), moved, destination);
    this.render();
  }
  private settledPoint(
    point: ComicPosition,
    geometry: ComicLayout,
    view: ComicView,
  ): ComicPosition {
    // Preserve the destination until both layout and image dimensions are known.
    if (this.layout === null || this.archive.pages[point.pageIndex]?.width === undefined)
      return point;
    return visiblePoint(geometry, view, point.pageIndex) ?? point;
  }
  private moved(point: ComicPosition, after: ComicView): boolean {
    return (
      this.last?.left !== after.left ||
      this.last.top !== after.top ||
      this.point.scale !== point.scale ||
      this.page !== point.pageIndex
    );
  }
  private measure(
    point: ComicPosition,
    initial: ComicView,
  ): { geometry: ComicLayout; size: ComicView } {
    // The first pass may add a horizontal scrollbar, changing the viewport height.
    let size = initial;
    const settings = { target: point.pageIndex, scale: point.scale, rtl: this.archive.rtl };
    for (let i = 0; ; i++) {
      const geometry = comicLayout(
        this.archive.pages,
        this.layout ?? DEFAULT_READER_LAYOUT,
        settings,
        size,
      );
      this.stage?.setCssStyles({ width: `${geometry.width}px`, height: `${geometry.height}px` });
      const actual = this.view();
      if (
        i === 2 ||
        actual === null ||
        (actual.width === size.width && actual.height === size.height)
      )
        return { geometry, size };
      size = actual;
    }
  }

  setLayout(layout: ReaderLayout): void {
    this.layout = layout;
    this.refit();
  }
  restoreReadingAnchor(location: DocumentLocation): void {
    this.navigate(location, true);
  }
  async goTo(location: DocumentLocation, options?: { passive: boolean }): Promise<void> {
    this.navigate(location, options?.passive === true);
  }
  private navigate(location: DocumentLocation, passive: boolean): void {
    if (location.coordinateSpace === 'text') return;
    const point = this.anchors.resolve(location) ?? {
      ...defaultPoint,
      pageIndex: location.pageIndex,
      scale: this.point.scale,
    };
    if (passive) this.anchor = null;
    this.refit(point, !passive, point.pageIndex);
    this.emit({ type: 'scale-change', scale: point.scale });
  }
  setScale(scale: ReaderScale): void {
    this.capture();
    this.zoom(typeof scale === 'number' ? manualScale(scale) : scale, this.point);
  }
  private zoom(scale: ReaderScale, pin: ComicPosition): void {
    this.refit({ ...pin, scale }, true);
    this.emit({ type: 'scale-change', scale });
  }
  private ratio(): number {
    return this.geometry?.boxes.find((box) => box.pageIndex === this.page)?.ratio ?? 1;
  }
  stepScale(direction: -1 | 1): void {
    this.capture();
    const ratio = this.ratio();
    const next = relativeScale(ratio, 1.2 ** direction);
    if (next === null || next === ratio) return;
    this.zoom(next, this.point);
  }
  private schedule(): void {
    if (this.root === null || this.frame !== null) return;
    this.frame = this.root.win.requestAnimationFrame(() => {
      this.frame = null;
      const view = this.view();
      if (view !== null && (this.last?.width !== view.width || this.last.height !== view.height))
        this.refit();
      else this.render();
    });
  }
  private render(): void {
    if (this.geometry === null || this.last === null) return;
    const wanted = windowBoxes(this.geometry, this.last, this.page);
    for (const [index, tile] of this.tiles) {
      if (wanted.some((box) => box.pageIndex === index)) continue;
      this.remove(index, tile);
    }
    const pixels = (Platform.isMobile ? 12_000_000 : 24_000_000) / Math.max(3, wanted.length);
    for (const box of wanted) {
      const tile = this.tiles.get(box.pageIndex) ?? this.createTile(box.pageIndex);
      place(tile.node, box);
      this.update(tile, box, pixels);
    }
  }
  private createTile(index: number): Tile {
    const node = (this.stage as HTMLElement).createDiv({
      cls: 'abyss-comic-page',
      attr: { 'data-page-index': String(index) },
    });
    const canvas = node.createEl('canvas', {
      cls: 'abyss-comic-image',
      attr: { 'aria-label': `Page ${index + 1}` },
    });
    const abort = new AbortController();
    const tile = { node, canvas, abort, ratio: 1, pixels: 0, painted: null, busy: false };
    this.tiles.set(index, tile);
    return tile;
  }
  private update(tile: Tile, box: PageBox, pixels: number): void {
    const { canvas, node, abort } = tile;
    const index = box.pageIndex;
    tile.pixels = pixels;
    tile.ratio = Math.min(
      1,
      box.ratio * canvas.win.devicePixelRatio,
      box.ratio * Math.sqrt(pixels / (box.width * box.height)),
    );
    if (tile.busy || !this.needsPaint(tile)) return;
    tile.busy = true;
    this.raster
      .draw(index, canvas, abort.signal, tile)
      .then(() => {
        if (abort.signal.aborted) return;
        tile.busy = false;
        tile.painted = tile.ratio;
        node.dataset['ready'] = '';
        if (box.estimated) this.refit();
      })
      .catch((cause: unknown) => {
        if (abort.signal.aborted) return;
        node.setText(`Page ${index + 1} could not be displayed.`);
        console.error('[abyss-documents] Cannot display comic page', { index, cause });
        this.emit({ type: 'render-error', pageIndex: index, cause });
      });
  }
  private needsPaint({ ratio, painted, canvas, pixels }: Tile): boolean {
    return (
      painted === null ||
      ratio > painted * 1.1 ||
      (ratio < painted && canvas.width * canvas.height > pixels)
    );
  }
  private remove(index: number, { abort, node, canvas }: Tile): void {
    abort.abort();
    node.remove();
    canvas.width = canvas.height = 0;
    this.tiles.delete(index);
  }
  private gestures(root: HTMLElement): void {
    const forget = (event: PointerEvent): void => {
      this.pointers.delete(event.pointerId);
      this.pinch = null;
    };
    this.life.registerDomEvent(root, 'pointerdown', (event) => {
      if (event.pointerType !== 'touch') return;
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.pointers.size === 2) this.adjustPinch(root);
    });
    this.life.registerDomEvent(root, 'pointermove', (event) => {
      if (!this.pointers.has(event.pointerId)) return;
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.pointers.size === 2) {
        event.preventDefault();
        this.adjustPinch(root);
      }
    });
    this.life.registerDomEvent(root, 'pointerup', forget);
    this.life.registerDomEvent(root, 'pointercancel', forget);
    this.life.registerDomEvent(root, 'lostpointercapture', forget);
  }
  private adjustPinch(root: HTMLElement): void {
    const [a, b] = this.pointers.values();
    const view = this.view();
    if (a === undefined || b === undefined || view === null || this.geometry === null) return;
    const length = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const rect = root.getBoundingClientRect();
    const x = (a.x + b.x) / 2 - rect.left;
    const y = (a.y + b.y) / 2 - rect.top;
    if (this.pinch === null) {
      const at = { x: view.left + x, y: view.top + y };
      this.pinch = { start: length, ...pinchPoint(this.geometry, view, at) };
      return;
    }
    const { start, ratio, point, dx, dy } = this.pinch;
    const next = relativeScale(ratio, length / start);
    if (next === null) return;
    this.zoom(next, {
      ...point,
      viewX: (x + dx) / view.width,
      viewY: (y + dy) / view.height,
    });
  }
  async destroy(): Promise<void> {
    this.life.unload();
    if (this.frame !== null) this.root?.win.cancelAnimationFrame(this.frame);
    for (const [index, tile] of this.tiles) this.remove(index, tile);
    this.listeners.clear();
    this.pointers.clear();
    this.root?.remove();
    this.root = null;
    this.stage = null;
  }
}
