import type { EPUB } from 'foliate-js/epub.js';
import type { TFile, Vault } from 'obsidian';
import type {
  DocumentAdapter,
  DocumentCapability,
  DocumentSession,
  DocumentViewport,
} from '../../document-core/document.js';
import { DocumentOpenError } from '../../document-core/errors.js';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { BookAnnotations } from './annotations.js';
import { EpubArchive } from './epub-archive.js';
import { readState } from './epub-state.js';
import { Navigation } from './navigation.js';
import { openPublication } from './publication.js';
import { EpubSave, savedLocation } from './save.js';
import { FoliateViewport } from './viewport.js';
type Source = { archive: EpubArchive; token: BaseToken };

interface BookSession extends DocumentSession {
  createNativeEditableSession(onRevision: (revision: number) => void): EpubSave;
}
export class EpubAdapter implements DocumentAdapter {
  readonly id = 'epub';
  constructor(private readonly vault: Pick<Vault, 'readBinary'>) {}
  supports(file: TFile): boolean {
    return file.extension.toLowerCase() === 'epub';
  }
  async open(file: TFile, signal: AbortSignal): Promise<BookSession> {
    const read = async (): Promise<Source> => {
      const bytes = new Uint8Array(await this.vault.readBinary(file));
      const token = await baseTokenFor(bytes, file.stat.mtime);
      return { archive: new EpubArchive(bytes), token };
    };
    signal.throwIfAborted();
    try {
      const { archive, token } = await read();
      signal.throwIfAborted();
      const book = await openPublication(archive);
      try {
        signal.throwIfAborted();
        return await createSession(book, file, { archive, token }, read);
      } catch (error) {
        book.destroy();
        throw error;
      }
    } catch (cause) {
      signal.throwIfAborted();
      throw new DocumentOpenError(
        file.path,
        'Could not open EPUB. Check for damaged files, mixed layouts or copy protection.',
        cause,
      );
    }
  }
}

async function createSession(
  book: EPUB,
  file: TFile,
  { archive, token }: Source,
  read: () => Promise<Source>,
): Promise<BookSession> {
  const nav = new Navigation(book);
  const state = readState(archive);
  const initialReadingPosition = await savedLocation(book, state.position);
  const stale = state.position !== null && initialReadingPosition === null;
  const fixed = book.rendition.layout === 'pre-paginated';
  const writable = !fixed && state.marksWritable;
  const capabilities = bookCapabilities(fixed, writable);
  if (nav.outline.length > 0) capabilities.add('outline');
  if (state.positionWritable && !stale) capabilities.add('position-write');
  let viewport: FoliateViewport | undefined;
  const save = new EpubSave(archive, token, read, () => {
    if (viewport !== undefined) viewport.readingAnchor = null;
    marks.refresh();
  });
  save.motion = () => viewport?.readingAnchor ?? null;
  save.positionProtected = stale;
  const marks: BookAnnotations = new BookAnnotations(book, save, writable, (event) =>
    viewport?.emit(event),
  );
  return {
    capabilities,
    liveAnnotations: true,
    ...(stale
      ? { readingWarning: 'The saved position could not be located. It will be preserved.' }
      : {}),
    initialReadingPosition,
    descriptor: {
      get path() {
        return file.path;
      },
      get name() {
        return file.name;
      },
      fingerprint: token.sha256,
      pageCount: fixed ? book.sections.length : 0,
    },
    annotationCapabilities: {
      canCopyText: !fixed,
      readOnlyReason:
        fixed || writable ? null : { message: 'This book cannot safely store highlights.' },
    },
    getOutline: async () => nav.outline,
    listAnnotations: async (abort, sink) => {
      abort.throwIfAborted();
      sink(marks.list());
    },
    createViewport: async (): Promise<DocumentViewport> => {
      viewport = new FoliateViewport(book, nav, marks, {
        save,
        writable,
        start: initialReadingPosition,
      });
      return viewport;
    },
    createNativeEditableSession(onRevision) {
      save.onRevision = onRevision;
      return save;
    },
    close: async () => {
      book.destroy();
      save.destroy();
    },
  };
}

function bookCapabilities(fixed: boolean, writable: boolean): Set<DocumentCapability> {
  const capabilities = new Set<DocumentCapability>(['zoom']);
  if (fixed) capabilities.add('page-navigation');
  else {
    capabilities
      .add('reflow')
      .add('page-layout')
      .add('reading-colors')
      .add('existing-annotations')
      .add('text-search')
      .add('text-selection');
    if (writable) capabilities.add('annotation-write');
  }
  return capabilities;
}
