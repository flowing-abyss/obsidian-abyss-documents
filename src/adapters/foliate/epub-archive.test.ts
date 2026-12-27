import { unzipSync, zipSync, type Zippable } from 'fflate';
import { expect, it } from 'vitest';
import { EpubArchive } from './epub-archive.js';

const encode = (value: string) => new Uint8Array(new TextEncoder().encode(value));
const container = 'META-INF/container.xml';
const metadata = 'META-INF/metadata.xml';
const opf = 'OPS/book.opf';
const chapter = 'OPS/глава.xhtml';
const rootfile = '<rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/>';
const ns = 'urn:oasis:names:tc:opendocument:xmlns:container';
const roots = (entries: string) =>
  encode(`<container xmlns="${ns}" version="1.0"><rootfiles>${entries}</rootfiles></container>`);
const mime = encode('application/epub+zip');
const identifier = encode('<package><identifier>book-id</identifier></package>');
const book = (extra: Zippable = {}) =>
  zipSync({
    mimetype: [mime, { level: 0 }],
    [container]: roots(rootfile),
    [opf]: identifier,
    [chapter]: [encode('é📚'), { comment: 'untouched', extra: { 111: encode('custom') } }],
    ...extra,
  });
const view = (input: Uint8Array) => new DataView(input.buffer, input.byteOffset, input.byteLength);
function central(bytes: Uint8Array) {
  return view(bytes).getUint32(bytes.length - 6, true);
}
function record(bytes: Uint8Array, name: string) {
  let offset = central(bytes);
  while (offset < bytes.length - 22) {
    const length = view(bytes).getUint16(offset + 28, true);
    if (new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + length)) === name) {
      return { entry: offset, local: view(bytes).getUint32(offset + 42, true) };
    }
    offset +=
      46 +
      length +
      view(bytes).getUint16(offset + 30, true) +
      view(bytes).getUint16(offset + 32, true);
  }
  throw new Error('Missing fixture entry');
}

