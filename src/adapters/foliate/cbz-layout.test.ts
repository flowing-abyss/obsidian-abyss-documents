import { expect, it } from 'vitest';
import { DEFAULT_READER_LAYOUT as single } from '../../document-core/reading.js';
import { ComicAnchors, comicLayout, offsetFor, pinchPoint, visiblePoint } from './cbz-layout.js';

const pages = [
  { width: 400, height: 800 },
  { width: 800, height: 400 },
  { width: 400, height: 800 },
] as const;
const size = { width: 600, height: 400 };
const facing = { ...single, pages: 'facing' } as const;
const view = { ...size, left: 0, top: 0 };

it('fits each oriented row, respecting page and height fits, and estimates unknown proportions', () => {
  expect(
    comicLayout(
      [...pages, {}],
      single,
      { scale: 'page-width', target: 0, rtl: false },
      size,
    ).boxes.map((p) => p.height),
  ).toEqual([1200, 300, 1200, 1200]);
  expect(
    comicLayout(pages, single, { scale: 'page-fit', target: 0, rtl: false }, size).boxes.map(
      (p) => p.width,
    ),
  ).toEqual([200, 600, 200]);
  expect(
    comicLayout(pages, single, { scale: 'page-height', target: 0, rtl: false }, size).boxes.map(
      (p) => p.width,
    ),
  ).toEqual([200, 800, 200]);
  const paged = comicLayout(
    pages,
    { ...facing, scrolling: 'page-by-page' },
    { scale: 'page-fit', target: 2, rtl: true },
    size,
  );
  expect(paged.boxes).toMatchObject([{ pageIndex: 2, left: 200, top: 0 }]);
});
it('mirrors spreads without changing reading order, breaking visible-area ties with the target', () => {
  for (const rtl of [true, false]) {
    const spread = comicLayout(
      [pages[0], pages[0]],
      facing,
      { scale: 'page-fit', target: 1, rtl },
      size,
    );
    expect(spread.boxes.map((box) => box.left)).toEqual(rtl ? [304, 96] : [96, 304]);
    expect(visiblePoint(spread, view, 1)?.pageIndex).toBe(1);
    expect(visiblePoint(spread, view, 2)?.pageIndex).toBe(0);
  }
});
it('restores a cropped image on both axes after mixed-size pages arrive, and ignores empty gaps', () => {
  const first = comicLayout([{}, ...pages], single, { scale: 2, target: 1, rtl: false }, size);
  const point = visiblePoint(first, { ...view, left: 900, top: 1810 }, 0);
  if (point === null) throw new Error('Missing visible point');
  expect(point).toMatchObject({
    pageIndex: 1,
    x: 0.8125,
    y: 402 / 1600,
    viewX: 0.25,
    viewY: 0.5,
    scale: 2,
  });
  const late = comicLayout([pages[1], ...pages], single, { scale: 2, target: 1, rtl: false }, size);
  expect(offsetFor(late, point, size)).toEqual({ left: 900, top: 1010 });
  expect(visiblePoint(first, { ...view, top: 1601, height: 4 }, 0)).toBeNull();
  const anchors = new ComicAnchors();
  const location = anchors.location(point, pages[0]);
  expect(location).toMatchObject({
    pageIndex: 1,
    x: 325,

    coordinateSpace: 'page-points-top-left',
  });
  expect(location.y).toBeCloseTo(201);
  expect(anchors.resolve(location)).toEqual(point);
  expect(anchors.resolve({ ...location })).toBeNull();
  expect(Object.isFrozen(anchors.resolve(location))).toBe(true);
});

it('anchors off-center touches to the nearest edge, retaining their gap offset in both directions', () => {
  for (const rtl of [false, true]) {
    const spread = comicLayout(
      [pages[0], pages[0]],
      facing,
      { scale: 'page-fit', target: 0, rtl },
      size,
    );
    const start = pinchPoint(spread, view, { x: 302, y: 100 });
    expect(start.point).toMatchObject({ pageIndex: rtl ? 0 : 1, x: 0, y: 0.25 });
    expect(start.dx).toBe(2);
    expect(start.dy).toBe(0);
  }
});
