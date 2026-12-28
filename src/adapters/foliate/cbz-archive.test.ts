import { strToU8 } from 'fflate';
import { expect, it, vi } from 'vitest';
import { CbzArchive, ComicError } from './cbz-archive.js';
import { comicImage, comicZip } from './cbz-fixture.test-support.js';
import { checksum } from './crc32.js';
import * as zip from './epub-zip.js';

function unicodePath(name: Uint8Array, value: string) {
  const data = strToU8(value);
  const extra = new Uint8Array(9 + data.length);
  const h = new DataView(extra.buffer);
  h.setUint16(0, 0x7075, true);
  h.setUint16(2, 5 + data.length, true);
  h.setUint8(4, 1);
  h.setUint32(5, checksum(name), true);
  extra.set(data, 9);
  return extra;
}

it('preserves unsupported slots without extracting them during inspection or rendering', async () => {
  const extract = vi.spyOn(zip, 'extract');
  const book = await CbzArchive.open(
    comicZip([
      { name: '1.AVIF', deflate: true },
      { name: '2.tif' },
      { name: '3.png', deflate: true },
      { name: '4.svg' },
    ]),
  );
  expect(book.pages.map((page) => page.name)).toEqual(['1.AVIF', '2.tif', '3.png', '4.svg']);
  for (const index of [0, 1, 3]) await expect(book.blob(index)).rejects.toThrow(ComicError);
  expect(extract.mock.calls.map(([entry]) => entry.name)).toEqual(['3.png']);
  book.destroy();
});

it('keeps sorted page slots across unsupported formats and resolves named bookmarks through Foliate', async () => {
  const xml =
    '\ufeff<ComicInfo>\r\n<Manga>YesAndRightToLeft</Manga><Pages><Page Image="2" Bookmark=" Da&amp;wn "/><Page Image="-1" Bookmark="Bad"/><Page Image="4" Bookmark=" "/><Page Image="1.5" Bookmark="Bad"/><Page Image="66" Bookmark="Bad"/><Page Bookmark="Bad"/></Pages></ComicInfo>';
  const bytes = comicZip([
    { name: 'Book #1/P10.PNG', deflate: true, flags: 0x808 },
    { name: 'Book #1/P2.tiff' },
    { name: 'Book #1/P1.png' },
    { name: 'Book #1/', data: new Uint8Array() },
    { name: 'Book #1/.cover.png' },
    { name: '__MACOSX/Book/anything.png' },
    { name: '.hidden/x.jpg' },
    { name: 'mimetype', data: strToU8('anything') },
    { name: 'ComicInfo.XML', data: strToU8(xml), deflate: true },
    { name: 'A.html', data: strToU8('<script/>') },
  ]);
  const book = await CbzArchive.open(bytes);
  expect(book.pages.map((p) => p.name)).toEqual([
    'Book #1/P1.png',
    'Book #1/P2.tiff',
    'Book #1/P10.PNG',
  ]);
  expect(book.pages[0]).toMatchObject({
    width: 1,
    height: 1,
    size: comicImage.length,
    format: 'png',
  });
  expect(book.rtl).toBe(true);
  expect(book.outline).toMatchObject([{ label: 'Da&wn', target: { pageIndex: 2 }, children: [] }]);
  expect((await book.blob(0)).type).toBe('image/png');
  await expect(book.blob(1)).rejects.toBeInstanceOf(ComicError);
  expect((await book.blob(2)).size).toBe(comicImage.length);
  expect(book.pages[2]).toMatchObject({ width: 1, height: 1 });
  await expect(book.blob(-1)).rejects.toBeInstanceOf(ComicError);
  book.destroy();
});

it('sorts digit runs without rounding, compares code points and breaks numeric ties on raw names', async () => {
  const names = [
    'p2.png',
    'P02.png',
    'p100000000000000001.png',
    'p100000000000000000.png',
    'p9.png',
    '🦋.png',
    '雪.png',
  ];
  const book = await CbzArchive.open(comicZip(names.map((name) => ({ name }))));
  expect(book.pages.map((p) => p.name)).toEqual([
    'P02.png',
    'p2.png',
    'p9.png',
    'p100000000000000000.png',
    'p100000000000000001.png',
    '雪.png',
    '🦋.png',
  ]);
  expect(book.outline).toMatchObject([]);
  expect(book.rtl).toBe(false);
});