it('indexes a sliced EPUB and reads Unicode entries by their exact UTF-8 paths', () => {
  const bytes = book();
  const archive = new EpubArchive(new Uint8Array([0, ...bytes]).subarray(1));
  expect(archive.text(chapter)).toBe('é📚');
  expect(archive.getSize(chapter)).toBe(6);
  expect(archive.has(chapter)).toBe(true);
  expect(archive.text('missing')).toBeNull();
  expect(archive.getSize('missing')).toBe(0);
  expect(archive.writable).toBe(true);
  expect(archive.replace(new Map())).toBe(archive.replace(new Map()));
});
it('keeps compressed records, comments and extra fields intact and drops superseded data', () => {
  const original = book({ [metadata]: encode('v1') });
  view(original).setUint16(original.length - 2, 4, true);
  const bytes = new Uint8Array([...original, ...encode('note')]);
  const archive = new EpubArchive(bytes);
  const saved = archive.replace(new Map([[metadata, encode('v2')]]));
  const reopened = new EpubArchive(saved);
  expect(reopened.text(metadata)).toBe('v2');
  expect(unzipSync(saved)[chapter]).toEqual(encode('é📚'));
  expect(saved.slice(0, record(original, metadata).local)).toEqual(
    original.slice(0, record(original, metadata).local),
  );
  expect(new TextDecoder().decode(saved)).toContain('untouched');
  expect(new TextDecoder().decode(saved.slice(-4))).toBe('note');
  expect(reopened.replace(new Map([[metadata, encode('v3')]]))).toHaveLength(saved.length);
  expect(unzipSync(reopened.replace(new Map([[metadata, null]])))[metadata]).toBeUndefined();
  expect(() => archive.replace(new Map([[opf, null]]))).toThrow();
});
it('compares bytes across compression changes, ignoring only the two mutable entries', () => {
  const source = new EpubArchive(book());
  const next = new EpubArchive(
    book({
      [chapter]: [encode('é📚'), { level: 0 }],
      [metadata]: encode('x'),
      'META-INF/annotations.json': encode('y'),
    }),
  );
  expect(source.samePublication(next)).toBe(true);
  expect(next.samePublication(source)).toBe(true);
  expect(source.samePublication(new EpubArchive(book({ [chapter]: encode('è📚') })))).toBe(false);
  expect(source.samePublication(new EpubArchive(book({ additional: encode('') })))).toBe(false);
});
it('checks CRC and caps actual expansion lazily even with a false size declaration', () => {
  const bytes = book();
  const { entry, local } = record(bytes, chapter);
  view(bytes).setUint32(local + 14, 0, true);
  view(bytes).setUint32(entry + 16, 0, true);
  const corrupt = new EpubArchive(bytes);
  expect(() => corrupt.read(chapter)).toThrow();
  const bomb = book();
  view(bomb).setUint32(local + 22, 5, true);
  view(bomb).setUint32(entry + 24, 5, true);
  const undersized = new EpubArchive(bomb);
  expect(() => undersized.read(chapter)).toThrow();
});
it.each([
  '../outside',
  'a//file',
  'a/./file',
  '/root',
  'a\\file',
  'a%2fb',
  'OPS/ГЛАВА.xhtml',
  '%2e%2e/file',
])('rejects unsafe or ambiguous name %s', (name) => {
  expect(() => new EpubArchive(book({ [name]: encode('') }))).toThrow();
});
it('rejects duplicate names and overlapping local records', () => {
  const bytes = book({ x: encode('a'), y: encode('b') });
  const { entry, local } = record(bytes, 'x');
  bytes[entry + 46] = 121;
  bytes[local + 30] = 121;
  expect(() => new EpubArchive(bytes)).toThrow();
  const overlapping = book();
  const location = record(overlapping, opf);
  for (const offset of [location.entry + 20, location.local + 18]) {
    view(overlapping).setUint32(offset, 200, true);
  }
  expect(() => new EpubArchive(overlapping)).toThrow();
});
it('rejects hostile lengths, unsupported compression, encrypted flags and inconsistent headers', () => {
  for (const [index, value] of [
    [24, 0x70000000],
    [10, 12],
    [8, 1],
    [42, 0],
    [20, 1],
  ] as const) {
    const bytes = book();
    const { entry, local } = record(bytes, chapter);
    view(bytes).setUint32(entry + index, value, true);
    if (index === 24) {
      view(bytes).setUint32(local + 22, value, true);
    }
    expect(() => new EpubArchive(bytes)).toThrow();
  }
});
it.each([
  new Uint8Array(),
  book().slice(0, -1),
  book({ mimetype: mime }),
  book({ mimetype: [encode('wrong'), { level: 0 }] }),
  book({ [container]: roots('') }),
  book({ [container]: encode('<!DOCTYPE container><container/>') }),
  book({ [container]: roots(rootfile.replace(opf, 'missing.opf')) }),
])('rejects invalid OCF or broken ZIP structures %#', (bytes) => {
  expect(() => new EpubArchive(bytes)).toThrow();
});
it.each([
  { [container]: roots(rootfile + rootfile) },
  { 'META-INF/signatures.xml': encode('signed') },
  { 'META-INF/rights.xml': encode('managed') },
])('blocks writes to signed, managed and multi-publication books %#', (data) => {
  const archive = new EpubArchive(book(data));
  expect(archive.writable).toBe(false);
  expect(() => archive.replace(new Map([[metadata, encode('x')]]))).toThrow();
});
const encryption = (algorithm: string, path: string) =>
  encode(
    `<encryption xmlns="${ns}" xmlns:e="http://www.w3.org/2001/04/xmlenc#"><e:EncryptedData><e:EncryptionMethod Algorithm="${algorithm}"/><e:CipherData><e:CipherReference URI="${path}"/></e:CipherData></e:EncryptedData></encryption>`,
  );
const font = 'OPS/f.otf';
const encrypted = 'META-INF/encryption.xml';
// eslint-disable-next-line sonarjs/no-clear-text-protocols -- OCF font obfuscation identifier, never fetched.
it.each(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'])(
  'preserves %s fonts and identifier',
  (method) => {
    const fontData = new Uint8Array([200, 123, 0, 45]);
    const archive = new EpubArchive(
      book({ [font]: fontData, [encrypted]: encryption(method, font) }),
    );
    const files = unzipSync(archive.replace(new Map([[metadata, encode('x')]])));
    expect(files[font]).toEqual(fontData);
    expect(files[opf]).toEqual(identifier);
    expect(files[encrypted]).toEqual(encryption(method, font));
  },
);
it('rejects DRM and inconsistent obfuscation records', () => {
  for (const data of [
    encryption('unknown', font),
    // eslint-disable-next-line sonarjs/no-clear-text-protocols -- OCF font obfuscation identifier, never fetched.
    encryption('http://www.idpf.org/2008/embedding', opf),
    encode('<encryption/>'),
  ]) {
    expect(() => new EpubArchive(book({ [font]: encode(''), [encrypted]: data }))).toThrow();
  }
});

it('supports numbered .dat files in the font directory despite generic OPF media types', () => {
  const path = 'fonts/00001.dat';
  const data = new Uint8Array([133, 212, 87, 1]);
  const manifest = encode(
    '<package><manifest><item href="fonts/00001.dat" media-type="chemical/x-mopac-input"/></manifest></package>',
  );
  const archive = new EpubArchive(
    book({
      [path]: data,
      [opf]: manifest,
      [encrypted]: encryption('http://ns.adobe.com/pdf/enc#RC', path),
    }),
  );
  const files = unzipSync(archive.replace(new Map([[metadata, encode('x')]])));
  expect(files[path]).toEqual(data);
  expect(files[opf]).toEqual(manifest);
});

