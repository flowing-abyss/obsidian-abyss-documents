import { Platform } from 'obsidian';
import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { DocumentImportOffer } from '../../document-core/errors.js';
import { comicZip } from './cbz-fixture.test-support.js';
import { ComicAdapter, comicContainer, comicLimits } from './cbz-session.js';

const signal = new AbortController().signal;
function fixture(path = 'test.cbz', bytes = comicZip()) {
  const file = App.createConfigured__({ files: { [path]: '' } }).vault.getFileByPath(path);
  if (!(file instanceof TFile)) throw new Error('test file missing');
  const readBinary = vi.fn(async () => bytes.buffer);
  const adapter = new ComicAdapter({
    readBinary,
    createBinary: vi.fn(),
    getFileByPath: vi.fn(),
    trash: vi.fn(),
  });
  return { adapter, file: file.asOriginalType2__(), readBinary };
}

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
    expect(comicLimits()).toEqual({ read: 512, write: 256, import: 256 });
    file.stat.size = 1024 ** 3;
    await expect(adapter.open(file, signal)).rejects.toThrow(/MiB/);
    expect(readBinary).not.toHaveBeenCalled();
    Object.assign(Platform, { isMobile: true });
    expect(comicLimits()).toEqual({ read: 128, write: 80, import: 80 });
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
