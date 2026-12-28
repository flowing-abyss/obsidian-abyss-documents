import type { TFile } from 'obsidian';
import type {
  DocumentAdapter,
  DocumentCapability,
  DocumentSession,
  OutlineItem,
  ReadingPositionPolicy,
} from '../../document-core/document.js';
import { DocumentOpenError } from '../../document-core/errors.js';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import { conversionOffer, localConversion, type ComicVault } from './cbr-import.js';
import { CbzArchive, ComicError } from './cbz-archive.js';
import { checkComicFile, checkSize, comicLimits, MiB, readComic } from './cbz-io.js';
import { ComicAnchors } from './cbz-layout.js';
import { CbzSave } from './cbz-save.js';
import { ComicRaster, ComicViewport } from './cbz-viewport.js';
export { comicLimits } from './cbz-io.js';

interface ComicSession extends DocumentSession {
  getOutline(): Promise<readonly OutlineItem[]>;
  renderPagePreview(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
  ): Promise<void>;
  createNativeEditableSession(onRevision: (revision: number) => void): CbzSave | null;
}
export function comicContainer(bytes: Uint8Array): 'zip' | 'rar4' | 'rar5' {
  const starts = (...prefix: number[]): boolean => prefix.every((value, i) => value === bytes[i]);
  if (starts(80, 75, 3, 4) || starts(80, 75, 5, 6)) return 'zip';
  if (starts(82, 97, 114, 33, 26, 7, 0)) return 'rar4';
  if (starts(82, 97, 114, 33, 26, 7, 1, 0)) return 'rar5';
  throw new ComicError('Unknown comic format. Choose a ZIP or RAR archive.');
}

function warningFor(archive: CbzArchive, file: TFile): string | null {
  if (file.extension.toLowerCase() !== 'cbz')
    return 'This ZIP is read-only. Rename it to .cbz to save your reading position.';
  return archive.warning;
}

function minimumInterval(bytes: number): number {
  if (bytes < 8 * MiB) return 10_000;
  if (bytes < 64 * MiB) return 20_000;
  if (bytes < 128 * MiB) return 30_000;
  return 60_000;
}

function positionPolicy(file: TFile): ReadingPositionPolicy {
  return {
    idleMs: 5_000,
    maximumWaitMs: 30_000,
    repeatInterval(duration) {
      return Math.min(120_000, Math.max(minimumInterval(file.stat.size), 3 * duration));
    },
  };
}

export class ComicAdapter implements DocumentAdapter {
  static readonly extensions = ['cbz', 'cbr'];
  readonly id = 'cbz';
  private readonly anchors = new ComicAnchors();
  constructor(private readonly vault: ComicVault) {}
  supports(file: TFile): boolean {
    return ComicAdapter.extensions.includes(file.extension.toLowerCase());
  }
  async open(file: TFile, signal: AbortSignal): Promise<ComicSession> {
    signal.throwIfAborted();
    try {
      const path = file.path;
      const { bytes, token } = await readComic(this.vault, file, signal);
      signal.throwIfAborted();
      const container = comicContainer(bytes);
      checkSize(bytes.length, container !== 'zip');
      if (container === 'rar5')
        throw new ComicError(`RAR5 import is unsupported. ${localConversion}`);
      if (container === 'rar4')
        throw conversionOffer(this.vault, { file, path, token }, comicLimits().import * MiB);
      const archive = await CbzArchive.open(bytes, signal, file.name);
      try {
        signal.throwIfAborted();
        checkComicFile(this.vault, file, path, token);
        return this.session(file, archive, token);
      } catch (cause) {
        archive.destroy();
        throw cause;
      }
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof DocumentOpenError) throw cause;
      throw new DocumentOpenError(
        file.path,
        cause instanceof ComicError ? cause.message : 'Could not open the comic archive.',
        cause,
      );
    }
  }
  private session(file: TFile, archive: CbzArchive, token: BaseToken): ComicSession {
    const warning = warningFor(archive, file);
    const writable = (): boolean => warning === null && file.extension.toLowerCase() === 'cbz';
    const capabilities = new Set<DocumentCapability>([
      'page-navigation',
      'page-layout',
      'page-previews',
      'zoom',
    ]);
    if (archive.outline.length > 0) capabilities.add('outline');
    const readOnly = new Set(capabilities);
    if (writable()) capabilities.add('position-write');
    const raster = new ComicRaster(archive);
    const start = archive.position;
    const anchors = this.anchors;
    const initialReadingPosition =
      start === null ? null : anchors.location(start, archive.pages[start.pageIndex]);
    return {
      get capabilities() {
        return writable() ? capabilities : readOnly;
      },
      initialReadingPosition,
      ...(warning === null
        ? { readingPositionPolicy: positionPolicy(file) }
        : { readingWarning: warning }),
      readingDirection: archive.rtl ? 'rtl' : 'ltr',
      descriptor: {
        get name() {
          return file.name;
        },
        get path() {
          return file.path;
        },
        fingerprint: token.sha256,
        pageCount: archive.pages.length,
      },
      getOutline: async () => archive.outline,
      renderPagePreview: (index, canvas, signal) => raster.draw(index, canvas, signal),
      createViewport: async () => new ComicViewport(archive, anchors, raster),
      createNativeEditableSession: (onRevision) =>
        writable()
          ? new CbzSave(
              archive,
              token,
              (location) => (writable() ? anchors.resolve(location) : null),
              onRevision,
            )
          : null,
      close: async () => {
        raster.stop();
        archive.destroy();
      },
    };
  }
}
