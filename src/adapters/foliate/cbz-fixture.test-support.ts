import { deflateSync, strToU8 } from 'fflate';
import { checksum } from './crc32.js';

interface Item {
  name: string | Uint8Array;
  data?: Uint8Array;
  deflate?: boolean;
  flags?: number;
  extra?: Uint8Array;
  localExtra?: Uint8Array;
  comment?: string;
  size?: number;
  crc?: number;
  mode?: number;
  attributes?: number;
}

export const comicImage = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ),
  (c) => c.charCodeAt(0),
);

function localRecord(item: Item, name: Uint8Array): { local: Uint8Array; pos: number } {
  const data = item.data ?? comicImage;
  const method = item.deflate === true ? 8 : 0;
  const compressed = method === 8 ? deflateSync(data) : data;
  const fields = item.localExtra ?? new Uint8Array();
  const flags = item.flags ?? 0x800;
  const descriptor = (flags & 8) === 8;
  const local = new Uint8Array(
    30 + name.length + fields.length + compressed.length + Number(descriptor) * 16,
  );
  const l = new DataView(local.buffer);
  l.setUint32(0, 0x04034b50, true);
  l.setUint16(4, 20, true);
  l.setUint16(6, flags, true);
  l.setUint16(8, method, true);
  l.setUint16(26, name.length, true);
  l.setUint16(28, fields.length, true);
  local.set(name, 30);
  local.set(fields, 30 + name.length);
  local.set(compressed, 30 + name.length + fields.length);
  const pos = descriptor ? local.length - 12 : 14;
  if (descriptor) l.setUint32(pos - 4, 0x08074b50, true);
  l.setUint32(pos, item.crc ?? checksum(data), true);
  l.setUint32(pos + 4, compressed.length, true);
  l.setUint32(pos + 8, item.size ?? data.length, true);
  return { local, pos };
}

function record(item: Item, offset: number): { local: Uint8Array; central: Uint8Array } {
  const name = typeof item.name === 'string' ? strToU8(item.name) : item.name;
  const { local, pos } = localRecord(item, name);
  const extra = item.extra ?? new Uint8Array();
  const comment = strToU8(item.comment ?? '');
  const central = new Uint8Array(46 + name.length + extra.length + comment.length);
  const c = new DataView(central.buffer);
  c.setUint32(0, 0x02014b50, true);
  c.setUint16(4, 0x314, true);
  central.set(local.subarray(4, 28), 6);
  central.set(local.subarray(pos, pos + 12), 16);
  c.setUint16(30, extra.length, true);
  c.setUint16(32, comment.length, true);
  c.setUint16(38, item.attributes ?? 0, true);
  c.setUint16(40, item.mode ?? 0, true);
  c.setUint32(42, offset, true);
  central.set(name, 46);
  central.set(extra, 46 + name.length);
  central.set(comment, 46 + name.length + extra.length);
  return { local, central };
}

// Always reverse the directory. Physical order must stay independent of page order.
export function comicZip(
  items: Item[] = [{ name: '2.png' }, { name: '1.png' }],
  comment = '',
): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let length = 0;
  let size = 0;
  for (const item of items) {
    const { local, central } = record(item, length);
    locals.push(local);
    directory.unshift(central);
    length += local.length;
    size += central.length;
  }
  const note = strToU8(comment);
  const zip = new Uint8Array(length + size + 22 + note.length);
  let p = 0;
  for (const part of [...locals, ...directory]) {
    zip.set(part, p);
    p += part.length;
  }
  const v = new DataView(zip.buffer, p);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, items.length, true);
  v.setUint16(10, items.length, true);
  v.setUint32(12, size, true);
  v.setUint32(16, length, true);
  v.setUint16(20, note.length, true);
  zip.set(note, p + 22);
  return zip;
}
