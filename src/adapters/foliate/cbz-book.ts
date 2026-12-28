import { makeComicBook, type ComicBook } from 'foliate-js/comic-book.js';
import { extract, type Entry } from './epub-zip.js';

export class ComicError extends Error {}

interface Dimensions {
  width: number;
  height: number;
}
export interface ComicPage extends Partial<Dimensions> {
  readonly name: string;
  readonly format: string;
  readonly size: number;
}

function requireImage(valid: boolean): asserts valid {
  if (!valid) throw new ComicError('Invalid or unsupported comic image.');
}

function swapped(segment: DataView): boolean {
  const little = segment.getUint16(0) === 0x4949;
  requireImage(segment.getUint16(2, little) === 42);
  const offset = segment.getUint32(4, little);
  const count = segment.getUint16(offset, little);
  for (let i = 0; i < count; i++) {
    const p = offset + 2 + 12 * i;
    if (segment.getUint16(p, little) === 0x112) {
      const orientation = segment.getUint16(p + 8, little);
      return orientation >= 5 && orientation <= 8;
    }
  }
  return false;
}

function jpegSize(view: DataView, p: number, rotate: boolean): Dimensions {
  const height = view.getUint16(p + 3);
  const width = view.getUint16(p + 5);
  return rotate ? { width: height, height: width } : { width, height };
}
function jpeg(view: DataView): Dimensions {
  requireImage(view.getUint16(0) === 0xffd8);
  let rotate = false;
  for (let p = 2; p < view.byteLength;) {
    requireImage(view.getUint8(p) === 0xff);
    while (view.getUint8(p) === 0xff) p++;
    const type = view.getUint8(p++);
    const length = view.getUint16(p);
    requireImage(length >= 2 && p + length <= view.byteLength);
    if (type === 0xe1 && length >= 8 && view.getUint32(p + 2) === 0x45786966) {
      rotate = swapped(new DataView(view.buffer, view.byteOffset + p + 8, length - 8));
    }
    if (type >= 0xc0 && type <= 0xc3) {
      return jpegSize(view, p, rotate);
    }
    p += length;
  }
  throw new ComicError('Missing JPEG frame.');
}

