import type { BookHeading, BookTarget } from 'foliate-js/epub.js';
import type {
  OutlineItem,
  SearchHit,
  SearchResultSet,
  TextLocation,
} from '../../document-core/document.js';
import { findPassage, type Passage } from '../../document-core/passage.js';
import { createSearchPreview } from '../../document-core/search-preview.js';
import type { FoliateBook } from './book.js';
import { hiddenBookContent } from './book.js';
import { BookOutline } from './outline.js';

export function typography(
  width: number,
  base: number,
  scale: number,
  facing: boolean,
): { font: number; columns: number } {
  const font =
    Math.round(Math.max(base, Math.min(18, Math.max(16, 16 + (width - 420) / 320))) * scale * 10) /
    10;
  const columns = facing && width * 0.88 >= 48 * font ? 2 : 1;
  return { font, columns };
}
interface SearchText {
  raw: string;
  starts: Array<{ offset: number; label: string }>;
}
interface Match {
  section: number;
  start: number;
  end: number;
}
export class Navigation {
  readonly outline: readonly OutlineItem[];
  readonly bookOutline: BookOutline;
  private readonly labels = new Map<number | string, string>();
  private readonly starts: number[] = [0];
  private readonly matches = new Map<string, Match>();
  private readonly texts = new WeakMap<Document, SearchText>();
  private query = '';
  private generation = 0;
  private clearCue: (() => void) | undefined;
  constructor(private readonly book: FoliateBook) {
    const weights = book.sections.map((s) => (s.linear === 'no' ? 0 : Math.max(s.size, 1)));
    const total = weights.reduce((sum, n) => sum + n, 0);
    let count = 0;
    for (const size of weights) {
      count += size;
      this.starts.push(count / total);
    }
    this.outline = this.headings(book.toc ?? [], 'toc');
    this.bookOutline = new BookOutline(book, this.outline);
  }
  private headings(items: readonly BookHeading[], prefix: string): OutlineItem[] {
    return items.map(({ label, href, subitems }, i) => {
      const id = `${prefix}-${String(i)}`;
      const index = href != null ? this.book.resolveHref(href)?.index : undefined;
      let target: TextLocation | null = null;
      if (index !== undefined && index >= 0 && href != null) {
        target = { coordinateSpace: 'text', section: index, address: href, outlineId: id };
        this.labels.set(id, label);
        if (!this.labels.has(index)) this.labels.set(index, label);
      }
      return { id, label, target, children: this.headings(subitems ?? [], id) };
    });
  }
  progress(
    section: number,
    within: number,
    outlineId?: string,
  ): { fraction: number; chapter: string } {
    const start = this.starts[section] ?? 0;
    const fraction =
      start +
      ((this.starts[section + 1] ?? 1) - start) *
        Math.max(0, Math.min(1, Number.isFinite(within) ? within : 0));
    return {
      fraction,
      chapter: this.labels.get(outlineId ?? section) ?? `Section ${String(section + 1)}`,
    };
  }
  target(fraction: number): BookTarget {
    const index = Math.min(
      this.book.sections.length - 1,
      this.starts.findLastIndex((x) => x <= fraction && x < 1),
    );
    const span = (this.starts[index + 1] ?? 1) - (this.starts[index] ?? 0);
    return { index, anchor: span > 0 ? (fraction - (this.starts[index] ?? 0)) / span : 0 };
  }
  private cue(doc: Document, match: Match, range: Range, owner?: Window | null): void {
    this.clearCue?.();
    this.matches.set('passage', match);
    const win = doc.defaultView;
    if (typeof win?.Highlight === 'function')
      win.CSS.highlights.set('book-search', new win.Highlight(range));
    const clear = (): void => {
      owner?.clearTimeout(timer);
      this.matches.delete('passage');
      this.clearCue = undefined;
      if (typeof win?.Highlight === 'function')
        win.CSS.highlights.set(
          'book-search',
          new win.Highlight(...this.ranges(doc, match.section)),
        );
    };
    const timer = owner?.setTimeout(clear, 5000);
    this.clearCue = clear;
  }

  private passageTarget(passage: Passage, owner?: Window | null): BookTarget {
    const index = this.book.sections.findIndex((section) => section.id === passage.source);
    if (index < 0) throw new Error('The selected section is no longer available.');
    const generation = ++this.generation;
    return {
      index,
      anchor: (doc) => {
        if (generation !== this.generation) return null;
        const { raw } = this.searchText(doc, index);
        const offsets = findPassage(raw, passage);
        if (offsets === undefined) throw new Error('The selected passage could not be located.');
        const match = { ...offsets, section: index };
        const range = searchRanges(doc, [match])[0];
        if (range === undefined) return null;
        this.cue(doc, match, range, owner);
        return range;
      },
    };
  }

