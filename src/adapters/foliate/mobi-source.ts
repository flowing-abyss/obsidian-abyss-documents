import type { EpubMark, EpubState } from './epub-state.js';
import { parseMobiPosition } from './mobi-position.js';
import { decodeReaderState, encodeReaderState } from './reader-state.js';

const encoder = new TextEncoder();
const signature = encoder.encode('BOOKMOBI');
const owner = encoder.encode('urn:abyss-documents:reader');
const magic = Uint8Array.of(...owner, 0);
const eof = Uint8Array.of(0xe9, 0x8e, 13, 10);
const absent = 0xffffffff;

function check(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Invalid or unsafe MOBI document.');
  }
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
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

interface PalmRecord {
  // The attribute byte and the 24-bit UID travel together.
  tag: number;
  data: Uint8Array;
}

interface Database {
  header: Uint8Array;
  gap: Uint8Array;
  records: PalmRecord[];
}

// All PalmDB fields are big-endian. Keep slices of every byte except the count
// and offsets, which are determined by the record lengths and directory gap.
function database(bytes: Uint8Array): Database {
  check(bytes.length <= 0xffffffff && equal(bytes.subarray(60, 68), signature));
  const fields = view(bytes);
  const count = fields.getUint16(76);
  const end = 78 + 8 * count;
  check(count > 0 && end <= bytes.length);
  const start = fields.getUint32(78);
  check(start >= end);
  const records = [];
  let from = start;
  for (let i = 0; i < count; i++) {
    const entry = 78 + 8 * i;
    const to = i + 1 === count ? bytes.length : fields.getUint32(entry + 8);
    check(from < to && to <= bytes.length);
    records.push({ tag: fields.getUint32(entry + 4), data: bytes.subarray(from, to) });
    from = to;
  }
  return { header: bytes.subarray(0, 76), gap: bytes.subarray(end, start), records };
}

function serialize({ header, gap, records }: Database): Uint8Array {
  let offset = 78 + 8 * records.length + gap.length;
  const length = records.reduce((sum, record) => sum + record.data.length, offset);
  check(records.length <= 0xffff && length <= 0xffffffff);
  const bytes = new Uint8Array(length);
  const fields = view(bytes);
  bytes.set(header);
  fields.setUint16(76, records.length);
  bytes.set(gap, offset - gap.length);
  for (const [index, record] of records.entries()) {
    fields.setUint32(78 + 8 * index, offset);
    fields.setUint32(82 + 8 * index, record.tag);
    bytes.set(record.data, offset);
    offset += record.data.length;
  }
  return bytes;
}

// Foliate selects a combo book's second PalmDOC header via EXTH 121.
// Check that header before opening either rendition, including encryption.
function extensions(fields: DataView, start: number): Map<number, number> {
  const values = new Map<number, number>();
  if ((fields.getUint32(128) & 0x40) === 0) {
    return values;
  }
  check(fields.getUint32(start) === 0x45585448); // EXTH
  const end = start + fields.getUint32(start + 4);
  const count = fields.getUint32(start + 8);
  let offset = start + 12;
  check(end <= fields.byteLength && count * 8 <= end - offset);
  for (let i = 0; i < count; i++) {
    const type = fields.getUint32(offset);
    const length = fields.getUint32(offset + 4);
    check(length >= 8 && offset + length <= end);
    if ([121, 125, 201, 202].includes(type)) {
      check(length === 12 && !values.has(type));
      values.set(type, fields.getUint32(offset + 8));
    }
    offset += length;
  }
  return values;
}

interface MobiHeader {
  text: number;
  content: number;
  boundary: number;
  resourceStart: number;
  resources: number;
  lastImageOffset: number;
}

function imageOffset(exth: Map<number, number>, type: number): number {
  const offset = exth.get(type) ?? absent;
  return offset === absent ? -1 : offset;
}

function readHeader(records: PalmRecord[], index: number): MobiHeader {
  const record = records[index];
  check(record !== undefined);
  const fields = view(record.data);
  check(fields.getUint16(12) === 0);
  check(fields.getUint32(16) === 0x4d4f4249); // MOBI
  const end = fields.getUint32(20) + 16;
  check(end >= 132 && end <= fields.byteLength);
  const encoding = fields.getUint32(28);
  check(encoding === 1252 || encoding === 65001);
  const text = fields.getUint16(8);
  check(text > 0 && index + text < records.length);
  const exth = extensions(fields, end);
  const legacy = fields.getUint32(36) < 8;
  const last = legacy && end >= 196 ? fields.getUint16(194) : 0;
  return {
    text,
    content: index + Math.max(text, last === 0xffff ? 0 : last),
    boundary: legacy ? (exth.get(121) ?? absent) : absent,
    resourceStart: fields.getUint32(108),
    resources: exth.get(125) ?? 0,
    lastImageOffset: Math.max(imageOffset(exth, 201), imageOffset(exth, 202)),
  };
}