function webp(v: DataView): Dimensions {
  requireImage(v.getUint32(0) === 0x52494646 && v.getUint32(8) === 0x57454250);
  const type = v.getUint32(12);
  if (type === 0x56503858) {
    return {
      width: (v.getUint32(24, true) & 0xffffff) + 1,
      height: (v.getUint32(26, true) >>> 8) + 1,
    };
  }
  if (type === 0x5650384c) {
    requireImage(v.getUint8(20) === 0x2f);
    const bits = v.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  requireImage(type === 0x56503820 && (v.getUint32(22) & 0xffffff) === 0x9d012a);
  return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
}

function png(v: DataView): Dimensions {
  requireImage(
    v.getUint32(0) === 0x89504e47 &&
      v.getUint32(4) === 0x0d0a1a0a &&
      v.getUint32(12) === 0x49484452,
  );
  return { width: v.getUint32(16), height: v.getUint32(20) };
}
type Header = (view: DataView) => Dimensions;
const headers: Record<string, Header> = {
  jpg: jpeg,
  jpeg,
  webp,
  png,
  bmp(v) {
    requireImage(v.getUint16(0) === 0x424d && v.getUint32(14, true) >= 40);
    return { width: v.getInt32(18, true), height: Math.abs(v.getInt32(22, true)) };
  },
  gif(v) {
    requireImage(v.getUint32(0) === 0x47494638 && [0x3761, 0x3961].includes(v.getUint16(4)));
    return { width: v.getUint16(6, true), height: v.getUint16(8, true) };
  },
};

function measure(page: ComicPage, bytes: Uint8Array, header: Header): void {
  const { width, height } = header(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  requireImage(width > 0 && height > 0 && width * height <= 32_000_000);
  Object.assign(page, { width, height });
}

function raster(page: ComicPage, entry: Entry): Uint8Array<ArrayBuffer> {
  const header = headers[page.format];
  if (header === undefined) throw new ComicError('This image format is unsupported.');
  try {
    // Blob snapshots its input synchronously. Borrow stored entries until that copy.
    const data = extract(entry, true);
    measure(page, data, header);
    return data;
  } catch {
    throw new ComicError('Unable to read this image. It may be damaged, too large or unsupported.');
  }
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}
const utf8 = new TextEncoder();
interface Slot {
  page: ComicPage;
  entry: Entry;
  key: Uint8Array;
}

function digit(value: number | undefined): boolean {
  return value !== undefined && value >= 48 && value <= 57;
}

function digitRun(bytes: Uint8Array, start: number): { value: Uint8Array; end: number } {
  let end = start;
  while (digit(bytes[end])) end++;
  let first = start;
  while (bytes[first] === 48) first++;
  return { value: bytes.subarray(first, end), end };
}

function compareNumbers(a: Uint8Array, b: Uint8Array): number {
  return a.length === b.length ? compareBytes(a, b) : a.length - b.length;
}

// UTF-8 byte order is code point order. Compare digit runs without rounding long integers.
function compare(a: Slot, b: Slot): number {
  let x = 0;
  let y = 0;
  while (x < a.key.length && y < b.key.length) {
    let order: number;
    if (digit(a.key[x]) && digit(b.key[y])) {
      const left = digitRun(a.key, x);
      const right = digitRun(b.key, y);
      order = compareNumbers(left.value, right.value);
      x = left.end;
      y = right.end;
    } else order = (a.key[x++] as number) - (b.key[y++] as number);
    if (order !== 0) return order;
  }
  const remaining = a.key.length - x - (b.key.length - y);
  return remaining === 0 ? compareBytes(a.entry.rawName, b.entry.rawName) : remaining;
}

function hiddenPath(name: string, hidden: Set<string>): boolean {
  let path = '';
  for (const part of name.split('/')) {
    path += `${part}/`;
    if (part.startsWith('.') || part.toLowerCase() === '__macosx' || hidden.has(path)) return true;
  }
  return false;
}

function slots(entries: Iterable<Entry>): Slot[] {
  const result: Slot[] = [];
  const all = Array.from(entries);
  const hidden = new Set(all.filter((entry) => entry.hidden).map((entry) => entry.name));
  for (const entry of all) {
    const { name, size } = entry;
    if (entry.hidden || hiddenPath(name, hidden)) continue;
    const format = /\.(jpe?g|png|bmp|gif|webp|tiff?|avif|heif|heic|jxl|jp2|svgz?|ico|jxr)$/iu
      .exec(name)?.[1]
      ?.toLowerCase();
    if (format !== undefined)
      result.push({
        entry,
        page: { name, format, size },
        key: utf8.encode(name.normalize().toLowerCase()),
      });
  }
  return result.sort(compare);
}

async function inspect(sorted: Slot[], failed: (size: number) => Promise<void>): Promise<void> {
  let usable = false;
  for (const { page, entry } of sorted) {
    const header = headers[page.format];
    if (header === undefined) continue;
    try {
      if (!usable) {
        raster(page, entry);
        usable = true;
      } else if (entry.method === 0) measure(page, entry.data, header);
    } catch {
      await failed(Math.max(entry.size, entry.data.length));
    }
  }
  if (!usable) throw new ComicError('No readable comic pages were found.');
}

export async function openComicBook(
  entries: Iterable<Entry>,
  name: string,
  failed: (size: number) => Promise<void>,
): Promise<
  ComicBook & {
    pages: ComicPage[];
    blob(index: number): Promise<Blob>;
  }
> {
  const sorted = slots(entries);
  await inspect(sorted, failed);
  const files = new Map(
    sorted.map(({ entry, page }, i) => [`${String(i).padStart(6, '0')}.jpg`, { entry, page }]),
  );
  function lookup(id: string): { entry: Entry; page: ComicPage } {
    const file = files.get(id);
    requireImage(file !== undefined);
    return file;
  }
  const loadBlob = async (id: string): Promise<Blob> => {
    const { entry, page } = lookup(id);
    const type = page.format === 'jpg' ? 'image/jpeg' : `image/${page.format}`;
    return new Blob([raster(page, entry)], { type });
  };
  const book = makeComicBook(
    {
      entries: Array.from(files.keys(), (filename) => ({ filename })),
      getSize: (id) => lookup(id).page.size,
      loadBlob,
    },
    { name },
  );
  return Object.assign(book, {
    pages: book.sections.map((section) => lookup(section.id).page),
    async blob(index: number): Promise<Blob> {
      const section = book.sections[index];
      requireImage(section !== undefined);
      return loadBlob(section.id);
    },
  });
}
