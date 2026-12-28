import { strToU8, unzipSync } from 'fflate';
import { crc32 } from 'node:zlib';
import { Platform } from 'obsidian';
import { expect, it } from 'vitest';
import { CbzArchive } from './cbz-archive.js';
import { comicImage, comicZip } from './cbz-fixture.test-support.js';
import type { ComicPosition } from './cbz-position.js';
import { checksum } from './crc32.js';
import { indexZip } from './epub-zip.js';

const position: ComicPosition = {
  pageIndex: 1,
  x: 0.25,
  y: 0.875,
  viewX: 0.5,
  viewY: 1,
  scale: 1.234,
};
const extra = Uint8Array.of(60, 40, 2, 0, 3, 4);
const note = '{"ComicBookInfo/1.0":{"title":"🌅"}}';
const bytes = comicZip(
  [
    { name: '1.png', comment: 'hello', deflate: true, localExtra: extra, extra },
    { name: '2.png', extra, comment: 'world' },
    { name: 'owner', data: strToU8('my notes') },
    {
      name: 'ComicInfo.xml',
      data: strToU8('\ufeff<ComicInfo><Pages><Page Image="0" Owner="Me"/></Pages></ComicInfo>\r\n'),
    },
  ],
  note,
);

function markerAt(saved: Uint8Array) {
  const pos = saved.findIndex((value, i) => value === 208 && saved[i + 1] === 168);
  expect(pos).toBeGreaterThan(0);
  return pos;
}
function strip(saved: Uint8Array) {
  const pos = markerAt(saved);
  const clean = Uint8Array.of(...saved.subarray(0, pos), ...saved.subarray(pos + 32));
  const view = new DataView(clean.buffer);
  const start = pos - extra.length - 5 - 46;
  expect(view.getUint32(start, true)).toBe(0x02014b50);
  view.setUint16(start + 30, extra.length, true);
  const size = clean.length - strToU8(note).length - 22 + 12;
  view.setUint32(size, view.getUint32(size, true) - 32, true);
  return clean;
}

it('writes the v1 field in little endian and round trips all untouched bytes across 50 moves', async () => {
  let original = await CbzArchive.open(bytes);
  expect(original.position).toBeNull();
  const saved = original.write(position);
  expect(saved).toHaveLength(bytes.length + 32);
  const field = saved.subarray(markerAt(saved), markerAt(saved) + 32);
  expect(field.slice(0, 24)).toEqual(
    Uint8Array.of(
      208,
      168,
      28,
      0,
      65,
      66,
      89,
      68,
      1,
      3,
      210,
      4,
      0,
      0,
      0,
      64,
      255,
      255,
      255,
      223,
      0,
      128,
      255,
      255,
    ),
  );
  const identity = Uint8Array.of(...strToU8('2.png'), 0, 0, 0, 0);
  new DataView(identity.buffer).setUint32(5, checksum(comicImage), true);
  const header = new DataView(field.buffer, field.byteOffset);
  expect(header.getUint32(24, true)).toBe(checksum(identity));
  expect(header.getUint32(28, true)).toBe(checksum(field.subarray(4, 28)));
  expect(strip(saved)).toEqual(bytes);
  expect(unzipSync(saved)).toEqual(unzipSync(bytes));
  original = await CbzArchive.open(saved);
  for (let i = 0; i < 50; i++) {
    const next = { ...position, pageIndex: i % 2 };
    const updated = original.write(next);
    expect(updated).toHaveLength(saved.length);
    expect(strip(updated)).toEqual(bytes);
    original = await CbzArchive.open(updated);
    expect(original.position).toMatchObject({ pageIndex: i % 2, scale: 1.234, viewY: 1 });
    expect(original.position?.viewX).toBeCloseTo(0.5, 4);
    expect(original.position?.x).toBeCloseTo(0.25, 9);
    expect(original.position?.y).toBeCloseTo(0.875, 9);
  }
});

it('round trips each fit mode and refuses invalid snapshots', async () => {
  const archive = await CbzArchive.open(bytes);
  for (const scale of ['page-width', 'page-fit', 'page-height'] as const) {
    const updated = archive.write({ ...position, scale });
    expect((await CbzArchive.open(updated)).position?.scale).toBe(scale);
  }
  for (const patch of [
    { pageIndex: -1 },
    { x: NaN },
    { y: 2 },
    { viewY: -1 },
    { scale: 0 },
    { scale: 200 },
  ]) {
    expect(() => archive.write({ ...position, ...patch })).toThrow();
  }
});