function lastContent(records: PalmRecord[]): number | null {
  const first = readHeader(records, 0);
  const active = first.boundary === absent ? first : readHeader(records, first.boundary);
  const content = Math.max(first.content, active.content);
  // Foliate resolves both renditions' EXTH cover and thumbnail offsets
  // against the first header's resource base, even in a combo book.
  const start = first.resourceStart;
  const resources = Math.max(first.resources, active.resources);
  const image = Math.max(first.lastImageOffset, active.lastImageOffset);
  if (start === absent) {
    return resources === 0 && image < 0 ? content : null;
  }
  // Explicit images do not tell us where the remaining resources end.
  if (start <= first.text || (resources === 0 && first.content < start)) {
    return null;
  }
  return Math.max(content, start + resources - 1, start + image);
}

function freeId(records: PalmRecord[]): number {
  const used = new Set(records.map(({ tag }) => tag & 0xffffff));
  let id = 0xab0000;
  while (used.has(id)) {
    id++;
  }
  return id;
}

function insertionIndex(records: PalmRecord[]): number {
  const last = records[records.length - 1];
  check(last !== undefined);
  return equal(last.data, eof) ? records.length - 1 : records.length;
}

function decodePayload(bytes: Uint8Array): Pick<EpubState, 'position' | 'marks'> {
  if (bytes[0] !== 0x6d) return decodeReaderState(bytes);
  check(bytes.length <= 64);
  const position = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  check(parseMobiPosition(position) !== null);
  return { position, marks: [] };
}

function readState({ header, records }: Database, last: number): EpubState {
  // A read-only/resource database, app or sort data offsets, and chained
  // directories require more than a reversible insertion in the record list.
  const fields = view(header);
  check((fields.getUint16(32) & 3) === 0);
  check(fields.getUint32(52) === 0 && fields.getUint32(56) === 0 && fields.getUint32(72) === 0);
  const candidates = records.filter(({ data }) => equal(data.subarray(0, owner.length), owner));
  const [record] = candidates;
  const writable = { positionWritable: true, marksWritable: true };
  if (record === undefined) {
    check(records.length < 0xffff && insertionIndex(records) > last);
    return { position: null, marks: [], ...writable };
  }
  check(candidates.length === 1 && record.data[owner.length] === 0);
  const original = records.filter((item) => item !== record);
  const slot = insertionIndex(original);
  check(record === records[slot] && slot > last && record.tag === freeId(original));
  const state = decodePayload(record.data.subarray(magic.length));
  // Remove only after successful validation. Malformed data remains part of
  // the source when comparing publications.
  records.splice(slot, 1);
  return { ...state, ...writable };
}

export class MobiSource {
  readonly state: EpubState;
  private readonly publication: Database;

  constructor(readonly bytes: Uint8Array) {
    this.publication = database(bytes);
    const last = lastContent(this.publication.records);
    try {
      check(last !== null);
      this.state = readState(this.publication, last);
    } catch {
      this.state = { position: null, marks: [], positionWritable: false, marksWritable: false };
    }
  }

  // Both renditions address image records from the first MOBI header.
  resource(index: number): Uint8Array | undefined {
    if (!Number.isSafeInteger(index) || index < 0) return undefined;
    const first = this.publication.records[0];
    check(first !== undefined);
    return this.publication.records[view(first.data).getUint32(108) + index]?.data;
  }

  // The decoder never sees the private record. Only a fully validated
  // record was removed from the publication by readState.
  publicationBytes(): Uint8Array {
    return view(this.bytes).getUint16(76) === this.publication.records.length
      ? this.bytes
      : serialize(this.publication);
  }

  write(position: string | null, marks: readonly EpubMark[]): Uint8Array {
    check(this.state.marksWritable);
    const records = this.publication.records.slice();
    if (position !== null || marks.length > 0) {
      const payload =
        position !== null && marks.length === 0 && parseMobiPosition(position) !== null
          ? encoder.encode(position)
          : encodeReaderState(position, marks);
      const data = new Uint8Array(magic.length + payload.length);
      data.set(magic);
      data.set(payload, magic.length);
      records.splice(insertionIndex(records), 0, { tag: freeId(records), data });
    }
    return serialize({ ...this.publication, records });
  }

  samePublication(other: MobiSource): boolean {
    const a = this.publication;
    const b = other.publication;
    return (
      equal(a.header, b.header) &&
      equal(a.gap, b.gap) &&
      a.records.length === b.records.length &&
      a.records.every(({ tag, data }, i) => {
        const record = b.records[i];
        return record?.tag === tag && equal(data, record.data);
      })
    );
  }
}
