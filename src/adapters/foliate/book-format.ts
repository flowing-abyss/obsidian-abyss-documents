import type { FoliateBook } from './book.js';
import { EpubArchive } from './epub-archive.js';
import {
  annotationVersions,
  readState,
  writeState,
  type EpubMark,
  type EpubState,
} from './epub-state.js';
import { openFb2 } from './fb2-book.js';
import { Fb2Source } from './fb2-source.js';
import { openMobi } from './mobi-book.js';
import { MobiSource } from './mobi-source.js';
import { openPublication } from './publication.js';

export interface BookFormat<A> {
  // True only when same() guarantees byte-identical input to the decoder.
  readonly projectsPublicationOnly?: true;
  parse(bytes: Uint8Array, previous?: A): A;
  open(archive: A): Promise<FoliateBook>;
  state(archive: A): EpubState;
  write(
    archive: A,
    position: string | null,
    marks: readonly EpubMark[],
    signal: AbortSignal,
  ): Uint8Array | Promise<Uint8Array>;
  same(a: A, b: A): boolean;
  versions?(archive: A): Map<string, string>;
}

export const epubFormat: BookFormat<EpubArchive> = {
  parse: (bytes) => new EpubArchive(bytes),
  open: openPublication,
  state: readState,
  write: writeState,
  same: (a, b) => a.samePublication(b),
  versions: annotationVersions,
};

export const fb2Format: BookFormat<Fb2Source> = {
  parse: (bytes) => new Fb2Source(bytes),
  open: async (source) => openFb2(source.root),
  state: (source) => source.state,
  write: (source, position, marks) => source.write(position, marks),
  same: (a, b) => a.samePublication(b),
};

export const mobiFormat: BookFormat<MobiSource> = {
  projectsPublicationOnly: true,
  parse: (bytes) => new MobiSource(bytes),
  open: openMobi,
  state: (source) => source.state,
  write: (source, position, marks) => source.write(position, marks),
  same: (a, b) => a.samePublication(b),
};
