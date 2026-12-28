import { Platform } from 'obsidian';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ViewportEvent } from '../../document-core/document.js';
import { CbzArchive } from './cbz-archive.js';
import { comicImage, comicZip } from './cbz-fixture.test-support.js';
import { ComicAnchors } from './cbz-layout.js';
import { ComicRaster, ComicViewport } from './cbz-viewport.js';

const size = { width: 400, height: 300 };
const create = vi.fn(() => 'blob:test');
const revoke = vi.fn();
const host = document.body.createDiv();
const draw = vi.fn();
beforeEach(() => {
  document.body.append(host);
  Object.assign(size, { width: 400, height: 300 });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => size.width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => size.height);
  Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
  Object.assign(HTMLImageElement.prototype, { decode: vi.fn(async () => undefined) });
  Object.assign(HTMLCanvasElement.prototype, { getContext: () => ({ drawImage: draw }) });
});
afterEach(() => {
  host.remove();
  host.empty();
});

function picture(width: number, height: number) {
  const data = comicImage.slice();
  const view = new DataView(data.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return data;
}
async function fixture() {
  const pages = Array.from({ length: 20 }, (_, i) => ({
    name: `${i}.png`,
    deflate: i === 1,
    data: i === 1 ? picture(400, 200) : picture(400, 800),
  }));
  const archive = await CbzArchive.open(comicZip(pages));
  const anchors = new ComicAnchors();
  const viewport = new ComicViewport(archive, anchors);
  await viewport.mount(host);
  const root = host.querySelector<HTMLElement>('[data-document-viewport]');
  if (root === null) throw new Error('Missing viewport');
  const events: ViewportEvent[] = [];
  viewport.onEvent((e: ViewportEvent) => events.push(e));
  viewport.setLayout({ pages: 'single', scrolling: 'continuous' });
  return { viewport, anchors, archive, root, events };
}
it('mounts a bounded window, reads both offsets before scroll dispatch and keeps identity until motion', async () => {
  const { viewport, root, anchors, events } = await fixture();
  expect(viewport.readingAnchor).toBeNull();
  await viewport.goTo({ pageIndex: 10 });
  viewport.setScale(2.00001);
  root.scrollLeft = 100;
  root.scrollTop += 120;
  const anchor = viewport.readingAnchor;
  if (anchor === null) throw new Error('Expected movement');
  expect(anchors.resolve(anchor)).toMatchObject({
    pageIndex: 10,
    x: 300 / 800,
    y: 420 / 1600,
    scale: 2,
  });
  expect(viewport.readingAnchor).toBe(anchor);
  root.dispatchEvent(new Event('scroll'));
  expect(viewport.readingAnchor).toBe(anchor);
  expect(events).toContainEqual({ type: 'scale-change', scale: 2 });
  expect(events).toContainEqual({ type: 'page-change', pageIndex: 10 });
  viewport.focus();
  expect(root.doc.activeElement).toBe(root);
  await vi.waitFor(() => {
    expect(draw).toHaveBeenCalled();
  });
  expect(root.querySelectorAll('canvas').length).toBeLessThan(9);
  size.width = 0;
  expect(viewport.readingAnchor).toBe(anchor);
  await viewport.destroy();
  expect(create.mock.calls).toHaveLength(revoke.mock.calls.length);
  expect(host.childElementCount).toBe(0);
});
it('restores a saved anchor passively after hidden mount, then retains it across a late refit', async () => {
  size.width = 0;
  const { viewport, root, anchors, archive } = await fixture();
  const point = { pageIndex: 2, x: 0.625, y: 0.5, viewX: 0.5, viewY: 0.5, scale: 2 };
  const location = anchors.location(point, archive.pages[2]);
  viewport.restoreReadingAnchor(location);
  size.width = 400;
  root.win.dispatchEvent(new Event('resize'));
  await vi.waitFor(() => {
    expect(root.scrollTop).toBe(2666);
  });
  expect(archive.pages[1]?.height).toBe(200);
  expect(root.scrollTop).toBe(2666);
  expect(root.scrollLeft).toBe(300);
  expect(viewport.readingAnchor).toBeNull();
  viewport.stepScale(1);
  expect(viewport.readingAnchor).not.toBeNull();
  await viewport.goTo(location, { passive: true });
  expect(root.scrollTop).toBe(2666);
  await viewport.destroy();
});
it('isolates bad pages and cancels work when switching spreads or unmounting', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { viewport, root, archive, events } = await fixture();
  const load = vi.spyOn(archive, 'blob');
  viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
  const failure = new Error('damaged page');
  load.mockRejectedValueOnce(failure);
  await viewport.goTo({ pageIndex: 10 });
  await vi.waitFor(() => {
    expect(root.textContent).toContain('Page 11');
  });
  expect(events).toContainEqual({ type: 'render-error', pageIndex: 10, cause: failure });
  expect(log).toHaveBeenCalled();
  await viewport.goTo({ pageIndex: 14 });
  await viewport.goTo({ pageIndex: 17 });
  await vi.waitFor(() => {
    expect(root.querySelectorAll('canvas')).toHaveLength(2);
  });
  expect(root.textContent).toBe('');
  await viewport.destroy();
});

