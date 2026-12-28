import { mobiFixture, palmDatabase } from './mobi-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const view = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// One control byte per entry. Tag 6 stores offset and length, encoded as
// variable-width integers with the high bit set on the last byte.
function index(tags: number[], rows: number[][]): Uint8Array[] {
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

function header(type: number, value: number): Uint8Array {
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

function variable(value: number): number[] {
  const bytes = [128 + (value % 128)];
  for (let n = Math.floor(value / 128); n > 0; n = Math.floor(n / 128)) bytes.unshift(n % 128);
  return bytes;
}

export function kf8Fixture(chapters: string[], combo = false, fixed = false): MobiSource {
  const prefix = '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body>';
  const skeleton = encode(`${prefix}</body></html>`);
  // The empty skeleton at ordinal zero simulates a skipped spine entry.
  const skeletonRows = [[1, 48, 3, 128, 128, 128]];
  const fragmentRows = [];
  const data = [];
  for (const [fid, body] of chapters.entries()) {
    const fragment = encode(body);
    const insertion = encode(String(data.length + prefix.length));
    const id = encode(String(fid + 1));
    skeletonRows.push([
      id.length,
      ...id,
      3,
      129,
      ...variable(data.length),
      ...variable(skeleton.length),
    ]);
    fragmentRows.push([
      insertion.length,
      ...insertion,
      7,
      128,
      ...variable(fid),
      128,
      ...variable(fragment.length),
    ]);
    data.push(...skeleton, ...fragment);
  }
  const text = Uint8Array.from(data);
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
  const skel = index([1, 1, 1, 0, 6, 2, 2, 0], skeletonRows);
  const frag = index([2, 1, 1, 0, 4, 1, 2, 0, 6, 2, 4, 0], fragmentRows);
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
