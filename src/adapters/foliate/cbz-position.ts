import type { ReaderScale } from '../../document-core/reading.js';
import { ComicError, type ComicPage } from './cbz-book.js';
import { comicLimits, MiB, snapshotComic } from './cbz-io.js';
import { checksum } from './crc32.js';
import { equalBytes, type Entry, type indexZip } from './epub-zip.js';

export interface ComicPosition {
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly viewX: number;
  readonly viewY: number;
  readonly scale: ReaderScale;
}

type Index = ReturnType<typeof indexZip>;
const width = 32;
const id = 0xa8d0;
const signature = 0x41425944;
const fits = ['page-width', 'page-fit', 'page-height'] as const;
const maxWord = 65535;
const maxInt = 0xffffffff;

interface Marker {
  entry: Entry;
  offset: number;
  position: ComicPosition;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function identity(entry: Entry): number {
  const name = entry.rawName;
  const bytes = new Uint8Array(name.length + 4);
  bytes.set(name);
  view(bytes).setUint32(name.length, entry.crc, true);
  return checksum(bytes);
}

function valid(condition: boolean): asserts condition {
  if (!condition) throw new ComicError('Invalid or incompatible comic reading position.');
}
function modeOf(v: DataView): ReaderScale {
  const mode = v.getUint8(9);
  const manual = v.getUint16(10, true);
  const fit = fits[mode];
  valid(mode === 3 ? manual >= 100 && manual <= 25000 : manual === 0 && fit !== undefined);
  return fit ?? manual / 1000;
}
function decode(entry: Entry, field: Uint8Array, pageIndex: number): ComicPosition {
  const v = view(field);
  valid(
    pageIndex >= 0 && field.length === width && v.getUint32(4) === signature && v.getUint8(8) === 1,
  );
  valid(
    v.getUint32(24, true) === identity(entry) &&
      v.getUint32(28, true) === checksum(field.subarray(4, 28)),
  );
  return {
    pageIndex,
    scale: modeOf(v),
    x: v.getUint32(12, true) / maxInt,
    y: v.getUint32(16, true) / maxInt,
    viewX: v.getUint16(20, true) / maxWord,
    viewY: v.getUint16(22, true) / maxWord,
  };
}
function encode(entry: Entry, position: ComicPosition): Uint8Array {
  const { scale, x, y, viewX, viewY } = position;
  valid([x, y, viewX, viewY].every((n) => n >= 0 && n <= 1));
  const field = new Uint8Array(width);
  const v = view(field);
  v.setUint16(0, id, true);
  v.setUint16(2, width - 4, true);
  v.setUint32(4, signature);
  v.setUint8(8, 1);
  if (typeof scale === 'number') {
    valid(scale >= 0.1 && scale <= 25);
    v.setUint8(9, 3);
    v.setUint16(10, Math.round(scale * 1000), true);
  } else v.setUint8(9, fits.indexOf(scale));
  v.setUint32(12, Math.round(x * maxInt), true);
  v.setUint32(16, Math.round(y * maxInt), true);
  v.setUint16(20, Math.round(viewX * maxWord), true);
  v.setUint16(22, Math.round(viewY * maxWord), true);
  v.setUint32(24, identity(entry), true);
  v.setUint32(28, checksum(field.subarray(4, 28)), true);
  return field;
}

function* fields(bytes: Uint8Array): Generator<Uint8Array> {
  const v = view(bytes);
  for (let p = 0; p < bytes.length;) {
    const end = p + 4 + v.getUint16(p + 2, true);
    if (v.getUint16(p, true) === id) yield bytes.subarray(p, end);
    p = end;
  }
}

function scan(index: Index, pages: readonly ComicPage[]): Marker | null {
  let found: Marker | null = null;
  for (const entry of index.entries.values()) {
    valid(fields(entry.localExtra).next().done === true);
    for (const field of fields(entry.extra)) {
      valid(found === null);
      const position = decode(
        entry,
        field,
        pages.findIndex((page) => page.name === entry.name),
      );
      found = { entry, offset: field.byteOffset - entry.central.byteOffset, position };
    }
  }
  return found;
}

function header(entry: Entry, marker: Marker | null, field?: Uint8Array): Uint8Array {
  const { central, extra } = entry;
  const remove = marker?.entry === entry ? width : 0;
  const insert = field?.length ?? 0;
  if (remove === 0 && insert === 0) return central;
  const at = marker?.entry === entry ? marker.offset : 46 + entry.rawName.length + extra.length;
  const result = new Uint8Array(central.length + insert - remove);
  result.set(central.subarray(0, at));
  if (field !== undefined) result.set(field, at);
  result.set(central.subarray(at + remove), at + insert);
  view(result).setUint16(30, extra.length + insert - remove, true);
  return result;
}

export class ComicProgress {
  private readonly marker: Marker | null = null;
  private readonly directory: number;
  readonly warning: string | null = null;
  constructor(
    readonly bytes: Uint8Array,
    private readonly index: Index,
    private readonly pages: readonly ComicPage[],
  ) {
    this.directory = view(index.trailer).getUint32(16, true);
    try {
      this.marker = scan(index, pages);
    } catch {
      this.warning = 'The ZIP has a conflicting or damaged reading position. Saving is disabled.';
      return;
    }
    const { write } = comicLimits();
    if (index.zip64 || pages.some((p) => this.oversized(p.name))) {
      this.warning = 'This ZIP layout does not support saving reading positions.';
    } else if (bytes.length + (this.marker === null ? width : 0) > write * MiB) {
      this.warning = `This comic exceeds the ${write} MiB limit for saving reading positions.`;
    }
  }
  private oversized(name: string): boolean {
    const entry = this.index.entries.get(name) as Entry;
    return entry.central.length + (this.marker?.entry === entry ? 0 : width) > maxWord;
  }
  get position(): ComicPosition | null {
    return this.marker?.position ?? null;
  }
  snapshot(signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    valid(this.warning === null);
    return snapshotComic(
      this.bytes,
      this.bytes.length + (this.marker === null ? width : 0),
      signal,
    );
  }

