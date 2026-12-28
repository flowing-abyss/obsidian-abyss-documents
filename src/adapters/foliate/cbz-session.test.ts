import { Platform } from 'obsidian';
import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { DocumentImportOffer } from '../../document-core/errors.js';
import { CbzArchive } from './cbz-archive.js';
import { comicZip } from './cbz-fixture.test-support.js';
import { ComicAdapter, comicContainer, comicLimits } from './cbz-session.js';
import * as zip from './epub-zip.js';

const signal = new AbortController().signal;
function fixture(path = 'test.cbz', bytes = comicZip()) {
  const file = App.createConfigured__({ files: { [path]: '' } }).vault.getFileByPath(path);
  if (!(file instanceof TFile)) throw new Error('test file missing');
  file.stat.size = bytes.byteLength;
  const readBinary = vi.fn(async () => bytes.buffer);
  const adapter = new ComicAdapter({
    readBinary,
    createBinary: vi.fn(),
    getFileByPath: () => file.asOriginalType2__(),
    trash: vi.fn(),
    on: vi.fn(),
    offref: vi.fn(),
  });
  return { adapter, file: file.asOriginalType2__(), readBinary };
}

it.each(['cancel', 'rename'])(
  'stops on %s while scanning damaged compressed pages',
  async (action) => {
    const bad = Array.from({ length: 10 }, (_, i) => ({
      name: `${i}.png`,
      deflate: true,
      data: new Uint8Array(1024 ** 2),
    }));
    const { adapter, file } = fixture('book.cbz', comicZip([...bad, { name: '10.png' }]));
    const controller = new AbortController();
    const real = zip.extract;
    const extract = vi.spyOn(zip, 'extract').mockImplementationOnce((...args) => {
      window.setTimeout(() => {
        if (action === 'cancel') controller.abort(new Error('Stopped'));
        else file.path = 'other.cbz';
      }, 0);
      return real(...args);
    });
    await expect(adapter.open(file, controller.signal)).rejects.toThrow(
      action === 'cancel' ? /Stopped/ : /changed/,
    );
    if (action === 'cancel') expect(extract.mock.calls.length).toBeLessThan(bad.length);
  },
);

