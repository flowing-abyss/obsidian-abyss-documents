import type { BookTarget } from 'foliate-js/epub.js';
import { mobiPosition, parseMobiPosition } from './mobi-position.js';
import { textRange } from './publication.js';

export interface ChapterText {
  scheme: 'fb2' | 'mobi';
  id: string;
  text: string;
  node: Element;
}

function checkChapter(doc: Document, chapter: ChapterText): void {
  if (
    doc.body.getAttribute('data-book-source') !== chapter.id ||
    doc.body.textContent !== chapter.text
  ) {
    throw new Error('Book chapter no longer matches the original.');
  }
}

// An image and the text immediately after it share a scalar offset.
// At zero, a fresh chapter can also begin before the first illustration.
type Boundary = number | 'top' | undefined;

// DOM offsets count UTF-16 units. Only astral characters need an adjustment.
// Keep the two 24-scalar contexts bounded even for single-section books.
function canonicalAddress(
  { id, text, scheme }: ChapterText,
  units: number,
  start: number,
  boundary?: Boundary,
): string {
  const before = Array.from(text.slice(Math.max(0, units - 48), units))
    .slice(-24)
    .join('');
  const after = Array.from(text.slice(units, units + 48))
    .slice(0, 24)
    .join('');
  const fields = [id, start, before, after];
  if (boundary !== undefined) fields.push(boundary);
  return `${scheme}:${JSON.stringify(fields)}`;
}

function address(chapter: ChapterText, units: number, start: number, boundary?: Boundary): string {
  const canonical = canonicalAddress(chapter, units, start, boundary);
  return chapter.scheme === 'mobi'
    ? mobiPosition(chapter.id, start, boundary, canonical)
    : canonical;
}

const astral = /[\u{10000}-\u{10ffff}]/gu;

function isImage(node: Node): node is Element {
  return 'localName' in node && node.localName === 'img';
}

// Foliate also reports (block, 0). Skip XML indentation within this block
// only, stopping at an image even when it contributes no text.
function visibleStart(doc: Document, range: Range): [Node, number] {
  const { startContainer: root, startOffset: offset } = range;
  if (root.nodeType !== 1 || root === doc.body) return [root, offset];
  const block = offset === 0 ? root : root.childNodes[offset];
  if (block === undefined) return [root, offset];
  const walker = doc.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node: Node | null = block; node !== null; node = walker.nextNode()) {
    if (isImage(node)) return [node, 0];
    const first = node.nodeValue?.search(/\S/u) ?? -1;
    if (first >= 0) return [node, first];
  }
  return [root, offset];
}

// Each XML element projects to one XHTML element. Exclude the reader's
// temporary footnote button when disambiguating an image at a text boundary.
function imageNumber(doc: Document, node: Node): number | undefined {
  if (!isImage(node) || node.parentElement === doc.body) return undefined;
  return Array.from(doc.body.querySelectorAll(':not(button)')).findIndex((el) =>
    el.isSameNode(node),
  );
}

export function chapterPoint(chapter: ChapterText, range?: Range): string {
  if (range === undefined) {
    return address(chapter, 0, 0, 'top');
  }
  const doc = range.startContainer.ownerDocument;
  if (doc?.body.contains(range.startContainer) !== true) {
    throw new Error('Location outside the chapter.');
  }
  checkChapter(doc, chapter);
  const before = doc.createRange();
  before.selectNodeContents(doc.body);
  const [node, offset] = visibleStart(doc, range);
  before.setEnd(node, offset);
  if (node === doc.body && offset === 0) return address(chapter, 0, 0, 'top');
  let units = before.toString().length;
  let start = units;
  for (const match of chapter.text.matchAll(astral)) {
    if (match.index >= units) break;
    start--;
    // Foliate's line bisection can land between the halves of a surrogate pair.
    if (match.index + 1 === units) units--;
  }
  return address(chapter, units, start, imageNumber(doc, node));
}

