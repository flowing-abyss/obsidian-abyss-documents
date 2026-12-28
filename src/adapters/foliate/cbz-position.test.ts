import { strToU8, unzipSync } from 'fflate';
import { expect, it } from 'vitest';
import { CbzArchive } from './cbz-archive.js';
import { comicImage, comicZip } from './cbz-fixture.test-support.js';
import type { ComicPosition } from './cbz-position.js';
import { checksum } from './crc32.js';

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

it('writes the v1 field in little endian and round trips all untouched bytes across 50 moves', () => {
  let original = new CbzArchive(bytes);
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
  original = new CbzArchive(saved);
  for (let i = 0; i < 50; i++) {
    const next = { ...position, pageIndex: i % 2 };
    const updated = original.write(next);
    expect(updated).toHaveLength(saved.length);
    expect(strip(updated)).toEqual(bytes);
    original = new CbzArchive(updated);
    expect(original.position).toMatchObject({ pageIndex: i % 2, scale: 1.234, viewY: 1 });
    expect(original.position?.viewX).toBeCloseTo(0.5, 4);
    expect(original.position?.x).toBeCloseTo(0.25, 9);
    expect(original.position?.y).toBeCloseTo(0.875, 9);
  }
});

it('round trips each fit mode and refuses invalid snapshots', () => {
  const archive = new CbzArchive(bytes);
  for (const scale of ['page-width', 'page-fit', 'page-height'] as const) {
    const updated = archive.write({ ...position, scale });
    expect(new CbzArchive(updated).position?.scale).toBe(scale);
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

it('protects collisions, stale or future fields, duplicate and local records and ZIP64', () => {
  const saved = new CbzArchive(bytes).write(position);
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
    const archive = new CbzArchive(comicZip([{ name: '1.png' }, { name: '2.png', ...patch }]));
    expect(archive.position).toBeNull();
    expect(archive.warning).toBeTruthy();
    expect(archive.writable).toBe(false);
    expect(() => archive.write(position)).toThrow();
  }
  expect(new CbzArchive(comicZip([{ name: '1.png', extra: valid }])).writable).toBe(false);
  expect(
    new CbzArchive(comicZip([{ name: '1.png' }, { name: '2.txt', extra: valid }])).writable,
  ).toBe(false);
});

it('guards the full central header at 65,535 bytes with the marker included', () => {
  const boundary = 65535 - 46 - 5 - 32;
  const book = (n: number) =>
    new CbzArchive(comicZip([{ name: '1.png' }, { name: '2.png', comment: 'c'.repeat(n) }]));
  const saved = book(boundary).write(position);
  expect(new CbzArchive(saved).writable).toBe(true);
  expect(book(boundary + 1).writable).toBe(false);
});
