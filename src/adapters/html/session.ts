import type { BookHeading, BookTarget } from 'foliate-js/epub.js';
import type { TFile } from 'obsidian';
import type { BookFormat } from '../foliate/book-format.js';
import type { FoliateBook } from '../foliate/book.js';
import { BookAdapter } from '../foliate/session.js';
import { parseHtmlPosition } from './position.js';
import { projectHtml } from './projection.js';
import { HtmlSource } from './source.js';
import { HtmlViewport } from './viewport.js';

// The detached snapshot and the mounted copy each have a fixed heading list.
const headingLists = new WeakMap<Document, NodeListOf<Element>>();

function headings(doc: Document): NodeListOf<Element> {
  const cached = headingLists.get(doc);
  if (cached !== undefined) return cached;
  const list = doc.querySelectorAll('h1,h2,h3,h4,h5,h6');
  headingLists.set(doc, list);
  return list;
}

function outline(doc: Document): BookHeading[] {
  const roots: BookHeading[] = [];
  const stack: Array<{ depth: number; items: BookHeading[] }> = [];
  for (const [index, heading] of headings(doc).entries()) {
    const label = heading.textContent.trim().replace(/\s+/gu, ' ');
    if (label === '' || heading.closest('[hidden],[aria-hidden=true]') !== null) continue;
    const depth = Number(heading.localName.slice(1));
    while ((stack[stack.length - 1]?.depth ?? 0) >= depth) stack.pop();
    const subitems: BookHeading[] = [];
    (stack[stack.length - 1]?.items ?? roots).push({
      label,
      href: `heading:${String(index)}`,
      subitems,
    });
    stack.push({ depth, items: subitems });
  }
  return roots;
}

function fragment(href: string): string {
  const id = href.slice(1);
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

function findFragment(doc: Document, id: string): Element | number | null {
  const target =
    doc.getElementById(id) ??
    Array.from(doc.getElementsByName(id)).find((el) => el.localName === 'a');
  const fallback = id.toLowerCase() === 'top' ? 0 : null;
  return id === '' ? 0 : (target ?? fallback);
}

function resolveHref(href: string): BookTarget | null {
  if (href.startsWith('#')) return { index: 0, anchor: (doc) => findFragment(doc, fragment(href)) };
  if (/^heading:\d+$/u.test(href)) {
    const index = Number(href.slice(8));
    return { index: 0, anchor: (doc) => headings(doc).item(index) };
  }
  return parseHtmlPosition(href) === null ? null : { index: 0 };
}

function publication(doc: Document): FoliateBook {
  const sourceText = doc.body.textContent;
  if (sourceText.trim() === '' && doc.body.querySelector('img[src],svg') === null)
    throw new Error('This snapshot has no static content.');
  return {
    dir: doc.documentElement.dir === 'rtl' ? 'rtl' : 'ltr',
    rendition: {},
    toc: outline(doc),
    sections: [
      {
        id: 'body',
        size: sourceText.length,
        sourceText,
        resolveHref: (href) => href,
        createDocument: async () => doc,
      },
    ],
    resolveHref,
    destroy() {
      /* The detached snapshot has no resource URLs to release. */
    },
  };
}

const htmlFormat: BookFormat<HtmlSource> = {
  projectsPublicationOnly: true,
  parse: (bytes, previous) => new HtmlSource(bytes, projectHtml, previous),
  open: async (source) => publication(source.doc),
  state: ({ state }) => {
    if (state.marksWritable) return state;
    // The old offset can still match a duplicate passage. Keep unverified
    // quotes and comments in the list without assigning them to a section.
    return {
      ...state,
      position: null,
      marks: state.marks.map((mark) => ({ ...mark, source: '' })),
    };
  },
  write: (source, position, marks, signal) => source.write(position, marks, signal),
  same: (left, right) => left.samePublication(right),
};

export class HtmlAdapter extends BookAdapter<HtmlSource> {
  static readonly extensions = ['html', 'htm'];
  readonly id = 'html';
  protected readonly format = htmlFormat;
  protected override readonly viewport = HtmlViewport;
  protected readonly openError =
    'Could not open this HTML snapshot. Save a UTF-8 copy with static text or embedded images.';
  override supports(file: TFile): boolean {
    return HtmlAdapter.extensions.includes(file.extension.toLowerCase());
  }
}
