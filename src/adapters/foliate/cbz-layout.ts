import type { DocumentLocation, PageLocation } from '../../document-core/document.js';
import type { ReaderLayout, ReaderScale } from '../../document-core/reading.js';
import type { ComicPosition } from './cbz-position.js';

interface Size {
  width: number;
  height: number;
}
interface Offset {
  left: number;
  top: number;
}
export type ComicView = Size & Offset;
export interface PageBox extends ComicView {
  estimated: boolean;
  pageIndex: number;
  ratio: number;
}
export interface ComicLayout extends Size {
  boxes: PageBox[];
  scale: ReaderScale;
}
const gap = 8;

export class ComicAnchors {
  private readonly points = new WeakMap<DocumentLocation, ComicPosition>();
  location(point: ComicPosition, page?: Partial<Size>): PageLocation {
    const location: PageLocation = Object.freeze({
      pageIndex: point.pageIndex,
      coordinateSpace: 'page-points-top-left',
      x: point.x * (page?.width ?? 1),
      y: point.y * (page?.height ?? 1),
    });
    this.points.set(location, Object.freeze({ ...point }));
    return location;
  }
  resolve(location: DocumentLocation): ComicPosition | null {
    return this.points.get(location) ?? null;
  }
}

function scaleRatio(scale: ReaderScale, row: Size, size: Size, gutter: number): number {
  if (typeof scale === 'number') return scale;
  const width = Math.max(1, size.width - gutter) / row.width;
  const height = size.height / row.height;
  if (scale === 'page-fit') return Math.min(width, height);
  return scale === 'page-width' ? width : height;
}

function dimensions(page: Partial<Size>, fallback: Partial<Size>): Size {
  return {
    width: page.width ?? fallback.width ?? 800,
    height: page.height ?? fallback.height ?? 1200,
  };
}

function appendSpread(
  row: Array<Size & { pageIndex: number; estimated: boolean }>,
  boxes: PageBox[],
  size: Size,
  { scale, top, rtl }: { scale: ReaderScale; top: number; rtl: boolean },
): { rowWidth: number; height: number } {
  const gutter = row.length === 2 ? gap : 0;
  const natural = {
    width: row.reduce((w, page) => w + page.width, 0),
    height: Math.max(...row.map((page) => page.height)),
  };
  const ratio = scaleRatio(scale, natural, size, gutter);
  const rowWidth = natural.width * ratio + gutter;
  const height = natural.height * ratio;
  let left = ((rtl ? 1 : -1) * rowWidth) / 2;
  for (const page of row) {
    const w = page.width * ratio;
    const h = page.height * ratio;
    boxes.push({
      pageIndex: page.pageIndex,
      estimated: page.estimated,
      left: rtl ? left - w : left,
      top: top + (height - h) / 2,
      width: w,
      height: h,
      ratio,
    });
    left += (rtl ? -1 : 1) * (w + gap);
  }
  return { rowWidth, height };
}

export function comicLayout(
  pages: ReadonlyArray<Partial<Size>>,
  layout: ReaderLayout,
  { scale, target, rtl }: { scale: ReaderScale; target: number; rtl: boolean },
  size: Size,
): ComicLayout {
  const boxes: PageBox[] = [];
  const estimate = pages.find((page) => page.width !== undefined) ?? {};
  const count = layout.pages === 'facing' ? 2 : 1;
  const continuous = layout.scrolling === 'continuous';
  const start = continuous ? 0 : Math.floor(target / count) * count;
  const end = continuous ? pages.length : start + count;
  let width = size.width;
  let top = 0;
  for (let index = start; index < end; index += count) {
    const row = pages.slice(index, index + count).map((page, i) => ({
      ...dimensions(page, estimate),
      pageIndex: index + i,
      estimated: page.width === undefined,
    }));
    const { rowWidth, height } = appendSpread(row, boxes, size, { scale, top, rtl });
    top += height + gap;
    width = Math.max(width, rowWidth);
  }
  const height = Math.max(size.height, top - gap);
  for (const box of boxes) {
    box.left += width / 2;
    box.top += (height - top + gap) / 2;
  }
  return { boxes, width, height, scale };
}

function visibleArea(box: PageBox, view: ComicView): ComicView {
  const left = Math.max(view.left, box.left);
  const top = Math.max(view.top, box.top);
  return {
    left,
    top,
    width: Math.max(0, Math.min(box.left + box.width, view.left + view.width) - left),
    height: Math.max(0, Math.min(box.top + box.height, view.top + view.height) - top),
  };
}

function pointAt(
  box: PageBox,
  view: ComicView,
  scale: ReaderScale,
  { x, y }: { x: number; y: number },
): ComicPosition {
  return {
    pageIndex: box.pageIndex,
    scale,
    x: (x - box.left) / box.width,
    y: (y - box.top) / box.height,
    viewX: (x - view.left) / view.width,
    viewY: (y - view.top) / view.height,
  };
}

interface PinchPoint {
  ratio: number;
  point: ComicPosition;
  dx: number;
  dy: number;
}

export function pinchPoint(
  layout: ComicLayout,
  view: ComicView,
  at: { x: number; y: number },
): PinchPoint {
  let nearest: PinchPoint | undefined;
  let distance = Infinity;
  for (const box of layout.boxes) {
    const x = Math.min(box.left + box.width, Math.max(box.left, at.x));
    const y = Math.min(box.top + box.height, Math.max(box.top, at.y));
    const dx = x - at.x;
    const dy = y - at.y;
    const squared = dx * dx + dy * dy;
    if (squared >= distance) continue;
    distance = squared;
    nearest = { ratio: box.ratio, point: pointAt(box, view, layout.scale, { x, y }), dx, dy };
    if (squared === 0) break;
  }
  if (nearest === undefined) throw new RangeError('Missing comic page.');
  return nearest;
}

export function visiblePoint(
  layout: ComicLayout,
  view: ComicView,
  target: number,
): ComicPosition | null {
  let best: ComicPosition | null = null;
  let area = 0;
  for (const box of layout.boxes) {
    if (box.top >= view.top + view.height || box.top + box.height <= view.top) continue;
    const part = visibleArea(box, view);
    const value = part.width * part.height;
    if (value === 0 || value < area || (value === area && box.pageIndex !== target)) continue;
    area = value;
    best = pointAt(box, view, layout.scale, {
      x: part.left + part.width / 2,
      y: part.top + part.height / 2,
    });
  }
  return best;
}

export function offsetFor(layout: ComicLayout, point: ComicPosition, size: Size): Offset {
  const box = layout.boxes.find((item) => item.pageIndex === point.pageIndex);
  if (box === undefined) throw new RangeError('Missing comic page.');
  const x = box.left + box.width * point.x - size.width * point.viewX;
  const y = box.top + box.height * point.y - size.height * point.viewY;
  return {
    left: Math.max(0, Math.min(x, layout.width - size.width)),
    top: Math.max(0, Math.min(y, layout.height - size.height)),
  };
}