it('opens a bounded ZIP64 central directory for reading only', () => {
  const bytes = book();
  const end = bytes.length - 22;
  const extended = new Uint8Array(bytes.length + 76);
  extended.set(bytes.subarray(0, end));
  extended.set(bytes.subarray(end), end + 76);
  const h = view(extended);
  h.setUint32(end, 0x06064b50, true);
  h.setBigUint64(end + 4, 44n, true);
  h.setBigUint64(end + 24, 4n, true);
  h.setBigUint64(end + 32, 4n, true);
  h.setBigUint64(end + 40, BigInt(end - central(bytes)), true);
  h.setBigUint64(end + 48, BigInt(central(bytes)), true);
  h.setUint32(end + 56, 0x07064b50, true);
  h.setBigUint64(end + 64, BigInt(end), true);
  h.setUint32(end + 72, 1, true);
  const archive = new EpubArchive(extended);
  expect(archive.text(chapter)).toBe('é📚');
  expect(archive.writable).toBe(false);
  h.setBigUint64(end + 40, 1n << 60n, true);
  expect(() => new EpubArchive(extended)).toThrow();
});

it('checks ZIP64 record sizes and rejects out-of-bounds extensions', () => {
  const extra = new Uint8Array(16);
  view(extra).setBigUint64(0, 6n, true);
  view(extra).setBigUint64(8, 6n, true);
  const bytes = book({ [chapter]: [encode('é📚'), { level: 0, extra: { 111: extra } }] });
  const { entry, local } = record(bytes, chapter);
  const h = view(bytes);
  h.setUint16(local + 30 + encode(chapter).length, 1, true);
  h.setUint16(entry + 46 + encode(chapter).length, 1, true);
  for (const offset of [local + 18, local + 22, entry + 20, entry + 24]) {
    h.setUint32(offset, 0xffffffff, true);
  }
  const archive = new EpubArchive(bytes);
  expect(archive.text(chapter)).toBe('é📚');
  expect(archive.writable).toBe(false);
  h.setUint16(entry + 46 + encode(chapter).length + 2, 500, true);
  expect(() => new EpubArchive(bytes)).toThrow();
});

it.each([true, false])(
  'checks and preserves streamed ZIP records with descriptor signature %s',
  (signed) => {
    const bytes = book();
    const { local } = record(bytes, chapter);
    const start = central(bytes);
    const descriptor = new Uint8Array(signed ? 16 : 12);
    if (signed) {
      view(descriptor).setUint32(0, 0x08074b50, true);
    }
    descriptor.set(bytes.subarray(local + 14, local + 26), descriptor.length - 12);
    const streamed = new Uint8Array([
      ...bytes.subarray(0, start),
      ...descriptor,
      ...bytes.subarray(start),
    ]);
    const h = view(streamed);
    h.setUint32(streamed.length - 6, start + descriptor.length, true);
    const { entry } = record(streamed, chapter);
    h.setUint16(entry + 8, 0x808, true);
    h.setUint16(local + 6, 0x808, true);
    streamed.fill(0, local + 14, local + 26);
    const archive = new EpubArchive(streamed);
    expect(archive.text(chapter)).toBe('é📚');
    expect(new EpubArchive(archive.replace(new Map([[metadata, encode('x')]]))).text(chapter)).toBe(
      'é📚',
    );
    streamed[start + descriptor.length - 1] = 1;
    expect(() => new EpubArchive(streamed)).toThrow();
  },
);

it('rejects a forged CRC when comparing distinct publications with the same declared metadata', () => {
  const bytes = book();
  const altered = book({ [chapter]: encode('è📚') });
  const { local, entry } = record(altered, chapter);
  const crc = view(bytes).getUint32(record(bytes, chapter).entry + 16, true);
  view(altered).setUint32(entry + 16, crc, true);
  view(altered).setUint32(local + 14, crc, true);
  expect(() => new EpubArchive(bytes).samePublication(new EpubArchive(altered))).toThrow();
});

it.each([
  'META-INF/METADATA.xml',
  'meta-inf/signatures.xml',
  'META-INF/annotations.json/',
  'OPS',
  'OPS/book.opf/sub',
])('rejects ambiguous reserved entries and file/directory conflicts %s', (name) => {
  expect(() => new EpubArchive(book({ [name]: encode('') }))).toThrow();
});
it('rejects local and central filename disagreement even if both entries are in bounds', () => {
  const bytes = book();
  bytes[record(bytes, chapter).local + 30] = 0;
  expect(() => new EpubArchive(bytes)).toThrow();
});
it('rejects an oversized aggregate before expanding any resources', () => {
  const names = Array.from({ length: 9 }, (_, i) => `image${i}`);
  const bytes = book(Object.fromEntries(names.map((name) => [name, encode('compressed')])));
  for (const name of names) {
    const { local, entry } = record(bytes, name);
    view(bytes).setUint32(local + 22, 67108864, true);
    view(bytes).setUint32(entry + 24, 67108864, true);
  }
  expect(() => new EpubArchive(bytes)).toThrow();
});

