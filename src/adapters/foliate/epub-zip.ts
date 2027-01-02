import { Inflate } from 'fflate';
import { checksum } from './crc32.js';

const MiB = 1024 * 1024;
const maxBytes = 512 * MiB;
const maxEntries = 16384;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function check(valid: boolean): asserts valid {
  if (!valid) {
    throw new Error('Invalid or unsupported EPUB archive.');
  }
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

class Header {
  readonly view: DataView;
  constructor(bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u16(offset: number): number {
    return this.view.getUint16(offset, true);
  }
  u32(offset: number): number {
    return this.view.getUint32(offset, true);
  }
  u64(offset: number): number {
    const n = Number(this.view.getBigUint64(offset, true));
    check(Number.isSafeInteger(n));
    return n;
  }
}

type ZipPolicy = 'epub' | 'cbz' | 'docx';

export interface Entry {
  rawName: Uint8Array;
  legacyName: string;
  hidden: boolean;
  extra: Uint8Array;
  localExtra: Uint8Array;
  name: string;
  offset: number;
  size: number;
  crc: number;
  method: number;
  data: Uint8Array;
  local: Uint8Array;
  central: Uint8Array;
  zip64: boolean;
}
interface Directory {
  offset: number;
  count: number;
  end: number;
  trailer: number;
  zip64: boolean;
}

function endRecord(h: Header): number {
  const min = Math.max(0, h.view.byteLength - 22 - 65535);
  for (let i = h.view.byteLength - 22; i >= min; i--) {
    if (h.u32(i) === 0x06054b50 && i + 22 + h.u16(i + 20) === h.view.byteLength) {
      return i;
    }
  }
  throw new Error('Missing EPUB ZIP directory.');
}

function directory(h: Header): Directory {
  const trailer = endRecord(h);
  check(h.u32(trailer + 4) === 0 && h.u16(trailer + 8) === h.u16(trailer + 10));
  if (trailer >= 20 && h.u32(trailer - 20) === 0x07064b50) {
    const end = h.u64(trailer - 12);
    check(h.u32(trailer - 16) === 0 && h.u32(trailer - 4) === 1);
    check(h.u32(end) === 0x06064b50 && end + 12 + h.u64(end + 4) === trailer - 20);
    check(h.u64(end + 16) === 0 && h.u64(end + 24) === h.u64(end + 32));
    const offset = h.u64(end + 48);
    check(offset + h.u64(end + 40) === end);
    return { offset, count: h.u64(end + 32), end, trailer, zip64: true };
  }
  const offset = h.u32(trailer + 16);
  check(offset + h.u32(trailer + 12) === trailer);
  return { offset, count: h.u16(trailer + 10), end: trailer, trailer, zip64: false };
}

interface Fields {
  extended: Header | null;
  unicode: Uint8Array | null;
}

function extra(bytes: Uint8Array, filename: Uint8Array, policy: ZipPolicy): Fields {
  const h = new Header(bytes);
  const fields: Fields = { extended: null, unicode: null };
  for (let p = 0; p < bytes.length;) {
    const type = h.u16(p);
    const size = h.u16(p + 2);
    const end = p + 4 + size;
    check(end <= bytes.length);
    if (type === 0x7075) {
      check(size >= 5 && bytes[p + 4] === 1 && h.u32(p + 5) === checksum(filename));
      const unicode = bytes.subarray(p + 9, end);
      check(policy === 'epub' ? equalBytes(unicode, filename) : fields.unicode === null);
      fields.unicode = unicode;
    }
    if (type === 1) {
      check(fields.extended === null);
      fields.extended = new Header(bytes.subarray(p + 4, end));
    }
    p = end;
  }
  return fields;
}

// The original ZIP encoding is CP437. TextDecoder doesn't implement it.
const cp437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function zipNames(
  filename: Uint8Array,
  fields: [Fields, Fields],
  flags: number,
  policy: ZipPolicy,
): { name: string; legacyName: string } {
  const utf8 = (flags & 0x800) !== 0 || policy === 'epub';
  if (policy !== 'epub') check(filename.length <= 4096);
  const legacyName = utf8
    ? decoder.decode(filename)
    : Array.from(filename, (b) => (b < 128 ? String.fromCharCode(b) : cp437.charAt(b - 128))).join(
        '',
      );
  const [central, local] = fields;
  const unicode = central.unicode ?? local.unicode;
  if (central.unicode !== null && local.unicode !== null)
    check(equalBytes(central.unicode, local.unicode));
  if (utf8) check(unicode === null || equalBytes(unicode, filename));
  const name = unicode === null ? legacyName : decoder.decode(unicode);
  check(name.endsWith('/') === legacyName.endsWith('/'));
  return { name, legacyName };
}

function sizes(
  h: Header,
  p: number,
  extended: Header | null,
): { size: number; packed: number; offset: number } {
  let next = 0;
  function unpack(value: number): number {
    if (value !== 0xffffffff) {
      return value;
    }
    check(extended !== null);
    const n = extended.u64(next);
    next += 8;
    return n;
  }
  return {
    size: unpack(h.u32(p + 24)),
    packed: unpack(h.u32(p + 20)),
    offset: unpack(h.u32(p + 42)),
  };
}

function descriptor(h: Header, start: number, entry: Entry): number {
  const p = h.u32(start) === 0x08074b50 ? start + 4 : start;
  check(h.u32(p) === entry.crc);
  if (entry.zip64) {
    check(h.u64(p + 4) === entry.data.length && h.u64(p + 12) === entry.size);
    return p + 20;
  }
  check(h.u32(p + 4) === entry.data.length && h.u32(p + 8) === entry.size);
  return p + 12;
}

function localEnd(h: Header, entry: Entry, extended: Header | null, flags: number): number {
  const { offset, crc, size, data } = entry;
  const end = data.byteOffset - h.view.byteOffset + data.length;
  if ((flags & 8) !== 0) {
    return descriptor(h, end, entry);
  }
  check(h.u32(offset + 14) === crc);
  const packed = h.u32(offset + 18);
  const raw = h.u32(offset + 22);
  const packedOffset = raw === 0xffffffff ? 8 : 0;
  check((raw === 0xffffffff ? extended?.u64(0) : raw) === size);
  check((packed === 0xffffffff ? extended?.u64(packedOffset) : packed) === data.length);
  return end;
}

function checkSizes(method: number, size: number, packed: number): void {
  check(size <= 64 * MiB && packed <= 64 * MiB && (method !== 0 || size === packed));
}
function checkMime(entry: Entry, fields: number): void {
  if (entry.name === 'mimetype') {
    check(entry.offset === 0 && fields === 0 && entry.method === 0 && entry.size === 20);
  }
}

function checkComicRecord(h: Header, p: number, entry: Entry): void {
  const { offset, name, size } = entry;
  const mode = h.u16(p + 40) & 0xf000;
  const directory = name.endsWith('/');
  check(mode === 0 || mode === (directory ? 0x4000 : 0x8000));
  check((h.u16(p + 38) & 16) === 0 || directory);
  check(!directory || size === 0);
  check(h.u16(p + 6) === h.u16(offset + 4));
  if ((h.u16(p + 8) & 8) !== 0) {
    check([0, entry.crc].includes(h.u32(offset + 14)));
    check([0, entry.data.length, 0xffffffff].includes(h.u32(offset + 18)));
    check([0, size, 0xffffffff].includes(h.u32(offset + 22)));
  }
}

function parseEntry(bytes: Uint8Array, h: Header, p: number, policy: ZipPolicy): Entry {
  check(h.u32(p) === 0x02014b50 && h.u16(p + 34) === 0);
  const flags = h.u16(p + 8);
  const method = h.u16(p + 10);
  check((flags & ~0x80e) === 0 && (method === 0 || method === 8));
  const length = h.u16(p + 28);
  const fields = h.u16(p + 30);
  const filename = bytes.subarray(p + 46, p + 46 + length);
  const fieldBytes = bytes.subarray(p + 46 + length, p + 46 + length + fields);
  const centralFields = extra(fieldBytes, filename, policy);
  const { size, packed, offset } = sizes(h, p, centralFields.extended);
  checkSizes(method, size, packed);
  check([10, 20, 45].includes(h.u16(offset + 4)));
  check((h.u16(p + 40) & 0xf000) !== 0xa000);
  check(h.u32(offset) === 0x04034b50 && h.u32(offset + 6) === h.u32(p + 8));
  check(
    h.u16(offset + 26) === length &&
      equalBytes(filename, bytes.subarray(offset + 30, offset + 30 + length)),
  );
  const start = offset + 30 + length;
  const localFields = h.u16(offset + 28);
  const localExtra = bytes.subarray(start, start + localFields);
  const local = extra(localExtra, filename, policy);
  const { name, legacyName } = zipNames(filename, [centralFields, local], flags, policy);
  const dataStart = start + localFields;
  const central = bytes.subarray(p, p + 46 + length + fields + h.u16(p + 32));
  const data = bytes.subarray(dataStart, dataStart + packed);
  check(data.length === packed);
  const zip64 = centralFields.extended !== null || local.extended !== null;
  const entry = {
    rawName: filename,
    legacyName,
    hidden: (h.u16(p + 38) & 2) !== 0,
    extra: fieldBytes,
    localExtra,
    name,
    offset,
    size,
    method,
    crc: h.u32(p + 16),
    data,
    central,
    zip64,
    local: bytes,
  };
  entry.local = bytes.subarray(offset, localEnd(h, entry, local.extended, flags));
  if (policy === 'epub') checkMime(entry, localFields);
  else if (policy === 'cbz') checkComicRecord(h, p, entry);
  return entry;
}

const reserved = [
  'signatures.xml',
  'encryption.xml',
  'rights.xml',
  'metadata.xml',
  'annotations.json',
].map((file) => `META-INF/${file}`);
const encoder = new TextEncoder();
function folded(path: string): string {
  return path.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase().replace(/ς/gu, 'σ');
}
function normalized(name: string, policy: ZipPolicy): string {
  const path = folded(name).replace(/\/$/u, '');
  if (policy !== 'epub') {
    check(name.length <= 4096 && !/[\\:\p{Cc}]/u.test(name));
    const segments = path.split('/');
    check(
      segments.length <= 128 &&
        segments.every((part) => part.length > 0 && part !== '.' && part !== '..'),
    );
    return path;
  }
  check(
    name.length <= 4096 &&
      !/[\\:?#"*<>|\p{Cc}\p{Co}\p{Noncharacter_Code_Point}\uFFF0-\uFFFF]|%2[ef]|%5c/iu.test(name),
  );
  const parts = name.replace(/\/$/u, '').split('/');
  check(
    parts.length <= 128 &&
      parts.every(
        (part) => part !== '' && !part.endsWith('.') && encoder.encode(part).length <= 255,
      ),
  );
  for (const file of reserved) {
    const lower = file.toLowerCase();
    check(!path.startsWith(`${lower}/`) && (path !== lower || name === file));
  }
  return path;
}

export function checkPaths(names: Iterable<string>, policy: ZipPolicy): void {
  // Include implicit directories. A/B and a/C must not disagree about their parent.
  const paths = new Map<string, string>();
  for (const name of names) {
    const path = normalized(name, policy);
    check(!paths.has(path) || paths.get(path) === name);
    paths.set(path, name);
    let parent = '';
    const parts = name.split('/');
    parts.pop();
    for (const part of parts) {
      parent += `${part}/`;
      const key = folded(parent).slice(0, -1);
      check(!paths.has(key) || paths.get(key) === parent);
      paths.set(key, parent);
    }
  }
}

function checkAliases(entries: Iterable<Entry>): void {
  const rawNames = new Set<string>();
  const legacy = new Set<string>();
  for (const entry of entries) {
    const raw = String.fromCharCode(...entry.rawName);
    check(!rawNames.has(raw) && !legacy.has(entry.legacyName));
    rawNames.add(raw);
    legacy.add(entry.legacyName);
  }
  checkPaths(legacy, 'cbz');
}

export function indexZip(
  bytes: Uint8Array,
  policy: ZipPolicy = 'epub',
): {
  entries: Map<string, Entry>;
  trailer: Uint8Array;
  zip64: boolean;
} {
  const limit = policy === 'cbz' ? 768 * MiB : maxBytes;
  check(bytes.length <= limit);
  const h = new Header(bytes);
  const dir = directory(h);
  check(dir.count <= maxEntries);
  const entries = new Map<string, Entry>();

  let total = 0;
  let p = dir.offset;
  let zip64 = dir.zip64;
  for (let i = 0; i < dir.count; i++) {
    const entry = parseEntry(bytes, h, p, policy);
    total += entry.size;
    check(total <= limit && !entries.has(entry.name));
    entries.set(entry.name, entry);
    zip64 ||= entry.zip64;
    p += entry.central.length;
  }
  check(p === dir.end);
  checkPaths(entries.keys(), policy);
  if (policy !== 'epub') checkAliases(entries.values());
  let next = 0;
  for (const entry of [...entries.values()].sort((a, b) => a.offset - b.offset)) {
    check(entry.offset === next);
    next += entry.local.length;
  }
  check(next === dir.offset);
  return { entries, trailer: bytes.subarray(dir.trailer), zip64 };
}

// Feed bounded chunks so a false declared size stops expansion early, including
// a single DEFLATE block with many back references.
function inflate(data: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  check(data.length > 0);
  const bytes = new Uint8Array(size);
  let length = 0;
  const stream = new Inflate((chunk) => {
    check(length + chunk.length <= size);
    bytes.set(chunk, length);
    length += chunk.length;
  });
  const chunkSize = 4096;
  for (let i = 0; i < data.length; i += chunkSize) {
    stream.push(data.subarray(i, i + chunkSize), i + chunkSize >= data.length);
  }
  check(length === size);
  return bytes;
}

export function extract(entry: Entry, borrowStored = false): Uint8Array<ArrayBuffer> {
  const { data, size, method, crc } = entry;
  let bytes: Uint8Array<ArrayBuffer>;
  if (method !== 0) bytes = inflate(data, size);
  else if (borrowStored && data.buffer instanceof ArrayBuffer)
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.length);
  else bytes = new Uint8Array(data);
  check(bytes.length === size && checksum(bytes) === crc);
  return bytes;
}

// Store the small state entries without introducing a second compressor.
function stored(
  name: string,
  data: Uint8Array,
  original?: Entry,
): Pick<Entry, 'local' | 'central'> {
  const filename = new TextEncoder().encode(name);
  const headerSize =
    original === undefined
      ? 30 + filename.length
      : original.data.byteOffset - original.local.byteOffset;
  const local = new Uint8Array(headerSize + data.length);
  const central = new Uint8Array(original?.central.length ?? 46 + filename.length);
  const l = new Header(local);
  const c = new Header(central);
  if (original === undefined) {
    l.view.setUint32(0, 0x04034b50, true);
    c.view.setUint32(0, 0x02014b50, true);
    c.view.setUint16(4, 20, true);
    l.view.setUint16(4, 10, true);
    l.view.setUint16(12, 33, true);
    l.view.setUint16(26, filename.length, true);
    local.set(filename, 30);
    central.set(filename, 46);
  } else {
    local.set(original.local.subarray(0, headerSize));
    central.set(original.central);
  }
  l.view.setUint16(6, 0x800, true);
  l.view.setUint16(8, 0, true);
  l.view.setUint32(14, checksum(data), true);
  l.view.setUint32(18, data.length, true);
  l.view.setUint32(22, data.length, true);
  central.set(local.subarray(4, 28), 6);
  local.set(data, headerSize);
  return { local, central };
}

export function rewriteZip(
  index: ReturnType<typeof indexZip>,
  changes: ReadonlyMap<string, Uint8Array | null>,
): Uint8Array {
  const records = new Map<string, Pick<Entry, 'local' | 'central'>>();
  for (const entry of [...index.entries.values()].sort((a, b) => a.offset - b.offset)) {
    records.set(entry.name, entry);
  }
  for (const [name, bytes] of changes) {
    if (bytes === null) {
      records.delete(name);
    } else {
      records.set(name, stored(name, bytes, index.entries.get(name)));
    }
  }
  validateExpandedSize(index, changes, records);
  let size = index.trailer.length;
  let directoryOffset = 0;
  for (const { local, central } of records.values()) {
    size += local.length + central.length;
    directoryOffset += local.length;
  }
  check(size <= maxBytes && records.size <= maxEntries);
  const result = new Uint8Array(size);
  const h = new Header(result);
  let offset = 0;
  let p = directoryOffset;
  for (const { local, central } of records.values()) {
    result.set(local, offset);
    result.set(central, p);
    h.view.setUint32(p + 42, offset, true);
    offset += local.length;
    p += central.length;
  }
  result.set(index.trailer, p);
  h.view.setUint16(p + 8, records.size, true);
  h.view.setUint16(p + 10, records.size, true);
  h.view.setUint32(p + 12, p - directoryOffset, true);
  h.view.setUint32(p + 16, directoryOffset, true);
  return result;
}

function validateExpandedSize(
  index: ReturnType<typeof indexZip>,
  changes: ReadonlyMap<string, Uint8Array | null>,
  records: ReadonlyMap<string, unknown>,
): void {
  let expanded = 0;
  for (const name of records.keys())
    expanded += changes.get(name)?.length ?? index.entries.get(name)?.size ?? 0;
  check(expanded <= maxBytes);
}
