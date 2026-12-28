import { expect, it, vi } from 'vitest';
import { openMobi } from './mobi-book.js';
import { mobiFixture, palmDatabase } from './mobi-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';
import { point, textRange } from './publication.js';

const encode = (value: string) => new TextEncoder().encode(value);
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// One control byte per entry. Tag 6 stores offset and length, encoded as
// variable-width integers with the high bit set on the last byte.
function index(tags: number[], rows: number[][]) {
  const head = new Uint8Array(56 + 12 + tags.length);
  head.set(encode('INDX'));
  const fields = view(head);
  fields.setUint32(4, 56);
  fields.setUint32(24, 1);
  fields.setUint32(28, 65001);
  head.set(encode('TAGX'), 56);
  fields.setUint32(60, 12 + tags.length);
  fields.setUint32(64, 1);
  head.set(tags, 68);
  const data = new Uint8Array(56 + rows.flat().length + 4 + rows.length * 2);
  data.set(encode('INDX'));
  const table = data.length - 4 - rows.length * 2;
  view(data).setUint32(20, table);
  view(data).setUint32(24, rows.length);
  data.set(encode('IDXT'), table);
  let cursor = 56;
  for (const [i, row] of rows.entries()) {
    view(data).setUint16(table + 4 + 2 * i, cursor);
    data.set(row, cursor);
    cursor += row.length;
  }
  return [head, data];
}

function header(type: number, value: number) {
  const base = mobiFixture('test');
  const bytes = new Uint8Array(320);
  bytes.set(base.slice(view(base).getUint32(78), view(base).getUint32(86)));
  const fields = view(bytes);
  fields.setUint32(128, 64);
  fields.setUint32(84, 296);
  fields.setUint32(88, 0);
  bytes.set(encode('EXTH'), 272);
  fields.setUint32(276, 24);
  fields.setUint32(280, 1);
  fields.setUint32(284, type);
  fields.setUint32(288, 12);
  fields.setUint32(292, value);
  return bytes;
}
const href = 'kindle:pos:fid:0000:off:0000000000';
function kf8(combo: boolean, fixed = false, link = href) {
  const prefix = '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body>';
  const skeleton = encode(`${prefix}</body></html>`);
  const fragment = encode(
    `<p aid="target">🌙<a href="${link}">Go</a><img src="kindle:embed:1"/></p>`,
  );
  const text = Uint8Array.of(...skeleton, ...fragment);
  const active = fixed ? header(122, 0x74727565) : header(125, 1);
  const fields = view(active);
  fields.setUint32(4, text.length);
  fields.setUint32(36, 8);
  fields.setUint32(108, 6);
  fields.setUint32(192, 0xffffffff);
  fields.setUint32(248, 2);
  fields.setUint32(252, 4);
  const legacy = header(121, 3);
  view(legacy).setUint32(108, 9);
  const skel = index(
    [1, 1, 1, 0, 6, 2, 2, 0],
    [
      [1, 48, 3, 128, 128, 128],
      [1, 49, 3, 129, 128, 128 + skeleton.length],
    ],
  );
  const frag = index(
    [2, 1, 1, 0, 4, 1, 2, 0, 6, 2, 4, 0],
    [[2, ...encode(String(prefix.length)), 7, 128, 128, 128, 128 + fragment.length]],
  );
  return new MobiSource(
    palmDatabase([
      ...(combo ? [legacy, encode('test'), encode('BOUNDARY')] : []),
      active,
      text,
      ...frag,
      ...skel,
      Uint8Array.of(137, 80, 78, 71),
      Uint8Array.of(233, 142, 13, 10),
    ]),
  );
}
it.each([true, false])(
  'keeps native KF8 skeleton ordinals, resolves async aid links and embedded images after saving (combo %s)',
  async (combo) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover');
    const source = kf8(combo);
    const book = await openMobi(source);
    expect(book.sections).toHaveLength(1);
    const entry = book.sections[0];
    if (entry === undefined) throw new Error('Missing KF8 section');
    expect(entry.id).toBe('skel:1');
    const doc = await entry.createDocument();
    expect(doc.querySelector('img')?.src).toBe('blob:cover');
    expect(doc.body.textContent).toBe('🌙Go');
    const target = book.resolveHref(href);
    expect(target?.index).toBe(0);
    if (typeof target?.anchor !== 'function') throw new Error('Missing anchor');
    expect(target.anchor(doc)).toBe(doc.querySelector('p'));
    const position = point(book, 0, textRange(doc, 1, 2));
    const copy = new MobiSource(source.write(position, []));
    expect(copy.samePublication(source)).toBe(true);
    const reopened = await openMobi(copy);
    expect(reopened.resolveHref(copy.state.position ?? '')).toMatchObject({ index: 0 });
    reopened.destroy();
    book.destroy();
  },
);
it('refuses fixed layout KF8', async () => {
  await expect(openMobi(kf8(false, true))).rejects.toThrow(/Fixed-layout/u);
});
it('opens and resolves a KF8 link with uppercase FID and OFF tokens', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover');
  const book = await openMobi(kf8(false, false, 'kindle:pos:FID:0000:OFF:0000000000'));
  const doc = await book.sections[0]?.createDocument();
  const link = doc?.querySelector('a')?.getAttribute('data-book-href');
  expect(book.resolveHref(link ?? '')).toMatchObject({ index: 0 });
  book.destroy();
});
