import type { OutlineItem } from '../../document-core/document.js';
import { ComicError, openComicBook, type ComicPage } from './cbz-book.js';
import { comicPageBreaks } from './cbz-io.js';
import { ComicProgress, type ComicPosition } from './cbz-position.js';
import { extract, indexZip, type Entry } from './epub-zip.js';
import { decodeFb2 } from './fb2-encoding.js';

export { ComicError };
type Book = Awaited<ReturnType<typeof openComicBook>>;

function metadata(entry: Entry | undefined): Element | null {
  if (entry === undefined || entry.size > 1024 * 1024) return null;
  try {
    const { text } = decodeFb2(extract(entry));
    if (/<!DOCTYPE|<!ENTITY/iu.test(text)) return null;
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    const root = xml.documentElement;
    if (root.tagName === 'ComicInfo' && xml.getElementsByTagName('parsererror').length === 0)
      return root;
  } catch {
    // ComicInfo is optional. Unknown encodings and corrupt metadata don't hide images.
  }
  return null;
}

function headings(root: Element | null, book: Book): OutlineItem[] {
  const outline: OutlineItem[] = [];
  for (const page of root?.querySelectorAll(':scope > Pages > Page') ?? []) {
    const image = page.getAttribute('Image') ?? '';
    const label = page.getAttribute('Bookmark')?.trim() ?? '';
    if (label === '' || !/^\d+$/u.test(image)) continue;
    const heading = book.toc[Number(image)];
    if (heading === undefined) continue;
    const { index } = book.resolveHref(heading.href);
    outline.push({
      id: `comic-${outline.length}`,
      label,
      target: { pageIndex: index },
      children: [],
    });
  }
  return outline;
}

function parse(bytes: Uint8Array): ReturnType<typeof indexZip> {
  try {
    return indexZip(bytes, 'cbz');
  } catch {
    throw new ComicError('Invalid, unsafe or unsupported comic ZIP archive.');
  }
}
export class CbzArchive {
  get pages(): readonly ComicPage[] {
    return this.book.pages;
  }
  readonly outline: readonly OutlineItem[];
  readonly rtl: boolean;
  readonly writable: boolean;
  readonly warning: string | null;
  get position(): ComicPosition | null {
    return this.progress.position;
  }
  private progress: ComicProgress;
  get bytes(): Uint8Array {
    return this.progress.bytes;
  }
  static async open(
    bytes: Uint8Array,
    signal = new AbortController().signal,
    name = 'Comic',
  ): Promise<CbzArchive> {
    signal.throwIfAborted();
    const index = parse(bytes);
    const book = await openComicBook(index.entries.values(), name, comicPageBreaks(signal));
    return new CbzArchive(bytes, index, book);
  }
  private constructor(
    bytes: Uint8Array,
    index: ReturnType<typeof indexZip>,
    private book: Book,
  ) {
    const root = metadata(
      [...index.entries.values()].find((e) => e.name.toLowerCase() === 'comicinfo.xml'),
    );
    this.rtl = root?.querySelector(':scope > Manga')?.textContent.trim() === 'YesAndRightToLeft';
    this.outline = headings(root, this.book);
    this.progress = new ComicProgress(bytes, index, this.pages);
    this.warning = this.progress.warning;
    this.writable = this.warning === null;
  }
  blob(index: number): Promise<Blob> {
    return this.book.blob(index);
  }
  snapshot(signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    return this.progress.snapshot(signal);
  }
  write(position: ComicPosition, snapshot?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    return this.progress.write(position, snapshot);
  }
  sameDirectory(other: CbzArchive): boolean {
    return this.progress.sameDirectory(other.progress);
  }
  adopt(verified: CbzArchive): void {
    // Keep measured sizes of deferred pages, but release all views of the old ZIP.
    verified.pages.forEach((page, i) => Object.assign(page, this.pages[i]));
    this.book.destroy();
    this.book = verified.book;
    this.progress = verified.progress;
  }
  destroy(): void {
    this.book.destroy();
  }
}
