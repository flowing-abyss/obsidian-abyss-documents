import type { OutlineItem } from '../../document-core/document.js';
import { ComicError, openComicBook, type ComicPage } from './cbz-book.js';
import { ComicProgress, type ComicPosition } from './cbz-position.js';
import { extract, indexZip, type Entry } from './epub-zip.js';
import { decodeFb2 } from './fb2-encoding.js';

export { ComicError };
type Book = ReturnType<typeof openComicBook>;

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
  readonly pages: readonly ComicPage[];
  readonly outline: readonly OutlineItem[];
  readonly rtl: boolean;
  readonly writable: boolean;
  readonly warning: string | null;
  readonly position: ComicPosition | null;
  private readonly book: Book;
  private readonly progress: ComicProgress;
  constructor(
    readonly bytes: Uint8Array,
    name = 'Comic',
  ) {
    const index = parse(bytes);
    this.book = openComicBook(index.entries.values(), name);
    this.pages = this.book.pages;
    const root = metadata(
      [...index.entries.values()].find((e) => e.name.toLowerCase() === 'comicinfo.xml'),
    );
    this.rtl = root?.querySelector(':scope > Manga')?.textContent.trim() === 'YesAndRightToLeft';
    this.outline = headings(root, this.book);
    this.progress = new ComicProgress(bytes, index, this.pages);
    this.position = this.progress.position;
    this.warning = this.progress.warning;
    this.writable = this.warning === null;
  }
  blob(index: number): Promise<Blob> {
    return this.book.blob(index);
  }
  write(position: ComicPosition): Uint8Array {
    return this.progress.write(position);
  }
  sameSource(other: CbzArchive): boolean {
    return this.progress.sameSource(other.progress);
  }
  destroy(): void {
    this.book.destroy();
  }
}