it('uses a checked Unicode path or falls back to CP437 for a legacy ZIP name', async () => {
  const name = Uint8Array.of(0x82, ...strToU8('.png'));
  const other = strToU8('old.png');
  const book = await CbzArchive.open(
    comicZip([
      { name, flags: 0 },
      { name: other, flags: 0, extra: unicodePath(other, 'Ж.png') },
    ]),
  );
  expect(book.pages.map((p) => p.name)).toEqual(['é.png', 'Ж.png']);
  const invalid = unicodePath(other, 'Ж.png');
  invalid[5] = 0;
  for (const item of [
    { name },
    { name: other, flags: 0, extra: invalid },
    { name: other, extra: unicodePath(other, 'a.png') },
    { name: other, flags: 0, extra: unicodePath(other, '../a.png') },
    {
      name: other,
      flags: 0,
      extra: unicodePath(other, 'a.png'),
      localExtra: unicodePath(other, 'b.png'),
    },
  ]) {
    await expect(CbzArchive.open(comicZip([item]))).rejects.toThrow(ComicError);
  }
});

it('decodes declared legacy and UTF-16 metadata and ignores malformed or nested metadata', async () => {
  const head =
    '<?xml version="1.0" encoding="windows-1251"?><ComicInfo><Pages><Page Image="0" Bookmark="';
  const tail = '"/></Pages></ComicInfo>';
  const rich = Uint8Array.of(...strToU8(head), 0xc0, 0xc1, ...strToU8(tail));
  const xml = '<ComicInfo><Pages><Page Image="0" Bookmark="АБ"/></Pages></ComicInfo>';
  const utf16 = new Uint8Array(Uint16Array.from(`\ufeff${xml}`, (c) => c.charCodeAt(0)).buffer);
  for (const data of [rich, utf16]) {
    const book = await CbzArchive.open(
      comicZip([{ name: '1.png' }, { name: 'ComicInfo.xml', data }]),
    );
    expect(book.outline[0]?.label).toBe('АБ');
  }
  for (const text of [
    '<ComicInfo>',
    `<!DOCTYPE ComicInfo [<!ENTITY x SYSTEM "file:///missing">]>${xml}`,
    `<?xml version="1.0" encoding="unknown"?>${xml}`,
    `<root>${xml}</root>`,
  ]) {
    const book = await CbzArchive.open(
      comicZip([
        { name: '1.png' },
        { name: 'x/ComicInfo.xml', data: rich },
        { name: 'ComicInfo.xml', data: strToU8(text) },
      ]),
    );
    expect(book.outline).toMatchObject([]);
    expect(book.pages).toHaveLength(1);
  }
});

it('keeps page errors local for invalid CRC, lying deflate length and non-raster content', async () => {
  const big = comicImage.slice();
  new DataView(big.buffer).setUint32(16, 0xffffffff);
  const book = await CbzArchive.open(
    comicZip([
      { name: '1.png', crc: 1 },
      { name: '2.png', size: 12, deflate: true },
      { name: '3.png', data: strToU8('<svg/>') },
      { name: '4.png', data: big },
      { name: '5.svg', data: strToU8('<svg/>') },
      { name: '6.png' },
    ]),
  );
  for (const i of [0, 1, 2, 3, 4]) await expect(book.blob(i)).rejects.toBeInstanceOf(ComicError);
  expect((await book.blob(5)).size).toBe(comicImage.length);
});

it('rejects empty books, paths with file or implicit directory collisions, links, encryption and corrupt headers', async () => {
  for (const list of [
    [],
    [{ name: '1.txt' }],
    [{ name: 'bad.avif' }],
    [{ name: '1.png', crc: 2 }],
    [{ name: '1.png', size: 2 }],
    [{ name: '1.png', mode: 0xa000 }],
    [{ name: '1.png', flags: 1 }],
    [{ name: '../a.png' }],
    [{ name: 'C:/a.png' }],
    [{ name: 'x' }, { name: 'x/a.png' }],
    [{ name: 'X/1.png' }, { name: 'x/2.png' }],
    [{ name: 'X.png' }, { name: 'x.png' }],
    [{ name: 'a.png' }, { name: 'a.png' }],
  ]) {
    await expect(CbzArchive.open(comicZip(list))).rejects.toThrow(ComicError);
  }
  const bytes = comicZip([{ name: '1.png', flags: 8 }]);
  for (const index of [30, 35 + comicImage.length + 4, bytes.length - 18]) {
    const bad = bytes.slice();
    bad[index] = 123;
    await expect(CbzArchive.open(bad)).rejects.toThrow(ComicError);
  }
});