  match(hit: SearchHit, query: string, owner?: Window | null): BookTarget {
    this.clearCue?.();
    if (hit.passage !== undefined) return this.passageTarget(hit.passage, owner);
    const item = this.matches.get(hit.id);
    if (query !== this.query || item === undefined) throw new Error('Search result expired.');
    return { index: item.section, anchor: (doc) => searchRanges(doc, [item])[0] ?? null };
  }
  ranges(doc: Document, section: number): Range[] {
    const cue = this.matches.get('passage');
    if (cue?.section === section) return searchRanges(doc, [cue]);
    return searchRanges(
      doc,
      [...this.matches.values()].filter((m) => m.section === section),
    );
  }
  private searchText(doc: Document, section: number): SearchText {
    const cached = this.texts.get(doc);
    if (cached !== undefined) return cached;
    const headings = this.bookOutline.searchHeadings(section, doc);
    const starts: SearchText['starts'] = [];
    let raw = '';
    for (const node of searchNodes(doc)) {
      const label = headings.get(node);
      if (label !== undefined) starts.push({ offset: raw.length, label });
      raw += node.nodeValue ?? '';
    }
    const text = { raw, starts };
    this.texts.set(doc, text);
    return text;
  }
  private collect(doc: Document, section: number, hits: SearchHit[]): void {
    const { query, generation } = this;
    const { raw, starts } = this.searchText(doc, section);
    const ranges = locate(raw, query);
    const preview = createSearchPreview(raw, ranges);
    let chapter = this.progress(section, 0).chapter;
    let heading = 0;
    for (const [matchIndex, range] of ranges.entries()) {
      while ((starts[heading]?.offset ?? Infinity) <= range.start) {
        chapter = starts[heading++]?.label ?? chapter;
      }
      const { text, matches } = preview(range);
      const id = [generation, section, matchIndex].join('-');
      hits.push({ id, chapter, matchIndex, preview: text, previewMatches: matches });
      this.matches.set(id, { section, ...range });
      if (hits.length === 2000) return;
    }
  }
  cancel(): void {
    this.clearCue?.();
    this.generation++;
  }
  private async readChapter(
    item: FoliateBook['sections'][number],
    generation: number,
  ): Promise<Document | null> {
    try {
      if (generation !== this.generation) return null;
      const doc = await item.createDocument('text');
      return generation === this.generation ? doc : null;
    } catch (cause) {
      if (generation === this.generation) throw cause;
      return null;
    }
  }
  private async publishBatch(
    publish: (result: SearchResultSet) => void,
    hits: SearchHit[],
  ): Promise<void> {
    publish({ query: this.query, hits: [...hits], complete: false });
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  async search(query: string, publish: (results: SearchResultSet) => void): Promise<void> {
    const generation = ++this.generation;
    this.query = query;
    this.clearCue?.();
    this.matches.clear();
    const hits: SearchHit[] = [];
    if (query.trim().length === 0) {
      publish({ query, hits, complete: true });
      return;
    }
    for (const [section, item] of Array.from(this.book.sections.entries()).filter(
      ([, entry]) => entry.linear !== 'no',
    )) {
      const doc = await this.readChapter(item, generation);
      if (doc === null) return;
      this.collect(doc, section, hits);
      if (hits.length === 2000) break;
      if (section % 5 === 4) {
        await this.publishBatch(publish, hits);
      }
    }
    if (generation === this.generation) publish({ query, hits, complete: true });
  }
}

function locate(text: string, query: string): Array<{ start: number; end: number }> {
  const needle = query
    .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    .trim()
    .replace(/\s+/gu, '\\s+');
  const ranges = [];
  for (const match of text.matchAll(new RegExp(needle, 'giu'))) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    if (ranges.length >= 2000) break;
  }
  return ranges;
}

function* searchNodes(doc: Document): Generator<Node, void> {
  const walker = doc.createTreeWalker(
    doc.body,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION,
  );
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.parentElement?.closest(hiddenBookContent) == null) yield node;
  }
}

// Match offsets and DOM ranges both use UTF-16. Consume sorted matches in one walk.
function searchRanges(doc: Document, matches: readonly Match[]): Range[] {
  if (matches.length === 0) return [];
  const nodes = searchNodes(doc);
  let current = nodes.next(),
    base = 0;
  function point(offset: number, start: boolean): [Node, number] {
    while (current.done !== true) {
      const node = current.value;
      const end = base + (node.nodeValue?.length ?? 0);
      if (end > offset || (!start && end === offset)) return [node, offset - base];
      base = end;
      current = nodes.next();
    }
    throw new Error('Search result expired.');
  }
  return matches.map(({ start, end }) => {
    const range = doc.createRange();
    range.setStart(...point(start, true));
    range.setEnd(...point(end, false));
    return range;
  });
}
