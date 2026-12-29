import type { OutlineItem, TextLocation } from '../../document-core/document.js';
import type { FoliateBook } from './book.js';

type Heading = { id: string; label: string; target: TextLocation };
type Entry = { heading: Heading; start: Text };

// EPUB destinations can be a whole section, a wrapper around many paragraphs,
// or an empty anchor immediately before the heading.
function firstText(doc: Document, target: Node): Text | null {
  const walker = doc.createTreeWalker(doc.body, 4);
  walker.currentNode = target;
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if (n.textContent?.trim() !== '' && n.parentElement?.closest('style,script,[hidden]') == null)
      return n as Text;
  }
  return null;
}

function headingStart(book: FoliateBook, doc: Document, address: string): Text | null {
  const anchor = book.resolveHref(address)?.anchor;
  const target = typeof anchor === 'function' ? anchor(doc) : 0;
  if (target === 0) return firstText(doc, doc.body);
  return target != null && typeof target === 'object' && 'nodeType' in target
    ? firstText(doc, target)
    : null;
}

export class BookOutline {
  private readonly sections = new Map<number, Heading[]>();
  private readonly cache = new WeakMap<Document, Entry[]>();
  constructor(
    private readonly book: FoliateBook,
    items: readonly OutlineItem[],
  ) {
    const visit = (item: OutlineItem): void => {
      const { id, label, target } = item;
      if (target?.coordinateSpace === 'text') {
        const headings = this.sections.get(target.section) ?? [];
        headings.push({ id, label, target });
        this.sections.set(target.section, headings);
      }
      item.children.forEach(visit);
    };
    items.forEach(visit);
  }
  private entries(index: number, doc: Document): Entry[] {
    const cached = this.cache.get(doc);
    if (cached !== undefined) return cached;
    const entries: Entry[] = [];
    for (const heading of this.sections.get(index) ?? []) {
      const start = headingStart(this.book, doc, heading.target.address);
      if (start !== null) entries.push({ heading, start });
    }
    entries.sort((a, b) => {
      if (a.start === b.start) return 0;
      return (a.start.compareDocumentPosition(b.start) & 4) !== 0 ? -1 : 1;
    });
    this.cache.set(doc, entries);
    return entries;
  }
  searchHeadings(index: number, doc: Document): Map<Node, string> {
    const labels = new Map<Node, string>();
    if ((this.sections.get(index)?.length ?? 0) > 1) {
      for (const { start, heading } of this.entries(index, doc)) {
        if (!labels.has(start)) labels.set(start, heading.label);
      }
    }
    return labels;
  }
  current(index: number, visible?: Range): Heading | undefined {
    const doc = visible?.startContainer.ownerDocument;
    if (visible === undefined || doc == null) return this.sections.get(index)?.[0];
    const entries = this.entries(index, doc);
    return this.activeEntry(entries, visible)?.heading;
  }
  private activeEntry(entries: Entry[], visible: Range): Entry | undefined {
    // Find the first heading in the spread, or the preceding one between headings.
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const entry = entries[mid];
      if (entry !== undefined && visible.comparePoint(entry.start, 0) < 0) low = mid + 1;
      else high = mid;
    }
    const first = entries[low];
    if (first === undefined || visible.comparePoint(first.start, 0) > 0)
      return entries[Math.max(0, low - 1)];
    // Coincident anchors resolve to the innermost TOC entry.
    while (entries[low + 1]?.start === first.start) low++;
    return entries[low];
  }
  arrival(location: TextLocation, doc: Document): Range | null {
    const entry = this.entries(location.section, doc).find(
      (e) => e.heading.id === location.outlineId,
    );
    if (entry === undefined) return null;
    const text = entry.start;
    const title = text.parentElement?.closest('h1,h2,h3,h4,h5,h6,p,[role="heading"]') ?? text;
    const range = doc.createRange();
    range.selectNodeContents(title);
    return range;
  }
}
