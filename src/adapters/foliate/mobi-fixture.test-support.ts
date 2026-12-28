const encoder = new TextEncoder();
const title = encoder.encode('Test publication');

export function palmDatabase(records: Uint8Array[]): Uint8Array {
  let offset = 78 + 8 * records.length + 2;
  const bytes = new Uint8Array(records.reduce((size, record) => size + record.length, offset));
  const view = new DataView(bytes.buffer);
  bytes.set(title);
  bytes.set(encoder.encode('BOOKMOBI'), 60);
  view.setUint16(76, records.length);
  for (const [index, record] of records.entries()) {
    view.setUint32(78 + 8 * index, offset);
    view.setUint32(82 + 8 * index, index + 1);
    bytes.set(record, offset);
    offset += record.length;
  }
  return bytes;
}

function mobiHeader(length: number, count: number, image: boolean): Uint8Array {
  const header = new Uint8Array(292);
  const view = new DataView(header.buffer);
  view.setUint16(0, 1);
  view.setUint32(4, length);
  view.setUint16(8, count);
  view.setUint16(10, 4096);
  header.set(encoder.encode('MOBI'), 16);
  view.setUint32(20, 256);
  view.setUint32(24, 2);
  view.setUint32(28, 65001);
  view.setUint32(32, 1);
  view.setUint32(36, 6);
  header.fill(0xff, 40, 80);
  view.setUint32(80, count + 1);
  view.setUint32(84, 272);
  view.setUint32(88, title.length);
  view.setUint32(92, 1033);
  view.setUint32(104, 6);
  view.setUint32(108, image ? count + 1 : 0xffffffff);
  header.fill(0xff, 164, 176);
  view.setUint16(192, 1);
  view.setUint16(194, image ? count + 1 : count);
  view.setUint32(196, 1);
  view.setUint32(200, 0xffffffff);
  view.setUint32(208, 0xffffffff);
  header.fill(0xff, 244, 268);
  header.set(title, 272);
  return header;
}

// MOBI6 with uncompressed UTF-8 text. filepos is a byte offset in the supplied HTML.
export function mobiFixture(html: string, image?: Uint8Array): Uint8Array {
  const text = encoder.encode(html);
  const records = [];
  for (let i = 0; i < text.length; i += 4096) {
    records.push(text.subarray(i, i + 4096));
  }
  const header = mobiHeader(text.length, records.length, image !== undefined);
  if (image !== undefined) {
    records.push(image);
  }
  return palmDatabase([header, ...records, Uint8Array.of(0xe9, 0x8e, 0x0d, 0x0a)]);
}
