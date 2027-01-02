import type { BookHeading, BookTarget } from 'foliate-js/epub.js';
import { MOBI, type MobiPublication } from 'foliate-js/mobi.js';
import type { FoliateBook } from './book.js';
import { chapterPoint, resolvePoint, type ChapterText } from './chapter-location.js';
import { MobiProjection, type ChapterImages } from './mobi-projection.js';
import type { MobiSource } from './mobi-source.js';

interface Chapter extends ChapterText {
  images: ChapterImages;
  ordinal: number;
  size: number;
}

function section({ node, id, text, size, images }: Chapter): FoliateBook['sections'][number] {
  let url: string | undefined;
  return {
    id,
    size,
    sourceText: text,
    linear: node.getAttribute('role') === 'doc-footnote' ? 'no' : 'yes',
    resolveHref: (href) => href,
    createDocument: async (mode) => {
      if (mode !== 'text') images.load();
      return node.ownerDocument.cloneNode(true) as Document;
    },
    load() {
      if (url === undefined) {
        images.load();
        const xml = new XMLSerializer()
          .serializeToString(node.ownerDocument.documentElement)
          .replaceAll('\r', '&#13;');
        url = URL.createObjectURL(new Blob([xml], { type: 'application/xhtml+xml' }));
      }
      return url;
    },
    unload() {
      if (url !== undefined) URL.revokeObjectURL(url);
      images.unload();
      url = undefined;
    },
  };
}

// MOBI6 is one HTML document split at page breaks. Only the first
// fragment retains the outer direction, even if it has no visible text.
function readingDirection(
  kf8: boolean,
  body: HTMLElement,
  ordinal: number,
  inherited: string,
): string {
  if (kf8) return inherited;
  if (body.dir === '') body.dir = inherited;
  return ordinal === 0 ? body.dir : inherited;
}

async function chaptersOf(
  book: MobiPublication,
  projection: MobiProjection,
  kf8: boolean,
): Promise<{ chapters: Chapter[]; dir: string }> {
  const chapters: Chapter[] = [];
  let offset = 0;
  let dir = book.dir ?? 'ltr';
  for (const [ordinal, entry] of book.sections.entries()) {
    if (!('createDocument' in entry)) continue;
    const id = kf8 ? `skel:${String(ordinal)}` : `filepos:${String(offset)}`;
    offset += entry.size;
    // KF8 shares a streaming decompressor between sections. Read in spine order.
    const { node, images } = projection.project(await entry.createDocument(), id);
    dir = readingDirection(kf8, node.ownerDocument.body, ordinal, dir);
    const text = node.textContent;
    if (text.trim() === '' && node.querySelector('img') === null) continue;
    chapters.push({ id, scheme: 'mobi', size: entry.size, node, images, text, ordinal });
  }
  if (chapters.length === 0) throw new Error('No readable MOBI chapters.');
  return { chapters, dir };
}

function headings(items: BookHeading[], links: Map<string, string>): BookHeading[] {
  return items.map(({ label, href, subitems }) => {
    const title = label.trim() !== '' ? label.trim() : (links.get(href ?? '') ?? '');
    if (href != null) links.set(href, title);
    return { label: title, href: href ?? null, subitems: headings(subitems ?? [], links) };
  });
}

// MOBI6 inserts an empty filepos anchor before the line. KF8 can target the line itself.
function targetsLine(anchor: Element, line: Element): boolean {
  const marker = line.previousElementSibling;
  return anchor === line || (marker?.localName === 'a' && anchor === marker);
}

function numberedNote(root: Element, label: string, target: Element): boolean {
  const first = root.querySelector('p');
  if (first === null || !targetsLine(target, first)) return false;
  const number = first.textContent.trim();
  if (!/^\d{1,4}$/u.test(number) || (label !== number && label !== `[${number}]`)) return false;
  if (root.querySelector('h1,h2,h3,h4,h5,h6,[data-book-href]') !== null) return false;
  const prefix = root.ownerDocument.createRange();
  prefix.setStart(root, 0);
  prefix.setEndBefore(first);
  return prefix.toString().trim() === '';
}

type LinkPoint = { index: number; chapter: Element; element: Element };

function identifyNote(link: Element, target: LinkPoint, points: Map<string, LinkPoint>): void {
  const label = link.textContent.trim();
  // Only a dedicated, numbered note can be removed from the reading progression.
  if (numberedNote(target.chapter, label, target.element)) {
    target.chapter.setAttribute('role', 'doc-footnote');
    return;
  }
  // A KF8 note's own number can link to a span inside the original reference.
  // Treating both directions as references would add a button inside that link.
  const back = target.element.querySelector('[data-book-href]');
  if (back?.textContent.trim() !== label) return;
  const point = points.get(back.getAttribute('data-book-href') ?? '');
  if (point !== undefined && link.contains(point.element))
    back.setAttribute('role', 'doc-backlink');
}