it('allows cancellation after one slow failure even in a tiny archive', async () => {
  const { adapter, file } = fixture(
    'slow.cbz',
    comicZip([{ name: '1.png', crc: 1 }, { name: '2.png' }]),
  );
  const controller = new AbortController();
  const real = zip.extract;
  const clock = performance.now.bind(performance);
  vi.spyOn(zip, 'extract').mockImplementationOnce((...args) => {
    vi.spyOn(performance, 'now').mockImplementation(() => clock() + 25);
    window.setTimeout(() => {
      controller.abort();
    }, 0);
    return real(...args);
  });
  await expect(adapter.open(file, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

it.each([
  [8 * 1024 ** 2 - 1, 10_000],
  [8 * 1024 ** 2, 20_000],
  [64 * 1024 ** 2, 30_000],
  [128 * 1024 ** 2, 60_000],
])('adapts the repeat interval for a %i byte book and caps long stalls', async (size, floor) => {
  const { adapter, file } = fixture();
  const session = await adapter.open(file, signal);
  file.stat.size = size;
  expect(session.readingPositionPolicy?.repeatInterval(1_000)).toBe(floor);
  expect(session.readingPositionPolicy?.repeatInterval(60_000)).toBe(120_000);
  await session.close();
});

it('opens ZIP by signature with only supported controls', async () => {
  const { adapter, file } = fixture('test.CBZ');
  expect(adapter.supports(file)).toBe(true);
  const session = await adapter.open(file, signal);
  expect([...session.capabilities]).toEqual([
    'page-navigation',
    'page-layout',
    'page-previews',
    'zoom',
    'position-write',
  ]);
  expect(session.descriptor.pageCount).toBe(2);
  expect(await session.getOutline()).toEqual([]);
  expect(session.createNativeEditableSession(vi.fn())).not.toBeNull();
  await session.close();
});
it('keeps ZIP in CBR read only, including RTL and page bookmarks', async () => {
  const xml =
    '<ComicInfo><Manga>YesAndRightToLeft</Manga><Pages><Page Image="0" Bookmark="Start"/></Pages></ComicInfo>';
  const { adapter, file } = fixture(
    'test.cbr',
    comicZip([{ name: '1.png' }, { name: 'ComicInfo.xml', data: new TextEncoder().encode(xml) }]),
  );
  expect(adapter.supports(file)).toBe(true);
  const session = await adapter.open(file, signal);
  expect(session.capabilities.has('outline')).toBe(true);
  expect(session.readingDirection).toBe('rtl');
  expect(await session.getOutline()).toMatchObject([{ label: 'Start' }]);
  expect(session.readingWarning).toMatch(/rename.*\.cbz/i);
  expect(session.capabilities.has('position-write')).toBe(false);
  expect(session.createNativeEditableSession(vi.fn())).toBeNull();
  await session.close();
});
it('offers conversion for a RAR4 signature even when the file is named CBZ', async () => {
  const { adapter, file } = fixture('test.cbz', new TextEncoder().encode('Rar!\x1a\x07\0'));
  await expect(adapter.open(file, signal)).rejects.toBeInstanceOf(DocumentImportOffer);
});
it.each([
  ['Rar!\x1a\x07\x01\0', 'RAR'],
  ['unknown', 'ZIP'],
  ['PK\x03\x04', 'ZIP'],
])('rejects non-ZIP or broken %s', async (name, reason) => {
  const { adapter, file } = fixture('test.cbz', new TextEncoder().encode(name));
  await expect(adapter.open(file, signal)).rejects.toThrow(reason);
});
it('checks stat before reading and actual size before parsing, including mobile', async () => {
  const { adapter, file, readBinary } = fixture();
  const mobile = Platform.isMobile;
  try {
    Object.assign(Platform, { isMobile: false });
    expect(comicLimits()).toEqual({ read: 640, write: 640, import: 640 });
    file.stat.size = 1024 ** 3;
    await expect(adapter.open(file, signal)).rejects.toThrow(/MiB/);
    expect(readBinary).not.toHaveBeenCalled();
    Object.assign(Platform, { isMobile: true });
    expect(comicLimits()).toEqual({ read: 192, write: 128, import: 128 });
    file.stat.size = 257 * 1024 ** 2;
    await expect(adapter.open(file, signal)).rejects.toThrow(/MiB/);
    expect(readBinary).not.toHaveBeenCalled();
    file.stat.size = 1;
    readBinary.mockResolvedValue(new ArrayBuffer(257 * 1024 ** 2));
    await expect(adapter.open(file, signal)).rejects.toThrow(/MiB/);
  } finally {
    Object.assign(Platform, { isMobile: mobile });
  }
});

it('bounds preview dimensions, releases URLs and aborts in-flight and queued work on close', async () => {
  const { adapter, file } = fixture();
  const canvas = document.body.createEl('canvas');
  const draw = vi.fn();
  const create = vi.fn(() => 'blob:test');
  const revoke = vi.fn();
  Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
  const decode = vi.fn(async () => undefined);
  Object.assign(HTMLImageElement.prototype, { decode });
  Object.assign(canvas, { getContext: () => ({ drawImage: draw }) });
  const mobile = Platform.isMobile;
  Object.assign(Platform, { isMobile: true });
  try {
    const session = await adapter.open(file, signal);
    await session.renderPagePreview(1, canvas, signal);
    expect(draw).toHaveBeenCalledOnce();
    expect(canvas.width).toBeLessThanOrEqual(448);
    expect(revoke).toHaveBeenCalledOnce();
    decode.mockImplementation(() => new Promise(() => {}));
    const work = Promise.allSettled([
      session.renderPagePreview(0, canvas, signal),
      session.renderPagePreview(1, canvas, signal),
    ]);
    await vi.waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    await session.close();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect((await work).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(draw).toHaveBeenCalledOnce();
  } finally {
    Object.assign(Platform, { isMobile: mobile });
    canvas.remove();
  }
});

it('distinguishes RAR4 and RAR5 and rejects a truncated RAR5 signature', () => {
  const bytes = (value: string) => new TextEncoder().encode(value);
  expect(comicContainer(bytes('Rar!\x1a\x07\0'))).toBe('rar4');
  expect(comicContainer(bytes('Rar!\x1a\x07\x01\0'))).toBe('rar5');
  expect(() => comicContainer(bytes('Rar!\x1a\x07\x01'))).toThrow('Unknown comic format');
});

it.each([
  [true, 8, 640, 640],
  [true, 4, 256, 192],
  [true, 2, 192, 128],
  [true, undefined, 192, 128],
  [false, 8, 192, 128],
] as const)(
  'checks the mobile budget for Android %s with %s GiB',
  async (isAndroidApp, deviceMemory, read, write) => {
    const { isMobile, isAndroidApp: wasAndroid } = Platform;
    vi.stubGlobal('navigator', { deviceMemory });
    Object.assign(Platform, { isMobile: true, isAndroidApp });
    try {
      expect(comicLimits()).toEqual({ read, write, import: write });
      for (const [path, limit] of [
        ['1.cbz', read],
        ['1.cbr', write],
      ] as const) {
        const { file, adapter, readBinary } = fixture(path);
        file.stat.size = limit * 1024 ** 2 + 1;
        await expect(adapter.open(file, signal)).rejects.toThrow(String(limit));
        expect(readBinary).not.toHaveBeenCalled();
      }
    } finally {
      Object.assign(Platform, { isMobile, isAndroidApp: wasAndroid });
    }
  },
);
it('refuses to open a file renamed during read', async () => {
  const { adapter, file, readBinary } = fixture();
  readBinary.mockImplementationOnce(async () => {
    file.path = 'changed.cbz';
    return comicZip().buffer;
  });
  await expect(adapter.open(file, signal)).rejects.toThrow(/changed/i);
});
it('restores a marked view on a new path and stops recording if it loses the CBZ extension', async () => {
  const original = await CbzArchive.open(comicZip());
  const bytes = original.write({ pageIndex: 1, x: 0.6, y: 0.4, viewX: 0.5, viewY: 0.5, scale: 2 });
  const { adapter, file } = fixture('copied.cbz', bytes);
  const session = await adapter.open(file, signal);
  const viewport = await session.createViewport();
  const source = session.createNativeEditableSession(vi.fn());
  expect(session.initialReadingPosition?.pageIndex).toBe(1);
  Object.assign(file, { path: 'moved/comic.cbr', name: 'comic.cbr', extension: 'cbr' });
  expect(session.descriptor.path).toBe('moved/comic.cbr');
  expect(session.descriptor.name).toBe('comic.cbr');
  expect(session.capabilities.has('position-write')).toBe(false);
  source?.queueReadingPosition(session.initialReadingPosition ?? undefined);
  expect(source?.isDirty).toBe(false);
  await viewport.destroy();
  await session.close();
});
it('retains a private snapshot if a vault adapter later overwrites the read buffer', async () => {
  const bytes = comicZip();
  const { adapter, file } = fixture('copy.cbz', bytes);
  const session = await adapter.open(file, signal);
  bytes.fill(0);
  const source = session.createNativeEditableSession(vi.fn());
  expect(source?.recoveryBytes).toEqual(comicZip());
  await session.close();
});
it.each([-1, 1])(
  'rejects a valid fallback ZIP if its byte length differs from stat by %i',
  async (delta) => {
    const { adapter, file } = fixture();
    file.stat.size += delta;
    await expect(adapter.open(file, signal)).rejects.toThrow(/changed/);
  },
);
