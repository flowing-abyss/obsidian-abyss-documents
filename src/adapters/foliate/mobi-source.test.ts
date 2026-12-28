import { describe, expect, it } from 'vitest';
import { mobiFixture, palmDatabase } from './mobi-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';

const magic = 'urn:abyss-documents:reader\0';
const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));
const eof = Uint8Array.of(0xe9, 0x8e, 13, 10);
const mark = {
  id: 'aaaabbbb-cccc-dddd-eeee-111122223333',
  source: 'filepos:0',
  start: 0,
  end: 2,
  exact: 'Я🌱',
  prefix: '',
  suffix: ' останусь',
  created: '2026-12-27T18:21:15.000Z',
  color: '#b0Fa09',
  comment: 'Заметка 👋 <&>',
};
const position = 'mobi:Здесь 🌿';
const state = { version: 1, position, marks: [mark] };
const payload = utf8(magic + JSON.stringify(state));
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const start = (bytes: Uint8Array, index: number) => view(bytes).getUint32(78 + 8 * index);
function record(bytes: Uint8Array, index: number) {
  const end = index + 1 === view(bytes).getUint16(76) ? bytes.length : start(bytes, index + 1);
  return bytes.subarray(start(bytes, index), end);
}

// Independent of the writer. Undo just the inserted eight bytes and the payload.
function strip(bytes: Uint8Array, index: number) {
  const entry = 78 + 8 * index;
  const length = record(bytes, index).length;
  const output = Uint8Array.of(
    ...bytes.subarray(0, entry),
    ...bytes.subarray(entry + 8, start(bytes, index)),
    ...bytes.subarray(start(bytes, index) + length),
  );
  const directory = view(output);
  const count = directory.getUint16(76) - 1;
  directory.setUint16(76, count);
  for (let i = 0; i < count; i++) {
    directory.setUint32(78 + i * 8, start(output, i) - 8 - (i < index ? 0 : length));
  }
  return output;
}

const text = '<p>Я🌱 останусь</p>';
const header = () => record(mobiFixture(text), 0);
const writable = { positionWritable: true, marksWritable: true };

function expectProtected(bytes: Uint8Array) {
  const source = new MobiSource(bytes);
  expect(source.state).toEqual({
    position: null,
    marks: [],
    positionWritable: false,
    marksWritable: false,
  });
  expect(() => source.write(position, [mark])).toThrow();
  expect(() => source.write(null, [])).toThrow();
}

