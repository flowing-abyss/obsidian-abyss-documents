import { Platform, type TFile, type Vault } from 'obsidian';
import type {
  DocumentAdapter,
  DocumentCapability,
  DocumentSession,
  OutlineItem,
} from '../../document-core/document.js';
import { DocumentOpenError } from '../../document-core/errors.js';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { CbzArchive, ComicError } from './cbz-archive.js';
import { ComicAnchors } from './cbz-layout.js';
import { CbzSave } from './cbz-save.js';
import { ComicRaster, ComicViewport } from './cbz-viewport.js';

interface ComicSession extends DocumentSession {
  getOutline(): Promise<readonly OutlineItem[]>;
  renderPagePreview(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
  ): Promise<void>;
  createNativeEditableSession(onRevision: (revision: number) => void): CbzSave | null;
}
const MiB = 1024 ** 2;
export function comicLimits(): { read: number; write: number; import: number } {
  return Platform.isMobile
    ? { read: 128, write: 80, import: 80 }
    : { read: 512, write: 256, import: 256 };
}

export function comicContainer(bytes: Uint8Array): 'zip' | 'rar4' | 'rar5' {
  const starts = (...prefix: number[]): boolean => prefix.every((value, i) => value === bytes[i]);
  if (starts(80, 75, 3, 4) || starts(80, 75, 5, 6)) return 'zip';
  if (starts(82, 97, 114, 33, 26, 7, 0)) return 'rar4';
  if (starts(82, 97, 114, 33, 26, 7, 1, 0)) return 'rar5';
  throw new ComicError('Unknown comic format. Choose a ZIP or RAR archive.');
}

function checkSize(size: number): void {
  const { read } = comicLimits();
  if (size > read * MiB)
    throw new ComicError(`This comic exceeds the ${read} MiB reading limit on this device.`);
}
function warningFor(archive: CbzArchive, file: TFile): string | null {
  if (file.extension.toLowerCase() !== 'cbz')
    return 'This ZIP is read-only. Rename it to .cbz to save your reading position.';
  const { write } = comicLimits();
  if (archive.bytes.length + (archive.position === null ? 32 : 0) > write * MiB)
    return `This comic exceeds the ${write} MiB limit for saving reading positions.`;
  return archive.warning;
}

export class ComicAdapter implements DocumentAdapter {
  static readonly extensions = ['cbz', 'cbr'];
  readonly id = 'cbz';
  private readonly anchors = new ComicAnchors();
  constructor(private readonly vault: Pick<Vault, 'readBinary'>) {}
  supports(file: TFile): boolean {
    return ComicAdapter.extensions.includes(file.extension.toLowerCase());
  }
  async open(file: TFile, signal: AbortSignal): Promise<ComicSession> {
    signal.throwIfAborted();
    try {
      checkSize(file.stat.size);
      const bytes = new Uint8Array(await this.vault.readBinary(file));
      signal.throwIfAborted();
      checkSize(bytes.length);
      if (comicContainer(bytes) !== 'zip')
        throw new ComicError(
          'RAR comic detected. Extract it locally and save the images as a ZIP with a .cbz extension.',
        );
      const token = await baseTokenFor(bytes, file.stat.mtime);
      signal.throwIfAborted();
      return this.session(file, new CbzArchive(bytes, file.name), token);
    } catch (cause) {
      signal.throwIfAborted();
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
      ...(warning === null ? {} : { readingWarning: warning }),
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