  write(position: ComicPosition, snapshot?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    const page = this.pages[position.pageIndex];
    valid(page !== undefined && this.warning === null);
    const { entries, trailer } = this.index;
    const target = entries.get(page.name) as Entry;
    const delta = this.marker === null ? width : 0;
    const size = this.bytes.length + delta;
    const out = snapshot !== undefined ? new Uint8Array(snapshot.buffer) : new Uint8Array(size);
    let at = this.directory;
    // The verified snapshot already contains the local records. The only other
    // input to the edit is the directory, whose views still point at the live book.
    if (snapshot !== undefined)
      valid(out.length === size && equalBytes(snapshot.subarray(at), this.bytes.subarray(at)));
    else out.set(this.bytes.subarray(0, at));
    for (const entry of entries.values()) {
      const record = header(
        entry,
        this.marker,
        entry === target ? encode(entry, position) : undefined,
      );
      out.set(record, at);
      at += record.length;
    }
    out.set(trailer, at);
    view(out).setUint32(at + 12, view(trailer).getUint32(12, true) + delta, true);
    return out;
  }

  // Compare as if the sole private field were absent, without copying the images.
  sameDirectory(other: ComicProgress): boolean {
    const a = this.index.trailer;
    const b = other.index.trailer;
    const left = other.index.entries.values();
    if (
      !equalBytes(a.subarray(0, 12), b.subarray(0, 12)) ||
      !equalBytes(a.subarray(16), b.subarray(16))
    )
      return false;
    for (const entry of this.index.entries.values()) {
      const next = left.next().value;
      if (
        entry.offset !== next?.offset ||
        !equalBytes(header(entry, this.marker), header(next, other.marker))
      )
        return false;
    }
    return true;
  }
}
