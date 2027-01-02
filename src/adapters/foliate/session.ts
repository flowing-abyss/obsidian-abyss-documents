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
import { epubFormat, fb2Format, mobiFormat, type BookFormat } from './book-format.js';
import { markSection, type FoliateBook } from './book.js';
import type { EpubArchive } from './epub-archive.js';
import type { EpubState } from './epub-state.js';
import type { Fb2Source } from './fb2-source.js';
import type { MobiSource } from './mobi-source.js';
import { Navigation } from './navigation.js';
import { point } from './publication.js';
import { BookSave, savedLocation } from './save.js';
import { FoliateViewport } from './viewport.js';
type Source<A> = { archive: A; token: BaseToken };

interface BookSession<A> extends DocumentSession {
  createNativeEditableSession(onRevision: (revision: number) => void): BookSave<A>;
}

type BookSurface = DocumentViewport &
  Pick<FoliateViewport, 'emit' | 'clearReadingAnchor' | 'readingAnchor'>;
type BookViewport = new (...args: ConstructorParameters<typeof FoliateViewport>) => BookSurface;

export abstract class BookAdapter<A> implements DocumentAdapter {
  abstract readonly id: string;
  protected abstract readonly format: BookFormat<A>;
  protected readonly viewport: BookViewport = FoliateViewport;
  protected abstract readonly openError: string;
  constructor(private readonly vault: Pick<Vault, 'readBinary'>) {}
  supports(file: TFile): boolean {
    return file.extension.toLowerCase() === this.id;
  }
  async open(file: TFile, signal: AbortSignal): Promise<BookSession<A>> {
    const read = async (): Promise<Source<A>> => {
      const bytes = new Uint8Array(await this.vault.readBinary(file));
      const token = await baseTokenFor(bytes, file.stat.mtime);
      return { archive: this.format.parse(bytes), token };
    };
    signal.throwIfAborted();
    try {
      const { archive, token } = await read();
      signal.throwIfAborted();
      const book = await this.format.open(archive);
      try {
        signal.throwIfAborted();
        return await createSession(
          book,
          file,
          { format: this.format, archive, token, read, Viewport: this.viewport },
          signal,
        );
      } catch (error) {
        book.destroy();
        throw error;
      }
    } catch (cause) {
      signal.throwIfAborted();
      throw new DocumentOpenError(file.path, this.openError, cause);
    }
  }
}

export class EpubAdapter extends BookAdapter<EpubArchive> {
  readonly id = 'epub';
  protected readonly format = epubFormat;
  protected readonly openError =
    'Could not open EPUB. Check for damaged files, mixed layouts or copy protection.';
}

export class Fb2Adapter extends BookAdapter<Fb2Source> {
  readonly id = 'fb2';
  protected readonly format = fb2Format;
  protected readonly openError =
    'Could not open FB2. Check the XML structure and declared character encoding.';
}

export class MobiAdapter extends BookAdapter<MobiSource> {
  static readonly extensions = ['mobi', 'prc', 'azw3'];
  readonly id = 'mobi';
  protected readonly format = mobiFormat;
  protected readonly openError =
    'Could not open MOBI. Check for damaged files, fixed layout or copy protection.';
  override supports(file: TFile): boolean {
    return MobiAdapter.extensions.includes(file.extension.toLowerCase());
  }
}

async function createSession<A>(
  book: FoliateBook,
  file: TFile,
  {
    format,
    archive,
    token,
    read,
    Viewport,
  }: Source<A> & { Viewport: BookViewport; format: BookFormat<A>; read: () => Promise<Source<A>> },
  signal: AbortSignal,
): Promise<BookSession<A>> {
  const nav = new Navigation(book);
  const state = format.state(archive);
  const initialReadingPosition = await savedLocation(book, state.position);
  signal.throwIfAborted();
  const stale = state.position !== null && initialReadingPosition === null;
  const fixed = book.rendition.layout === 'pre-paginated';
  const writable = !fixed && state.marksWritable;
  const capabilities = bookCapabilities(fixed, writable, Viewport === FoliateViewport);
  if (nav.outline.length > 0) capabilities.add('outline');
  if (state.positionWritable && !stale) capabilities.add('position-write');
  let viewport: BookSurface | undefined;
  const save = new BookSave(format, { archive, token, book }, read, () => {
    viewport?.clearReadingAnchor();
    marks.refreshOrder();
  });
  save.motion = () => viewport?.readingAnchor ?? null;
  save.positionProtected = stale;
  const marks: BookAnnotations = new BookAnnotations(book, save, writable, (event) =>
    viewport?.emit(event),
  );
  const warning = readingWarning(book, state, stale);
  return {
    capabilities,
    liveAnnotations: true,
    ...(warning === null ? {} : { readingWarning: warning }),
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
        fixed || writable ? null : { message: 'This document cannot safely store highlights.' },
    },
    getOutline: async () => nav.outline,
    sectionLocation: (section) =>
      book.sections[section] === undefined
        ? undefined
        : { coordinateSpace: 'text', section, address: point(book, section) },
    listAnnotations: async (abort, sink) => {
      abort.throwIfAborted();
      sink(marks.list());
    },
    createViewport: async (): Promise<DocumentViewport> => {
      viewport = new Viewport(book, nav, marks, {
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

function bookCapabilities(
  fixed: boolean,
  writable: boolean,
  paginated: boolean,
): Set<DocumentCapability> {
  const capabilities = new Set<DocumentCapability>(['zoom']);
  if (fixed) capabilities.add('page-navigation');
  else {
    capabilities.add('reflow').add('existing-annotations').add('text-search').add('text-selection');
    if (paginated) capabilities.add('page-layout').add('reading-colors');
    if (writable) capabilities.add('annotation-write');
  }
  return capabilities;
}

function readingWarning(book: FoliateBook, state: EpubState, stale: boolean): string | null {
  if (book.sections[0]?.sourceText !== undefined && !state.marksWritable)
    return 'This document has unsupported metadata. Highlights and reading progress cannot be saved.';
  if (
    book.sections[0]?.sourceText !== undefined &&
    state.marks.some((mark) => markSection(book, mark) < 0)
  )
    return 'Some highlights no longer match the text. They will be preserved as read-only.';
  return stale ? 'The saved position could not be located. It will be preserved.' : null;
}