it.each([
  'a*',
  'b"',
  'c|',
  'd<',
  'e>',
  'A'.repeat(256),
  'é'.repeat(128),
  'a\uFDD0',
  'a\uE000',
  'a\uFFF1',
])('rejects disallowed OCF names %#', (name) => {
  expect(() => new EpubArchive(book({ [name]: encode('a') }))).toThrow();
});
it('rejects case-fold aliases and mixed-case paths to a single directory', () => {
  expect(() => new EpubArchive(book({ ß: encode('a'), SS: encode('b') }))).toThrow();
  expect(() => new EpubArchive(book({ 'ops/other': encode('a') }))).toThrow();
});
it('keeps explicit directories and Unicode aliases whose filenames match exactly', () => {
  const name = 'OPS/файл.otf';
  const file = encode(name);
  const extra = new Uint8Array(5 + file.length);
  extra[0] = 1;
  view(extra).setUint32(1, 0x00000000, true);
  extra.set(file, 5);
  const bytes = book({ 'OPS/': encode(''), [name]: [encode('font'), { extra: { 111: extra } }] });
  const h = view(bytes);
  const { local, entry } = record(bytes, name);
  const offsets = [local + 30 + file.length, entry + 46 + file.length];
  const crcOfName = book({ fontname: file });
  for (const offset of offsets) {
    h.setUint16(offset, 0x7075, true);
    h.setUint32(
      offset + 5,
      view(crcOfName).getUint32(record(crcOfName, 'fontname').entry + 16, true),
      true,
    );
  }
  expect(new EpubArchive(bytes).text(name)).toBe('font');
  bytes[local + 30 + file.length + 9] = 0;
  expect(() => new EpubArchive(bytes)).toThrow();
});
it('rejects non-OCF extraction versions, symlinks and unlisted media types', () => {
  const bytes = book();
  const { local, entry } = record(bytes, chapter);
  view(bytes).setUint16(local + 4, 63, true);
  expect(() => new EpubArchive(bytes)).toThrow();
  const symlink = book();
  view(symlink).setUint16(entry + 40, 0xa1ff, true);
  expect(() => new EpubArchive(symlink)).toThrow();
  expect(
    () =>
      new EpubArchive(
        book({
          [container]: roots(rootfile.replace('application/oebps-package+xml', 'text/plain')),
        }),
      ),
  ).toThrow();
});
it('rejects active XML instructions in OCF metadata', () => {
  const input = encode(
    `<?xml-stylesheet href="https://invalid.example/"?>${new TextDecoder().decode(
      roots(rootfile),
    )}`,
  );
  expect(() => new EpubArchive(book({ [container]: input }))).toThrow();
});
it('handles multi-block binary files without unbounded deflate expansion', () => {
  const bytes = new Uint8Array(300000);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = (i * i) >>> 5;
  }
  const stored = book({ 'image.bin': bytes });
  const archive = new EpubArchive(stored);
  expect(archive.read('image.bin')?.slice(100000, 100010)).toEqual(bytes.slice(100000, 100010));
  const { entry, local } = record(stored, 'image.bin');
  view(stored).setUint32(local + 22, 10, true);
  view(stored).setUint32(entry + 24, 10, true);
  const understated = new EpubArchive(stored);
  expect(() => understated.read('image.bin')).toThrow();
});
it('accepts relative OCF paths and rejects duplicate names after case folding', () => {
  expect(
    new EpubArchive(book({ [container]: roots(rootfile.replace('OPS/', './OPS/')) })).writable,
  ).toBe(true);
  expect(
    () => new EpubArchive(book({ 'STRAẞE.xhtml': encode('a'), 'STRASSE.xhtml': encode('b') })),
  ).toThrow();
});
it('checks total expanded size again when adding metadata', () => {
  const names = Array.from({ length: 8 }, (_, i) => `data${String(i)}`);
  const bytes = book(Object.fromEntries(names.map((name) => [name, encode('compressed')])));
  for (const name of names) {
    const { local, entry } = record(bytes, name);
    view(bytes).setUint32(local + 22, 67108608, true);
    view(bytes).setUint32(entry + 24, 67108608, true);
  }
  const archive = new EpubArchive(bytes);
  expect(() => archive.replace(new Map([[metadata, new Uint8Array(2048)]]))).toThrow();
});