interface Point {
  id: string;
  start: number;
  boundary: Boundary;
}

function isBoundary(value: unknown, start: number): value is Boundary {
  return value === undefined || typeof value === 'number' || (value === 'top' && start === 0);
}

function decode(href: string): Point | null {
  if (href.length > 512) return null;
  if (href.startsWith('mobi:1:')) return parseMobiPosition(href);
  try {
    const data: unknown = JSON.parse(href.slice(href.indexOf(':') + 1));
    if (!Array.isArray(data)) return null;
    const fields: unknown[] = data;
    const [id, start, , , boundary] = fields;
    if (
      typeof id !== 'string' ||
      typeof start !== 'number' ||
      !Number.isSafeInteger(start) ||
      start < 0
    )
      return null;
    if (!isBoundary(boundary, start)) return null;
    return { id, start, boundary };
  } catch {
    return null;
  }
}

function validImage(
  chapter: ChapterText,
  image: number,
  units: number,
  hasImage: (element: Element) => boolean,
): boolean {
  if (!Number.isSafeInteger(image) || image < 1) return false;
  const node = chapter.node.getElementsByTagName('*')[image - 1];
  if (node === undefined || !hasImage(node)) return false;
  const before = chapter.node.ownerDocument.createRange();
  before.selectNodeContents(chapter.node);
  before.setEndBefore(node);
  return before.toString().length === units;
}

function resolveImage(doc: Document, chapter: ChapterText, image: number, href: string): Range {
  const el = doc.body.querySelectorAll(':not(button)')[image];
  if (el?.localName !== 'img') throw new Error('Missing Book illustration.');
  const range = doc.createRange();
  range.setStart(el, 0);
  if (chapterPoint(chapter, range) !== href) throw new Error('Book illustration moved.');
  return range;
}

function resolve(
  chapter: ChapterText,
  { start, boundary }: Point,
  atEnd: boolean,
  doc: Document,
): Range {
  checkChapter(doc, chapter);
  // Indentation before the first block has no client rect for Foliate to scroll to.
  if (boundary === 'top') {
    const top = doc.createRange();
    top.setStart(doc.body, 0);
    return top;
  }
  let range = textRange(doc, atEnd ? start - 1 : start, start);
  // At the end of a paragraph textRange prefers the next text node, which
  // may only contain XML indentation. A non-breaking space, however, can
  // occupy a paragraph of its own at the start of the next page.
  if (
    start > 0 &&
    range.startOffset === 0 &&
    /^[ \t\r\n]+$/u.test(range.startContainer.nodeValue ?? '')
  ) {
    range = textRange(doc, start - 1, start);
  }
  range.collapse(false);
  return range;
}

function offsetUnits(text: string, start: number): number {
  let units = start;
  for (const match of text.matchAll(astral)) {
    if (match.index >= units) break;
    units++;
  }
  return units;
}

export function resolvePoint(
  chapters: readonly ChapterText[],
  href: string,
  hasImage: (element: Element) => boolean,
): BookTarget | null {
  const data = decode(href);
  if (data === null) return null;
  const { id, start, boundary } = data;
  const index = chapters.findIndex((c) => c.id === id);
  const chapter = chapters[index];
  if (chapter === undefined) return null;
  const units = offsetUnits(chapter.text, start);
  const encode = href.startsWith('mobi:[') ? canonicalAddress : address;
  if (units > chapter.text.length || encode(chapter, units, start, boundary) !== href) return null;
  if (typeof boundary === 'number') {
    if (!validImage(chapter, boundary, units, hasImage)) return null;
    const expected = address(chapter, units, start, boundary);
    return { index, anchor: (doc) => resolveImage(doc, chapter, boundary, expected) };
  }
  if (chapter.text.length === 0) return { index, anchor: 0 };
  return {
    index,
    anchor: (doc) => resolve(chapter, data, units === chapter.text.length, doc),
  };
}