it('reserves the oriented dimensions of JPEG, GIF, BMP, and each WebP header', async () => {
  const exif = [
    255, 225, 0, 34, 69, 120, 105, 102, 0, 0, 73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0,
    0, 6, 0, 0, 0, 0, 0, 0, 0,
  ];
  const jpeg = Uint8Array.of(
    255,
    216,
    ...exif,
    255,
    192,
    0,
    11,
    8,
    0,
    3,
    0,
    2,
    1,
    1,
    17,
    0,
    255,
    217,
  );
  const riff = (magic: string, ...data: number[]) =>
    Uint8Array.of(
      ...strToU8('RIFF'),
      22,
      0,
      0,
      0,
      ...strToU8(`WEBP${magic}`),
      10,
      0,
      0,
      0,
      ...data,
    );
  const items = [
    { name: '1.JPEG', data: jpeg },
    { name: '2.gif', data: Uint8Array.of(...strToU8('GIF89a'), 3, 0, 2, 0, 0, 0, 0) },
    {
      name: '3.bmp',
      data: Uint8Array.of(
        66,
        77,
        ...new Uint8Array(12),
        40,
        0,
        0,
        0,
        3,
        0,
        0,
        0,
        254,
        255,
        255,
        255,
        ...new Uint8Array(28),
      ),
    },
    { name: '4.webp', data: riff('VP8X', 0, 0, 0, 0, 2, 0, 0, 1, 0, 0) },
    { name: '5.webp', data: riff('VP8 ', 0, 0, 0, 157, 1, 42, 3, 0, 2, 0) },
    { name: '6.webp', data: riff('VP8L', 47, 2, 64, 0, 0, 0, 0, 0, 0, 0) },
  ];
  const book = await CbzArchive.open(comicZip(items));
  for (const [i, page] of book.pages.entries()) {
    expect(page).toMatchObject({ width: 3, height: 2 });
    expect((await book.blob(i)).type).toBe(`image/${page.format}`);
  }
  for (const name of ['bad.jpeg', 'bad.gif', 'bad.bmp', 'bad.webp']) {
    await expect(CbzArchive.open(comicZip([{ name }]))).rejects.toThrow(ComicError);
  }
});

it('rejects duplicate raw aliases, hidden directory records and inconsistent local descriptors', async () => {
  const name = strToU8('old.png');
  const disguised = comicZip(
    ['x.png', 'y.png'].map((label) => ({ name, flags: 0, extra: unicodePath(name, label) })),
  );
  const directory = comicZip([{ name: '1.png', mode: 0x4000 }]);
  const mismatch = comicZip([{ name: '1.png', flags: 8 }]);
  mismatch[18] = 11;
  for (const bytes of [disguised, directory, mismatch]) {
    await expect(CbzArchive.open(bytes)).rejects.toThrow(ComicError);
  }
});

it('orders punctuation relative to numbers by code point and keeps raw ties stable', async () => {
  const names = ['p1.png', 'p-1.png', 'p02.png', 'p2.png', 'p10.png'];
  const book = await CbzArchive.open(comicZip(names.map((name) => ({ name }))));
  expect(book.pages.map((p) => p.name)).toEqual([
    'p-1.png',
    'p1.png',
    'p02.png',
    'p2.png',
    'p10.png',
  ]);
});

it('rejects legacy parent and normalized-name collisions disguised by distinct Unicode paths', async () => {
  function alias(raw: string, label: string) {
    const name = strToU8(raw);
    return { name, flags: 0, extra: unicodePath(name, label) };
  }
  for (const [a, b] of [
    ['x', 'x/1.png'],
    ['X/1.png', 'x/2.png'],
    ['X.png', 'x.PNG'],
  ] as const) {
    const files = [alias(a, 'one.png'), alias(b, 'two.png')];
    await expect(CbzArchive.open(comicZip(files))).rejects.toThrow(ComicError);
    files.reverse();
    await expect(CbzArchive.open(comicZip(files))).rejects.toThrow(ComicError);
  }
});

it('skips DOS-hidden images and directories before mapping visible image indexes', async () => {
  const xml =
    '<ComicInfo><Pages><Page Image="0" Bookmark="Cover"/><Page Image="1" Bookmark="One"/></Pages></ComicInfo>';
  const bytes = comicZip([
    { name: '0.png', attributes: 0x22 },
    { name: '1/', data: new Uint8Array(), attributes: 0x12 },
    { name: '1/child.png' },
    { name: '2.png', attributes: 0x20 },
    { name: '3.png' },
    { name: 'ComicInfo.xml', data: strToU8(xml) },
  ]);
  const book = await CbzArchive.open(bytes);
  expect(book.pages.map((p) => p.name)).toEqual(['2.png', '3.png']);
  expect(book.outline).toMatchObject([
    { label: 'Cover', target: { pageIndex: 0 } },
    { label: 'One', target: { pageIndex: 1 } },
  ]);
});