describe('MOBI embedded reader state', () => {
  it.each([true, false])(
    'keeps the original directory, foreign data and terminal record (EOF %s)',
    (terminal) => {
      const records = [header(), utf8(text), utf8('CMET:compiler'), utf8('Reader data')];
      if (terminal) {
        records.push(eof);
      }
      const original = palmDatabase(records);
      original.set([23, 45], start(original, 0) - 2);
      view(original).setUint32(82, 0x41ab0000);
      const bytes = Uint8Array.of(9, ...original, 0).subarray(1, -1);
      const source = new MobiSource(bytes);
      expect(source.state).toEqual({ position: null, marks: [], ...writable });
      const saved = source.write(position, [mark]);
      expect(bytes).toEqual(original);
      expect(view(saved).getUint16(76)).toBe(records.length + 1);
      expect(view(saved).getUint32(82 + 4 * 8)).toBe(0xab0001);
      expect(record(saved, 4)).toEqual(payload);
      if (terminal) {
        expect(record(saved, 5)).toEqual(eof);
      }
      expect(strip(saved, 4)).toEqual(original);
      const copy = new MobiSource(saved);
      expect(copy.state).toEqual({ position, marks: [mark], ...writable });
      expect(copy.samePublication(source)).toBe(true);
      expect(source.samePublication(copy)).toBe(true);
      const edited = { ...mark, comment: 'Редакция' };
      const replaced = copy.write(null, [edited]);
      expect(strip(replaced, 4)).toEqual(original);
      const reopened = new MobiSource(replaced);
      expect(reopened.state).toEqual({ position: null, marks: [edited], ...writable });
      expect(reopened.samePublication(copy)).toBe(true);
      expect(new MobiSource(reopened.write(position, [])).state.marks).toEqual([]);
      expect(reopened.write(null, [])).toEqual(original);
    },
  );

  it('detects equal-length changes to the header, record IDs, attributes, gap, text, image and EOF', () => {
    const html = 'a'.repeat(4095) + text;
    const bytes = mobiFixture(html, Uint8Array.of(1, 2, 3));
    const source = new MobiSource(bytes);
    const saved = source.write(position, []);
    expect(strip(saved, 4)).toEqual(bytes);
    const first = start(saved, 0);
    for (const index of [
      0,
      68,
      82,
      85,
      first - 1,
      first + 32,
      start(saved, 2),
      start(saved, 3),
      saved.length - 1,
    ]) {
      const changed = saved.slice();
      changed[index] = view(saved).getUint8(index) ^ 1;
      expect(source.samePublication(new MobiSource(changed))).toBe(false);
    }
    expect(source.samePublication(new MobiSource(mobiFixture(html)))).toBe(false);
  });

  it('never treats a declared text or image record as state, including EOF-like content', () => {
    const saved = new MobiSource(mobiFixture(text)).write(position, []);
    const asText = saved.slice();
    view(record(asText, 0)).setUint16(8, 2);
    expectProtected(asText);
    const asImage = saved.slice();
    view(record(asImage, 0)).setUint32(108, 2);
    expectProtected(asImage);
    const asContent = saved.slice();
    view(record(asContent, 0)).setUint16(194, 2);
    expectProtected(asContent);
    expectProtected(mobiFixture(text, payload));
    expectProtected(palmDatabase([header(), eof]));
    expectProtected(mobiFixture(text, payload.subarray(0, 30)));
  });

  it('never replaces duplicate, displaced or reattributed records', () => {
    expectProtected(palmDatabase([header(), utf8(text), payload, payload, eof]));
    expectProtected(palmDatabase([header(), utf8(text), payload, utf8('other'), eof]));
    const afterEnd = palmDatabase([header(), utf8(text), eof, payload]);
    view(afterEnd).setUint32(82 + 8 * 3, 0xab0000);
    expectProtected(afterEnd);
    const moved = new MobiSource(mobiFixture(text)).write(position, []);
    moved[82 + 8 * 2] = 0x40;
    expectProtected(moved);
  });

  it.each([
    utf8(magic.slice(0, -1)),
    utf8(magic.replace('\0', ':2')),
    utf8(magic),
    utf8(`${magic}{`),
    Uint8Array.of(...utf8(magic), 0xff),
    utf8(magic + JSON.stringify({ ...state, version: 2 })),
    utf8(magic + JSON.stringify({ ...state, marks: [mark, mark] })),
    utf8(`${magic}{"version":2,"version":1,"position":null,"marks":[]}`),
  ])('keeps unsupported or malformed metadata read-only %#', (bad) => {
    const bytes = palmDatabase([header(), utf8(text), bad, eof]);
    view(bytes).setUint32(82 + 8 * 2, 0xab0000);
    expectProtected(bytes);
  });

  it('bounds state and rejects invalid pending marks', () => {
    const source = new MobiSource(mobiFixture(text));
    expect(() => source.write(null, [mark, mark])).toThrow();
    expect(() => source.write('', [])).toThrow();
    expect(() => source.write('я'.repeat(8 * 1024 * 1024), [])).toThrow();
    const large = new Uint8Array(16 * 1024 * 1024 + 128);
    large.set(payload);
    const bytes = palmDatabase([header(), utf8(text), large]);
    view(bytes).setUint32(82 + 8 * 2, 0xab0000);
    expectProtected(bytes);
  });

  it('refuses to overflow the record count', () => {
    const padding = Array<Uint8Array>(65533).fill(Uint8Array.of(1));
    expectProtected(palmDatabase([header(), utf8(text), ...padding]));
  });

  it.each([32, 52, 56, 72])('refuses to move Palm-specific data at %i', (field) => {
    const bytes = mobiFixture(text);
    view(bytes).setUint16(field, 2);
    expectProtected(bytes);
  });
});

function combo() {
  const first = new Uint8Array(316);
  first.set(header().subarray(0, 272));
  const fields = view(first);
  fields.setUint32(84, 296);
  fields.setUint32(128, 0x40);
  first.set(utf8('EXTH'), 272);
  fields.setUint32(276, 24);
  fields.setUint32(280, 1);
  fields.setUint32(284, 121);
  fields.setUint32(288, 12);
  fields.setUint32(292, 3);
  first.set(utf8('Test publication'), 296);
  const second = header();
  view(second).setUint32(36, 8);
  return palmDatabase([first, utf8(text), utf8('BOUNDARY'), second, utf8(text), eof]);
}

