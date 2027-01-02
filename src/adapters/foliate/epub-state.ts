import { annotationData, mergeAnnotations, type EpubMark } from './epub-annotations.js';
import { type EpubArchive } from './epub-archive.js';
import { positionData } from './epub-position.js';
import { check } from './epub-zip.js';

export type { EpubMark };
export interface EpubState {
  position: string | null;
  marks: readonly EpubMark[];
  positionWritable: boolean;
  marksWritable: boolean;
}

const metadata = 'META-INF/metadata.xml';
const annotations = 'META-INF/annotations.json';

function read<T>(archive: EpubArchive, path: string, decode: (text: string | null) => T): T | null {
  try {
    check(archive.getSize(path) <= 16 * 1024 * 1024);
    const bytes = archive.read(path);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: path === metadata });
    return decode(bytes === null ? null : decoder.decode(bytes));
  } catch {
    // Do not mistake unrecognized data for an empty, writable state.
    return null;
  }
}

// Compare each whole annotation, including fields owned by other readers.
export function annotationVersions(archive: EpubArchive): Map<string, string> {
  const data = read(archive, annotations, annotationData);
  check(data !== null);
  const versions = new Map<string, string>();
  for (const item of data.items) {
    const id = String(item['id']);
    if (id.startsWith('urn:uuid:')) versions.set(id.slice(9), JSON.stringify(item));
  }
  return versions;
}
export function readPosition(archive: EpubArchive): ReturnType<typeof positionData> | null {
  return read(archive, metadata, positionData);
}
export function readState(archive: EpubArchive): EpubState {
  const position = readPosition(archive);
  const set = read(archive, annotations, annotationData);
  return {
    position: position?.value ?? null,
    marks: set?.marks ?? [],
    positionWritable: archive.writable && position !== null,
    marksWritable: archive.writable && set !== null,
  };
}
export function writeState(
  archive: EpubArchive,
  position: string | null,
  marks: readonly EpubMark[],
): Uint8Array {
  const changes = new Map<string, Uint8Array | null>();
  if (position !== null) {
    const data = read(archive, metadata, positionData);
    check(data !== null);
    if (position !== data.value) {
      changes.set(metadata, data.encode(position));
    }
  }
  const set = read(archive, annotations, annotationData);
  if (set === null) {
    check(marks.length === 0);
  } else {
    const merged = mergeAnnotations(archive, set, marks);
    if (merged !== undefined) {
      changes.set(annotations, merged);
    }
  }
  return archive.replace(changes);
}
