import type { DocumentImportProgress } from '../../document-core/errors.js';
import { checksum } from './crc32.js';
import { checkPaths } from './epub-zip.js';

interface Member {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  dataOffset: number;
  winSize: number;
  unpVer: number;
  crc: number;
  attributes: number;
  stored: boolean;
  continuesSolid: boolean;
}
export interface RarPlan {
  members: Member[];
  solid: boolean;
  directory: number;
  length: number;
}

function requireRar(valid: boolean, reason = 'Invalid or incomplete RAR4 archive.'): asserts valid {
  if (!valid) throw new Error(reason);
}

function header(
  bytes: Uint8Array,
  pos: number,
): { view: DataView; end: number; flags: number; type: number } {
  requireRar(pos + 7 <= bytes.length);
  const view = new DataView(bytes.buffer, bytes.byteOffset + pos, bytes.length - pos);
  const end = pos + view.getUint16(5, true);
  requireRar(end >= pos + 7 && end <= bytes.length);
  requireRar(
    (checksum(bytes.subarray(pos + 2, end)) & 0xffff) === view.getUint16(0, true),
    'Invalid RAR header CRC.',
  );
  return { view, end, flags: view.getUint16(3, true), type: view.getUint8(2) };
}

function fileName(raw: Uint8Array, windows: boolean, directory: boolean): string {
  const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  requireRar(
    !/[\0\uFFFD]/u.test(name) && !/[\\/]$/u.test(name),
    'Unsupported RAR filename encoding.',
  );
  return (windows ? name.replaceAll('\\', '/') : name) + (directory ? '/' : '');
}

function checkExtra(view: DataView, flags: number, offset: number): void {
  let start = offset;
  const size = view.getUint16(5, true);
  if ((flags & 0x1000) !== 0) {
    requireRar(start + 2 <= size);
    const times = view.getUint16(start, true);
    start += 2;
    for (let i = 12; i >= 0; i -= 4) {
      const field = times >>> i;
      if ((field & 8) !== 0) start += (i === 12 ? 0 : 4) + (field & 3);
    }
  }
  requireRar(start === size, 'Unsupported RAR file metadata.');
}

function fileAttributes(view: DataView, directory: boolean): number {
  const host = view.getUint8(15);
  const attr = view.getUint32(28, true);
  if (host === 3) {
    requireRar(
      (attr & 0xf000) === (directory ? 0x4000 : 0x8000),
      'Unsupported RAR link or special file.',
    );
    return directory ? 16 : 0;
  }
  requireRar(
    host <= 2 && (attr & 0x458) === (directory ? 16 : 0),
    'Unsupported RAR attributes or link.',
  );
  return attr & 18;
}

function compression(
  view: DataView,
  remaining: number,
): { packed: number; size: number; unpVer: number; stored: boolean } {
  const packed = view.getUint32(7, true);
  const size = view.getUint32(11, true);
  const unpVer = view.getUint8(24);
  const method = view.getUint8(25);
  const stored = method === 0x30;
  const max = 64 * 1024 ** 2;
  requireRar(
    packed <= max && size <= max && packed <= remaining,
    'Invalid RAR member size or over the 64 MiB limit.',
  );
  requireRar(
    stored
      ? packed === size
      : method >= 0x31 && method <= 0x35 && unpVer === 29 && packed > 0 && size > 0,
    'Invalid Store length or unsupported RAR compression.',
  );
  return { packed, size, unpVer, stored };
}

function fileMember(
  bytes: Uint8Array,
  pos: number,
  block: ReturnType<typeof header>,
  solid: boolean,
): Member {
  const { view, end, flags } = block;
  requireRar(block.type === 0x74 && end >= pos + 32, 'Unsupported RAR block.');
  requireRar(
    (flags & 0x8000) !== 0 && (flags & ~0x92f0) === 0,
    'Split, encrypted or extended RAR entries are unsupported.',
  );
  requireRar(solid || (flags & 16) === 0);
  const { packed, size, unpVer, stored } = compression(view, bytes.length - end);
  const window = (flags & 0xe0) >>> 5;
  const directory = window === 7;
  requireRar(!directory || size === 0);
  const n = view.getUint16(26, true);
  requireRar(n > 0 && n <= 4096 - Number(directory) && pos + 32 + n <= end);
  checkExtra(view, flags, 32 + n);
  return {
    name: fileName(bytes.subarray(pos + 32, pos + 32 + n), view.getUint8(15) <= 2, directory),
    attributes: fileAttributes(view, directory),
    compressedSize: packed,
    uncompressedSize: size,
    dataOffset: end,
    unpVer,
    stored,
    continuesSolid: (flags & 0x10) !== 0,
    winSize: directory ? 0 : 65536 << window,
    crc: view.getUint32(16, true),
  };
}