describe('PalmDB and MOBI headers', () => {
  it('opens a CP1252 legacy header and follows the KF8 EXTH boundary for saves', () => {
    const bytes = combo();
    view(record(bytes, 0)).setUint32(28, 1252);
    const source = new MobiSource(bytes);
    expect(new MobiSource(source.write(position, [])).state.position).toBe(position);
  });

  it('respects resource counts even without the optional last-content field', () => {
    const bytes = combo();
    const fields = view(record(bytes, 0));
    fields.setUint16(194, 0xffff);
    fields.setUint32(108, 2);
    fields.setUint32(284, 125);
    fields.setUint32(292, 3);
    const saved = new MobiSource(bytes).write(position, []);
    expect(new MobiSource(saved).state.position).toBe(position);
    view(record(saved, 0)).setUint32(292, 4);
    expectProtected(saved);
  });

  it.each([201, 202])('protects EXTH %i at the insertion or replacement index', (type) => {
    const bytes = combo();
    const fields = view(record(bytes, 0));
    fields.setUint32(108, 2);
    fields.setUint16(194, 4);
    fields.setUint32(284, type);
    fields.setUint32(292, 2);
    const saved = new MobiSource(bytes).write(position, []);
    expect(new MobiSource(saved).state.position).toBe(position);
    for (const book of [bytes, saved]) {
      // Resource 2 + offset 3 points to record 5 even when last-content says 4.
      const metadata = view(record(book, 0));
      metadata.setUint32(292, 3);
      expectProtected(book);
      metadata.setUint16(194, 0xffff);
      expectProtected(book);
    }
  });

  it('uses the original resource base for a KF8 thumbnail in a combo book', () => {
    const bytes = combo();
    const original = record(bytes, 0);
    view(original).setUint32(108, 2);
    view(original).setUint16(194, 2);
    const kf8 = original.slice();
    view(kf8).setUint32(36, 8);
    view(kf8).setUint32(108, 0xffffffff);
    view(kf8).setUint32(284, 202);
    expectProtected(palmDatabase([original, utf8(text), utf8('BOUNDARY'), kf8, utf8(text), eof]));
  });

  it('declines writes when image bounds are missing or inconsistent', () => {
    const bytes = combo();
    const fields = view(record(bytes, 0));
    fields.setUint32(284, 201);
    expectProtected(bytes);
    fields.setUint32(292, 0xffffffff);
    expect(new MobiSource(bytes).state).toMatchObject(writable);
    fields.setUint32(108, 2);
    fields.setUint16(194, 0xffff);
    expectProtected(bytes);
    fields.setUint32(108, 1);
    expectProtected(bytes);
  });

  it('preserves unrelated EXTH metadata without treating it as a boundary', () => {
    const bytes = combo();
    view(record(bytes, 0)).setUint32(284, 100);
    const saved = new MobiSource(bytes).write(position, []);
    expect(strip(saved, 5)).toEqual(bytes);
  });

  it.each([0, 3])('rejects encrypted or unknown text encoding at header %i', (index) => {
    const bytes = combo();
    const fields = view(record(bytes, index));
    fields.setUint16(12, 1);
    expect(() => new MobiSource(bytes)).toThrow();
    fields.setUint16(12, 0);
    fields.setUint32(28, 99999);
    expect(() => new MobiSource(bytes)).toThrow();
  });

  it.each([
    [60, 0],
    [78, 80],
    [86, 0xffffffff],
    [94, 1],
  ])('rejects invalid database signature or offsets at %i', (offset, value) => {
    const bytes = mobiFixture(text);
    view(bytes).setUint32(offset, value);
    expect(() => new MobiSource(bytes)).toThrow();
  });

  it.each([
    [16, 0],
    [20, 0xffffffff],
    [272, 0],
    [276, 1000],
    [280, 0xffffffff],
    [288, 4],
    [292, 99],
  ])('rejects malformed or out-of-range MOBI/EXTH fields at %i', (offset, value) => {
    const bytes = combo();
    view(record(bytes, 0)).setUint32(offset, value);
    expect(() => new MobiSource(bytes)).toThrow();
  });

  it('rejects truncated headers and text extending past the directory', () => {
    expect(() => new MobiSource(new Uint8Array(70))).toThrow();
    expect(() => new MobiSource(palmDatabase([header().subarray(0, 32)]))).toThrow();
    const bytes = mobiFixture(text);
    view(record(bytes, 0)).setUint16(8, 4);
    expect(() => new MobiSource(bytes)).toThrow();
  });
});

it('replaces one compact locator, even across adding and removing marks', () => {
  const original = mobiFixture(text);
  let bytes = original;
  for (let i = 0; i < 100; i++) {
    const address = `mobi:1:f0:${String(i)}:123456ab`;
    bytes = new MobiSource(bytes).write(address, []);
    expect(record(bytes, 2)).toEqual(utf8(magic + address));
    expect(bytes).toHaveLength(original.length + 8 + magic.length + address.length);
    const copy = new MobiSource(bytes);
    expect(copy.state).toEqual({ position: address, marks: [], ...writable });
    const marked = new MobiSource(copy.write(address, [mark]));
    expect(marked.state).toEqual({ position: address, marks: [mark], ...writable });
    expect(marked.write(address, [])).toEqual(bytes);
  }
  expect(new MobiSource(bytes).write(null, [])).toEqual(original);
});

it.each([
  '2:f0:0:123456ab',
  '1:f01:2:123456ab',
  '1:s1:1:123456ab:top',
  '1:f1:0:123456ab:0',
  '1:s1:0:123456aZ',
])('protects malformed or unknown compact positions (%s)', (suffix) => {
  const bytes = new MobiSource(mobiFixture(text)).write('mobi:1:f0:0:123456ab', []);
  const raw = palmDatabase([header(), utf8(text), utf8(`${magic}mobi:${suffix}`), eof]);
  view(raw).setUint32(82 + 2 * 8, view(bytes).getUint32(82 + 2 * 8));
  expectProtected(raw);
});