it('protects collisions, stale or future fields, duplicate and local records and ZIP64', async () => {
  const saved = (await CbzArchive.open(bytes)).write(position);
  const at = markerAt(saved);
  const valid = saved.slice(at, at + 32);
  const foreign = Uint8Array.of(208, 168, 1, 0, 7);
  const bad = [4, 8, 9, 10, 24, 28].map((off) => {
    const f = valid.slice();
    f[off] = 252;
    if (off === 10) f[11] = 255;
    if (off !== 28) new DataView(f.buffer).setUint32(28, checksum(f.subarray(4, 28)), true);
    return f;
  });
  const fixtures = [
    ...bad.map((extra) => ({ extra })),
    { extra: foreign },
    { localExtra: valid },
    { extra: Uint8Array.of(...valid, ...valid) },
    { extra: Uint8Array.of(1, 0, 0, 0) },
  ];
  for (const patch of fixtures) {
    const archive = await CbzArchive.open(
      comicZip([{ name: '1.png' }, { name: '2.png', ...patch }]),
    );
    expect(archive.position).toBeNull();
    expect(archive.warning).toBeTruthy();
    expect(archive.writable).toBe(false);
    expect(() => archive.write(position)).toThrow();
  }
  expect((await CbzArchive.open(comicZip([{ name: '1.png', extra: valid }]))).writable).toBe(false);
  expect(
    (await CbzArchive.open(comicZip([{ name: '1.png' }, { name: '2.txt', extra: valid }])))
      .writable,
  ).toBe(false);
});

it('guards the full central header at 65,535 bytes with the marker included', async () => {
  const boundary = 65535 - 46 - 5 - 32;
  const book = (n: number) =>
    CbzArchive.open(comicZip([{ name: '1.png' }, { name: '2.png', comment: 'c'.repeat(n) }]));
  const saved = (await book(boundary)).write(position);
  expect((await CbzArchive.open(saved)).writable).toBe(true);
  expect((await book(boundary + 1)).writable).toBe(false);
});

// Leave the two zero-filled Store attachments sparse so this boundary test
// does not need multiple fully materialized mobile-size buffers.
async function padded(length: number, marked: boolean): Promise<CbzArchive> {
  const zip = comicZip([
    { name: '1.png' },
    { name: '2.png' },
    { name: 'a', data: new Uint8Array() },
    { name: 'b', data: new Uint8Array() },
  ]);
  const small = marked ? (await CbzArchive.open(zip)).write(position) : zip;
  const { entries, trailer } = indexZip(small, 'cbz');
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  const padding = length - small.length;
  const half = Math.floor(padding / 2);
  for (const entry of entries.values()) {
    const local = entry.offset + (entry.name === 'b' ? half : 0);
    const central = entry.central.byteOffset + padding;
    bytes.set(entry.local, local);
    bytes.set(entry.central, central);
    view.setUint32(central + 42, local, true);
    if (entry.size !== 0) continue;
    const size = entry.name === 'a' ? half : padding - half;
    const at = local + entry.local.length;
    const crc = crc32(bytes.subarray(at, at + size));
    for (const pos of [local + 14, central + 16]) {
      view.setUint32(pos, crc, true);
      view.setUint32(pos + 4, size, true);
      view.setUint32(pos + 8, size, true);
    }
  }
  bytes.set(trailer, length - trailer.length);
  const offset = length - trailer.length + 16;
  view.setUint32(offset, view.getUint32(offset, true) + padding, true);
  return CbzArchive.open(bytes);
}
it('charges the 32-byte marker exactly once at the mobile write ceiling', async () => {
  const { isMobile, isAndroidApp } = Platform;
  Object.assign(Platform, { isMobile: true, isAndroidApp: false });
  try {
    const max = 128 * 1024 ** 2;
    expect((await padded(max - 32, false)).writable).toBe(true);
    const tooBig = await padded(max - 31, false);
    expect(tooBig.warning).toContain('128 MiB');
    expect(() => tooBig.write(position)).toThrow();
    const marked = await padded(max, true);
    expect(marked.position?.pageIndex).toBe(1);
    expect(marked.writable).toBe(true);
    expect((await padded(max + 1, true)).writable).toBe(false);
  } finally {
    Object.assign(Platform, { isMobile, isAndroidApp });
  }
});