// Validate the complete member list before transferring anything to the WASM decoder.
export function inspectRar(bytes: Uint8Array, limit: number): RarPlan {
  requireRar(bytes.length <= limit, 'RAR exceeds the import limit.');
  requireRar(
    [82, 97, 114, 33, 26, 7, 0].every((v, i) => bytes[i] === v),
    'Only RAR4 archives can be converted.',
  );
  const main = header(bytes, 7);
  requireRar(
    main.type === 0x73 && main.end === 20 && (main.flags & ~8) === 0,
    'Encrypted, multi-volume or extended RAR archives are unsupported.',
  );
  const solid = main.flags === 8;
  const members: Member[] = [];
  const names = new Set<string>();
  let pos = main.end;
  let directory = 0,
    length = 22;
  let paths = 0;
  for (;;) {
    const block = header(bytes, pos);
    if (block.type === 0x7b) {
      requireRar(
        (block.flags & ~0x4000) === 0 && block.end === pos + 7 && block.end === bytes.length,
      );
      break;
    }
    const member = fileMember(bytes, pos, block, solid);
    const n = new TextEncoder().encode(member.name).length;
    const local = 30 + n + member.uncompressedSize;
    directory += local;
    length += local + 46 + n;
    paths += n;
    requireRar(
      length + 32 <= limit && members.length < 16384 && paths <= 2 * 1024 ** 2,
      'Expanded RAR exceeds the import limit. Split it into smaller CBZ volumes locally.',
    );
    requireRar(!names.has(member.name), 'Duplicate RAR filename.');
    names.add(member.name);
    members.push(member);
    pos = member.dataOffset + member.compressedSize;
  }
  try {
    checkPaths(names, 'cbz');
  } catch {
    throw new Error('Unsafe or ambiguous RAR paths.');
  }
  return { members, solid, directory, length };
}

type Decode = (
  input: Uint8Array,
  entry: Member,
  solid: boolean,
  first: boolean,
) => Promise<ArrayBuffer>;

function conversionProgress(
  plan: RarPlan,
  onProgress?: (progress: DocumentImportProgress) => void,
): (size: number) => void {
  const total = plan.members.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  let processed = 0;
  let reported = -1;
  if (total > 0) onProgress?.({ stage: 'converting', processed, total });
  return (size) => {
    if (size === 0) return;
    processed += size;
    const percent = Math.floor((100 * processed) / total);
    if (percent > reported) {
      reported = percent;
      onProgress?.({ stage: 'converting', processed, total });
    }
  };
}

export async function convertRar(
  bytes: Uint8Array,
  plan: RarPlan,
  decode: Decode,
  onProgress?: (progress: DocumentImportProgress) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const zip = new Uint8Array(plan.length);
  const view = new DataView(zip.buffer);
  const advance = conversionProgress(plan, onProgress);
  let local = 0,
    central = plan.directory,
    first = true;
  for (const entry of plan.members) {
    const { compressedSize, dataOffset, uncompressedSize, stored, crc } = entry;
    const input = bytes.subarray(dataOffset, dataOffset + compressedSize);
    if (!entry.continuesSolid) first = true;
    const data = stored ? input : new Uint8Array(await decode(input, entry, plan.solid, first));
    if (!stored) first = false;
    requireRar(
      data.length === uncompressedSize && checksum(data) === crc,
      'Invalid RAR member length or CRC.',
    );
    const name = new TextEncoder().encode(entry.name);
    writeLocal(view, local, entry, name.length);
    zip.set(name, local + 30);
    zip.set(data, local + 30 + name.length);
    view.setUint32(central, 0x02014b50, true);
    view.setUint16(central + 4, 20, true);
    zip.copyWithin(central + 6, local + 4, local + 28);
    view.setUint16(central + 38, entry.attributes, true);
    view.setUint32(central + 42, local, true);
    zip.set(name, central + 46);
    central += 46 + name.length;
    local += 30 + name.length + data.length;
    advance(data.length);
  }
  finishZip(view, central, local, plan.members.length);
  return zip;
}

function writeLocal(view: DataView, local: number, entry: Member, nameLength: number): void {
  view.setUint32(local, 0x04034b50, true);
  view.setUint16(local + 4, 10, true);
  view.setUint16(local + 6, 0x800, true);
  view.setUint16(local + 12, 33, true);
  view.setUint32(local + 14, entry.crc, true);
  view.setUint32(local + 18, entry.uncompressedSize, true);
  view.setUint32(local + 22, entry.uncompressedSize, true);
  view.setUint16(local + 26, nameLength, true);
}

function finishZip(view: DataView, central: number, local: number, count: number): void {
  view.setUint32(central, 0x06054b50, true);
  view.setUint16(central + 8, count, true);
  view.setUint16(central + 10, count, true);
  view.setUint32(central + 12, central - local, true);
  view.setUint32(central + 16, local, true);
}