function touchOn(root: HTMLElement) {
  return (type: string, pointerId: number, x: number, y = 100): void => {
    root.dispatchEvent(
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        pointerId,
        clientX: x,
        clientY: y,
        pointerType: 'touch',
      }),
    );
  };
}
it('pinches around the midpoint and stops zooming on cancel', async () => {
  const { viewport, root, events } = await fixture();
  const touch = touchOn(root);
  touch('pointerdown', 1, 50, 100);
  touch('pointerdown', 2, 150, 100);
  touch('pointermove', 2, 250, 100);
  expect(root.scrollLeft).toBe(50);
  expect(root.scrollTop).toBe(100);
  touch('pointercancel', 1, 50, 100);
  touch('pointermove', 2, 350, 120);
  touch('pointerup', 2, 350, 120);
  expect(events.filter((e) => e.type === 'scale-change')).toEqual([
    { type: 'scale-change', scale: 2 },
  ]);
  await viewport.destroy();
});

it('retains the final programmatic scroll when a tab detaches in the same task', async () => {
  const { viewport, root, anchors } = await fixture();
  root.scrollTop = 210;
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  size.width = 0;
  host.remove();
  const anchor = viewport.readingAnchor;
  if (anchor === null) throw new Error('Pending scroll lost at detach');
  expect(anchors.resolve(anchor)?.y).toBeCloseTo(360 / 800);
  await viewport.destroy();
});

it('uses the post-scrollbar height when restoring zoom, without taking ownership', async () => {
  const { viewport, root, archive, anchors } = await fixture();
  Object.defineProperty(root, 'clientHeight', {
    get: () =>
      root.firstElementChild?.getAttribute('style')?.includes('800px') === true ? 286 : 300,
  });
  const point = { pageIndex: 0, x: 0.625, y: 0.5, viewX: 0.5, viewY: 0.5, scale: 2 };
  viewport.restoreReadingAnchor(anchors.location(point, archive.pages[0]));
  expect(root.scrollTop).toBe(657);
  expect(viewport.readingAnchor).toBeNull();
  await viewport.destroy();
});

it('does not save a new position for same-page navigation with no movement', async () => {
  const { viewport } = await fixture();
  await viewport.goTo({ pageIndex: 0 });
  expect(viewport.readingAnchor).toBeNull();
  await viewport.destroy();
});
it('acknowledges a short destination while saving the largest visible image', async () => {
  size.height = 600;
  const { viewport, root, events } = await fixture();
  await vi.waitFor(() => {
    expect(root.querySelector('[data-page-index="1"][data-ready]')).not.toBeNull();
  });
  await viewport.goTo({ pageIndex: 1 });
  expect(events.filter((e) => e.type === 'page-change').pop()?.pageIndex).toBe(1);
  expect(viewport.readingAnchor).toMatchObject({ pageIndex: 2, x: 200, y: 196 });
  root.scrollTop += 30;
  root.dispatchEvent(new Event('scroll'));
  expect(events.filter((e) => e.type === 'page-change').pop()?.pageIndex).toBe(2);
  await viewport.destroy();
});
it('refits from a resize observer on the next frame and disconnects on unload', async () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  const { viewport, root } = await fixture();
  size.width = 280;
  resize();
  await vi.waitFor(() => {
    expect(root.firstElementChild?.getAttribute('style')).toContain('280px');
  });
  expect(viewport.readingAnchor).toBeNull();
  await viewport.destroy();
  expect(disconnect).toHaveBeenCalledOnce();
});