function identifyLinks(chapters: Chapter[], points: Map<string, LinkPoint>): void {
  for (const [index, chapter] of chapters.entries()) {
    for (const link of chapter.node.querySelectorAll('[data-book-href]')) {
      const target = points.get(link.getAttribute('data-book-href') ?? '');
      if (target === undefined) {
        link.removeAttribute('data-book-href');
        link.removeAttribute('tabindex');
        link.removeAttribute('role');
        continue;
      }
      if (link.getAttribute('role') === 'doc-noteref' && target.index > index)
        identifyNote(link, target, points);
    }
  }
}

async function linkTargets(
  book: MobiPublication,
  chapters: Chapter[],
  links: Map<string, string>,
  kf8: boolean,
): Promise<Map<string, BookTarget>> {
  const targets = new Map<string, BookTarget>();
  const points = new Map<string, LinkPoint>();
  for (const href of links.keys()) {
    if (kf8 !== href.startsWith('kindle:pos:')) continue;
    const target = await book.resolveHref(href);
    const index = chapters.findIndex((c) => c.ordinal === target?.index);
    const chapter = chapters[index];
    if (chapter === undefined || typeof target?.anchor !== 'function') continue;
    // A valid record offset can still land in markup omitted from the reading surface.
    const element = target.anchor(chapter.node.ownerDocument);
    if (element === null || typeof element === 'number' || !('localName' in element)) continue;
    points.set(href, { index, chapter: chapter.node, element });
    targets.set(href, { ...target, index });
  }
  identifyLinks(chapters, points);
  return targets;
}

async function navigation(
  book: MobiPublication,
  chapters: Chapter[],
  projection: MobiProjection,
  kf8: boolean,
): Promise<{ toc: BookHeading[]; targets: Map<string, BookTarget> }> {
  const { links } = projection;
  const toc = headings(book.toc ?? [], links);
  const targets = await linkTargets(book, chapters, links, kf8);
  if (toc.length === 0) {
    chapters.forEach(({ node }, index) => {
      for (const [i, h] of node.querySelectorAll('h1,h2,h3,h4,h5,h6').entries()) {
        const href = ['heading', index, i].join(':');
        toc.push({ label: h.textContent.trim(), href });
        h.setAttribute('data-mobi-heading', href);
        targets.set(href, {
          index,
          anchor: (doc) => doc.querySelector(`[data-mobi-heading="${href}"]`),
        });
      }
    });
  }
  return { toc, targets };
}

// Foliate retries malformed KF8 XHTML as HTML only in loadSection. The text
// projection needs the same fallback without loading any publisher resources.
function chapterParser(parser: DOMParser): DOMParser {
  return {
    parseFromString(source, type) {
      const doc = parser.parseFromString(source, type);
      if (doc.querySelector('parsererror') !== null)
        return parser.parseFromString(source, 'text/html');
      return doc;
    },
  };
}

export async function openMobi(source: MobiSource): Promise<FoliateBook> {
  // Foliate uses unzlib only for FONT records. Never inflate a publisher font via an image link.
  const parser = new MOBI({ unzlib: () => new Uint8Array() });
  const book = await parser.open(new Blob([Uint8Array.from(source.publicationBytes())]));
  const projection = new MobiProjection(source);
  try {
    if (book.rendition?.layout === 'pre-paginated')
      throw new Error('Fixed-layout MOBI is unsupported.');
    const kf8 = parser.headers.mobi.version >= 8;
    if (kf8) book.parser = chapterParser(book.parser);
    const { chapters, dir } = await chaptersOf(book, projection, kf8);
    const { toc, targets } = await navigation(book, chapters, projection, kf8);
    const sections = chapters.map(section);
    return {
      dir,
      rendition: {},
      toc,
      sections,
      point(index, range) {
        const chapter = chapters[index];
        if (chapter === undefined) throw new Error('Unknown MOBI chapter.');
        return chapterPoint(chapter, range);
      },
      resolveHref(href) {
        return href.startsWith('mobi:')
          ? resolvePoint(chapters, href, (el) => el.localName === 'img')
          : (targets.get(href) ?? null);
      },
      destroy() {
        for (const entry of sections) entry.unload?.();
      },
    };
  } finally {
    book.destroy();
  }
}
