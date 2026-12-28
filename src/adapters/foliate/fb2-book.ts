import type { BookHeading, BookTarget } from 'foliate-js/epub.js';
import type { FoliateBook } from './book.js';
import { chapterPoint, resolvePoint, type ChapterText } from './chapter-location.js';
import { Fb2Projection } from './fb2-projection.js';

interface Chapter extends ChapterText {
  node: Element;
  notes: boolean;
}

function chaptersOf(root: Element, projection: Fb2Projection): Chapter[] {
  const bodies = Array.from(root.children).filter(
    (el) => el.localName === 'body' && el.namespaceURI === root.namespaceURI,
  );
  const chapters = bodies.flatMap((body, b) =>
    Array.from(body.children, (node, i) => ({
      scheme: 'fb2' as const,
      id: `/body[${b + 1}]/*[${i + 1}]`,
      text: node.textContent,
      node,
      notes: b > 0 && body.hasAttribute('name'),
    })),
  );
  // Assign XML paths before skipping standalone images with no usable binary.
  const readable = chapters.filter(
    ({ node }) => node.localName !== 'image' || projection.hasImage(node),
  );
  if (!readable.some((c) => !c.notes)) throw new Error('Missing FB2 body.');
  return readable;
}

function titleLabel(node: Element): string {
  const lines = Array.from(node.children, (part) => part.textContent);
  return (lines.length === 0 ? node.textContent : lines.join(' ')).replace(/\s+/gu, ' ').trim();
}

function headingList(
  parent: Element | null,
  children: Map<Element | null, BookHeading[]>,
  toc: BookHeading[],
): BookHeading[] {
  for (let ancestor = parent; ancestor !== null; ancestor = ancestor.parentElement) {
    const list = children.get(ancestor);
    if (list !== undefined) return list;
  }
  return toc;
}

class Contents {
  readonly toc: BookHeading[] = [];
  readonly ids = new WeakMap<Element, string>();
  readonly targets = new Map<string, BookTarget | null>();

  private register(el: Element, index: number, href: string): void {
    if (this.targets.has(href)) {
      this.targets.set(href, null);
      return;
    }
    const id = this.ids.get(el) ?? `fb2-${this.targets.size}`;
    this.ids.set(el, id);
    this.targets.set(href, {
      index,
      anchor(doc) {
        const target = doc.getElementById(id);
        if (target === null) throw new Error('Missing FB2 link destination.');
        return target;
      },
    });
  }

  add({ node, notes }: Chapter, index: number): void {
    for (const element of [node, ...node.querySelectorAll('[id]')]) {
      if (element.id !== '') this.register(element, index, `#${element.id}`);
    }
    if (notes) return;
    const parents = new Map<Element | null, BookHeading[]>();
    for (const title of [node, ...node.getElementsByTagNameNS(node.namespaceURI, 'title')]) {
      if (title.localName !== 'title') continue;
      const label = titleLabel(title);
      if (label === '') continue;
      const href = `toc:${this.targets.size}`;
      this.register(title, index, href);
      const items = headingList(title.parentElement, parents, this.toc);
      const subitems: BookHeading[] = [];
      items.push({ label, href, subitems });
      parents.set(title.parentElement, subitems);
    }
  }
}

function section(chapter: Chapter, projection: Fb2Projection): FoliateBook['sections'][number] {
  const { node, id, text, notes } = chapter;
  let url: string | undefined;
  return {
    id,
    sourceText: text,
    size: new TextEncoder().encode(text).length,
    linear: notes ? 'no' : 'yes',
    resolveHref: (href) => href,
    createDocument: async () => projection.document(node, id, { notes, render: false }),
    load() {
      if (url === undefined) {
        const doc = projection.document(node, id, { notes, render: true });
        const source = new XMLSerializer().serializeToString(doc).replaceAll('\r', '&#13;');
        url = URL.createObjectURL(new Blob([source], { type: 'application/xhtml+xml' }));
      }
      return url;
    },
    unload() {
      if (url !== undefined) URL.revokeObjectURL(url);
      url = undefined;
    },
  };
}

export function openFb2(root: Element): FoliateBook {
  const contents = new Contents();
  const projection = new Fb2Projection(root, contents.ids, contents.targets);
  const chapters = chaptersOf(root, projection);
  chapters.forEach((chapter, index) => {
    contents.add(chapter, index);
  });
  const sections = chapters.map((chapter) => section(chapter, projection));
  return {
    dir: 'ltr',
    rendition: {},
    toc: contents.toc,
    sections,
    point(index, range) {
      const chapter = chapters[index];
      if (chapter === undefined) throw new Error('Unknown FB2 chapter.');
      return chapterPoint(chapter, range);
    },
    resolveHref(href) {
      return href.startsWith('fb2:')
        ? resolvePoint(
            chapters,
            href,
            (node) =>
              node.localName === 'image' &&
              node.namespaceURI === root.namespaceURI &&
              projection.imageUrl(node) !== null,
          )
        : (contents.targets.get(href) ?? null);
    },
    destroy() {
      for (const item of sections) item.unload?.();
      projection.destroy();
    },
  };
}