it('paints all visible miniature spreads at display resolution and upgrades on zoom', async () => {
  size.height = 1200;
  const { viewport, root } = await fixture();
  viewport.setLayout({ pages: 'facing', scrolling: 'continuous' });
  viewport.setScale(0.1);
  await vi.waitFor(() => {
    expect(root.querySelectorAll('[data-ready]')).toHaveLength(20);
  });
  const canvas = root.querySelector('canvas');
  expect(canvas?.width).toBe(40);
  viewport.setScale(1);
  await vi.waitFor(() => {
    expect(root.querySelector('canvas')?.width).toBe(400);
  });
  expect(root.querySelectorAll('canvas').length).toBeLessThan(9);
  await viewport.destroy();
});

it('bounds large pages across all retained canvases on a narrow tablet pane', async () => {
  size.width = 394;
  size.height = 1050;
  const archive = await CbzArchive.open(
    comicZip(
      Array.from({ length: 20 }, (_, i) => ({ name: `${i}.png`, data: picture(1600, 2400) })),
    ),
  );
  const viewport = new ComicViewport(archive, new ComicAnchors());
  await viewport.mount(host);
  viewport.setLayout({ pages: 'facing', scrolling: 'continuous' });
  await vi.waitFor(() => {
    expect(host.querySelectorAll('[data-ready]').length).toBeGreaterThanOrEqual(8);
  });
  const pixels = Array.from(host.querySelectorAll('canvas')).reduce(
    (n, c) => n + c.width * c.height,
    0,
  );
  expect(pixels).toBeLessThan(1_000_000);
  await viewport.destroy();
});

it('does not replace a saved point with a placeholder intersection while dimensions are unknown', async () => {
  const archive = await CbzArchive.open(
    comicZip(
      Array.from({ length: 6 }, (_, i) => ({
        name: `${i}.png`,
        deflate: i === 4,
        data: i === 4 ? picture(1200, 800) : picture(400, 800),
      })),
    ),
  );
  const anchors = new ComicAnchors();
  const viewport = new ComicViewport(archive, anchors);
  await viewport.mount(host);
  viewport.setLayout({ pages: 'single', scrolling: 'page-by-page' });
  viewport.restoreReadingAnchor(
    anchors.location({ pageIndex: 4, scale: 1, x: 0.25, y: 0.4, viewX: 0.5, viewY: 0.5 }),
  );
  await vi.waitFor(() => {
    expect(host.querySelector('[data-page-index="4"][data-ready]')).not.toBeNull();
  });
  expect(host.firstElementChild?.scrollLeft).toBe(100);
  expect(viewport.readingAnchor).toBeNull();
  await viewport.destroy();
});

it.each(['page-by-page', 'continuous'] as const)(
  'reports the configured %s opening page after a short cover',
  async (scrolling) => {
    size.height = 600;
    const archive = await CbzArchive.open(
      comicZip([
        { name: '1.png', data: picture(400, 200) },
        { name: '2.png', data: picture(400, 800) },
      ]),
    );
    const viewport = new ComicViewport(archive, new ComicAnchors());
    await viewport.mount(host);
    viewport.setLayout({ pages: 'single', scrolling });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));
    const unsubscribed = vi.fn();
    viewport.onEvent(unsubscribed)();
    expect(events).toEqual([]);
    await Promise.resolve();
    const pageIndex = scrolling === 'page-by-page' ? 0 : 1;
    expect(viewport.resumeLocation?.pageIndex).toBe(pageIndex);
    expect(events).toEqual([{ type: 'page-change', pageIndex }]);
    expect(host.querySelector('[data-page-index="0"]')).not.toBeNull();
    expect(viewport.readingAnchor).toBeNull();
    expect(unsubscribed).not.toHaveBeenCalled();
    await viewport.destroy();
  },
);

it('keeps the gutter centered throughout a symmetric spread pinch', async () => {
  const { viewport, root, events } = await fixture();
  viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
  await viewport.goTo({ pageIndex: 2 });
  const touch = touchOn(root);
  touch('pointerdown', 1, 150);
  touch('pointerdown', 2, 250);
  touch('pointermove', 1, 144);
  touch('pointermove', 2, 256);
  expect(events).toContainEqual({ type: 'scale-change', scale: 0.549 });
  expect(root.scrollLeft).toBeCloseTo(23.6);
  await viewport.destroy();
});

