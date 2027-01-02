import type { EPUB } from 'foliate-js/epub.js';
import { EpubArchive } from './epub-archive.js';
import { readPosition } from './epub-state.js';
import { openPublication } from './publication.js';

interface EpubPreview {
  kind: 'epub';
  sections: string[];
  initialSection: number;
  chapter(index: number): Promise<string>;
}

function initialSection(book: EPUB, archive: EpubArchive): number {
  const saved = readPosition(archive)?.value;
  if (saved != null) {
    try {
      const { index } = book.resolveCFI(saved);
      if (book.sections[index] !== undefined) return index;
    } catch {
      // A stale position must not hide a readable book.
    }
  }
  return Math.max(
    0,
    book.sections.findIndex((section) => section.linear !== 'no'),
  );
}

function paragraphs(doc: Document): string {
  const body = doc.body;
  for (const hidden of body.querySelectorAll(
    '[hidden],[aria-hidden=true],script,style,svg,template',
  ))
    hidden.remove();
  // Preserve inline formatting boundaries without turning XHTML source line breaks into paragraphs.
  const text = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
  for (let node = text.nextNode(); node !== null; node = text.nextNode())
    node.nodeValue = node.nodeValue?.replace(/\s+/gu, ' ') ?? '';
  for (const block of body.querySelectorAll(
    'p,br,div,section,h1,h2,h3,h4,h5,h6,li,blockquote,pre,tr',
  )) {
    block.before('\n');
    block.after('\n');
  }
  return body.textContent
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n\n');
}

export async function openEpubPreview(
  bytes: ArrayBuffer,
  signal: AbortSignal,
): Promise<EpubPreview> {
  const archive = new EpubArchive(new Uint8Array(bytes));
  const book = await openPublication(archive);
  if (signal.aborted) {
    book.destroy();
    signal.throwIfAborted();
  }
  signal.addEventListener(
    'abort',
    () => {
      book.destroy();
    },
    { once: true },
  );
  return {
    kind: 'epub',
    sections: book.sections.map((section) => section.id),
    initialSection: initialSection(book, archive),
    async chapter(index) {
      signal.throwIfAborted();
      const section = book.sections[index];
      if (section === undefined) throw new RangeError('Unknown EPUB section.');
      const doc = await section.createDocument();
      signal.throwIfAborted();
      return paragraphs(doc);
    },
  };
}