it.each([
  [2400, -1],
  [4, 1],
] as const)(
  'does not reverse zoom when fitted scans of width %i exceed the manual range',
  async (width, direction) => {
    size.width = 394;
    const data = picture(width, width);
    const archive = await CbzArchive.open(
      comicZip([
        { name: '1.png', data },
        { name: '2.png', data },
      ]),
    );
    const viewport = new ComicViewport(archive, new ComicAnchors());
    await viewport.mount(host);
    viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));
    const page = host.querySelector<HTMLElement>('[data-page-index="0"]');
    const initial = page?.style.width;
    expect(initial).toBe('193px');
    viewport.stepScale(direction);
    expect(page?.style.width).toBe(initial);
    expect(events).toEqual([]);
    expect(viewport.readingAnchor).toBeNull();
    const root = host.querySelector<HTMLElement>('[data-document-viewport]');
    if (root === null) throw new Error('Missing viewport');
    const touch = touchOn(root);
    touch('pointerdown', 1, 147);
    touch('pointerdown', 2, 247);
    touch('pointermove', 2, 247 + direction * 10);
    expect(page?.style.width).toBe(initial);
    expect(events).toEqual([]);
    expect(viewport.readingAnchor).toBeNull();
    touch('pointerup', 2, 247 + direction * 10);
    viewport.stepScale(direction === 1 ? -1 : 1);
    expect(events).toContainEqual({ type: 'scale-change', scale: direction === 1 ? 25 : 0.1 });
    await viewport.destroy();
  },
);
it('prioritizes the requested page over previews and drops cancelled previews before the active decode finishes', async () => {
  const { isMobile } = Platform;
  Object.assign(Platform, { isMobile: true });
  const archive = await CbzArchive.open(comicZip());
  const raster = new ComicRaster(archive);
  const canvas = host.createEl('canvas');
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const decode = vi.fn(async () => {}).mockImplementationOnce(async () => wait);
  Object.assign(HTMLImageElement.prototype, { decode });
  const order: string[] = [];
  const request = (name: string, abort = new AbortController(), foreground = false) =>
    raster.draw(0, canvas, abort.signal, foreground ? { ratio: 1, pixels: 10 } : undefined).then(
      () => order.push(name),
      () => order.push(`cancelled ${name}`),
    );
  try {
    const stale = new AbortController();
    const jobs = [
      request('first'),
      request('preview'),
      request('stale', stale),
      request('page', undefined, true),
    ];
    stale.abort();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['cancelled stale']);
    release();
    await Promise.all(jobs);
    expect(order).toEqual(['cancelled stale', 'first', 'page', 'preview']);
    expect(decode).toHaveBeenCalledTimes(3);
  } finally {
    release();
    raster.stop();
    archive.destroy();
    Object.assign(Platform, { isMobile });
  }
});
it('makes previews from active page canvases until eviction without re-decoding on sidebar shrink', async () => {
  const archive = await CbzArchive.open(comicZip([{ name: '1.png', data: picture(500, 1000) }]));
  const raster = new ComicRaster(archive);
  const viewport = new ComicViewport(archive, new ComicAnchors(), raster);
  const thumb = host.createEl('canvas');
  const signal = new AbortController().signal;
  await viewport.mount(host);
  viewport.setLayout({ pages: 'single', scrolling: 'page-by-page' });
  await vi.waitFor(() => {
    expect(host.querySelector('[data-ready]')).not.toBeNull();
  });
  const tile = host.querySelector<HTMLCanvasElement>('[data-ready] canvas');
  if (tile === null) throw new Error('Missing canvas');
  draw.mockClear();
  size.width = 200;
  host.win.dispatchEvent(new Event('resize'));
  await raster.draw(0, thumb, signal);
  expect(draw).toHaveBeenCalledExactlyOnceWith(tile, 0, 0, 224, 448);
  expect(create).toHaveBeenCalledOnce();
  await viewport.destroy();
  await raster.draw(0, thumb, signal);
  expect(create).toHaveBeenCalledTimes(2);
  expect(draw.mock.lastCall?.[0]).toBeInstanceOf(HTMLImageElement);
  raster.stop();
  archive.destroy();
});
