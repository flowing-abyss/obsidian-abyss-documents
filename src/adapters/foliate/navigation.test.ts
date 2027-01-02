import { expect, it, onTestFinished, vi } from 'vitest';
import type { SearchResultSet } from '../../document-core/document.js';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
import { Navigation, typography } from './navigation.js';
import { openPublication } from './publication.js';

it('fits two readable columns only in a wide enough pane and respects the app size', () => {
  expect(typography(390, 16, 1, true)).toMatchObject({ columns: 1, font: 16 });
  expect(typography(1150, 16, 1, true)).toMatchObject({ columns: 2, font: 18 });
  expect(typography(1150, 16, 1, false).columns).toBe(1);
  expect(typography(1150, 20, 1.4, true)).toMatchObject({ columns: 1, font: 28 });
});
it('resolves headings and precise text across astral characters with cancellable search', async () => {
  const book = await openPublication(new EpubArchive(sampleBook('🌙 night again night')));
  const nav = new Navigation(book);
  expect(nav.outline[1]?.label).toBe('Night');
  expect(nav.outline[1]?.target).toMatchObject({ section: 1, address: 'b.xhtml#night' });
  expect(nav.progress(1, 1).fraction).toBeCloseTo(1);
  expect(nav.target(0).index).toBe(0);
  expect(nav.target(1).index).toBe(1);
  const publish = vi.fn<(results: SearchResultSet) => void>();
  await nav.search('Night', publish);
  expect(publish.mock.lastCall?.[0].hits).toHaveLength(3);
  const hit = publish.mock.lastCall?.[0].hits[1];
  if (hit === undefined) throw new Error();
  const target = nav.match(hit, 'Night');
  const doc = await book.sections[0]?.createDocument();
  if (doc === undefined) throw new Error();
  const range = typeof target.anchor === 'function' ? (target.anchor(doc) as Range) : null;
  expect(range?.toString()).toBe('night');
  expect(range?.startOffset).toBe(15);
  expect(nav.ranges(doc, 0).map((match) => match.startOffset)).toEqual([3, 15]);
  const pending = nav.search('night', publish);
  await nav.search('', publish);
  await pending;
  expect(publish.mock.lastCall?.[0].hits).toEqual([]);
  expect(() => nav.match(hit, 'Night')).toThrow();
  book.destroy();
});

it('labels nested headings by their first valid destination and skips non-linear material', async () => {
  const book = await openPublication(new EpubArchive(sampleBook('night')));
  const first = book.sections[0];
  if (first === undefined) throw new Error();
  first.linear = 'no';
  book.toc = [
    {
      label: 'Part',
      subitems: [
        { label: 'Unknown', href: 'missing.xhtml' },
        { label: 'Chapter', href: 'b.xhtml' },
        { label: 'Paragraph', href: 'b.xhtml#night' },
      ],
    },
  ];
  const nav = new Navigation(book);
  expect(nav.outline[0]?.target).toBeNull();
  expect(nav.outline[0]?.children[0]?.target).toBeNull();
  expect(nav.progress(1, Number.NaN)).toEqual({ fraction: 0, chapter: 'Chapter' });
  expect(nav.target(0.5)).toEqual({ index: 1, anchor: 0.5 });
  const publish = vi.fn<(results: SearchResultSet) => void>();
  await nav.search('night', publish);
  expect(publish.mock.lastCall?.[0].hits).toMatchObject([
    { chapter: 'Chapter', preview: 'good night' },
  ]);
  book.destroy();
});

it('stops scanning after the first batch when the reader cancels a search', async () => {
  const book = await openPublication(new EpubArchive(sampleBook('night')));
  delete book.toc;
  book.sections.push(...book.sections, ...book.sections.slice(0, 1));
  const nav = new Navigation(book);
  const batches: SearchResultSet[] = [];
  await nav.search('night', (batch) => {
    batches.push(batch);
    nav.cancel();
  });
  expect(batches).toHaveLength(1);
  expect(batches[0]?.complete).toBe(false);
  expect(batches[0]?.hits).toHaveLength(5);
  expect(batches[0]?.hits[4]?.chapter).toBe('Section 5');
  book.destroy();
});

it('limits literal search results across the whole book', async () => {
  const book = await openPublication(new EpubArchive(sampleBook('night '.repeat(2001))));
  const nav = new Navigation(book);
  const publish = vi.fn<(results: SearchResultSet) => void>();
  await nav.search('night', publish);
  const results = publish.mock.lastCall?.[0];
  expect(results?.complete).toBe(true);
  expect(results?.hits).toHaveLength(2000);
  expect(results?.hits[1999]).toMatchObject({ chapter: 'Stars', matchIndex: 1999 });
  book.destroy();
});

it('targets the end of the last linear chapter at 100% progress', async () => {
  const book = await openPublication(new EpubArchive(sampleBook()));
  const appendix = book.sections[1];
  if (appendix === undefined) throw new Error();
  appendix.linear = 'no';
  expect(new Navigation(book).target(1)).toEqual({ index: 0, anchor: 1 });
  book.destroy();
});

it('ignores hidden chapter content and highlights visible matches across inline elements', async () => {
  const book = await openPublication(
    new EpubArchive(sampleBook('<span hidden="">hidden sky</span>🌙 s<i>k</i>ysky')),
  );
  const nav = new Navigation(book);
  const publish = vi.fn<(results: SearchResultSet) => void>();
  await nav.search('sky', publish);
  const hits = publish.mock.lastCall?.[0].hits;
  expect(hits).toHaveLength(2);
  expect(hits?.[0]?.preview).not.toContain('hidden');
  const doc = await book.sections[0]?.createDocument();
  if (doc === undefined) throw new Error();
  expect(nav.ranges(doc, 0).map((range) => range.toString())).toEqual(['sky', 'sky']);
  book.destroy();
});

it('locates nested headings in one spine resource, including an empty fragment before a title', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook(
        'intro</p><span id="one"><div><p>First</p></div><p>mid</p></span><a id="two"></a><h2>Second</h2><p>end',
      ),
    ),
  );
  book.toc = [
    {
      label: 'Parent',
      href: 'a.xhtml',
      subitems: [
        { label: 'First', href: 'a.xhtml#one' },
        { label: 'Second', href: 'a.xhtml#two' },
        { label: 'Missing', href: 'a.xhtml#no' },
      ],
    },
  ];
  const nav = new Navigation(book);
  const doc = await book.sections[0]?.createDocument();
  if (doc === undefined) throw new Error('Empty test chapter');
  const range = doc.createRange();
  const paragraphs = doc.querySelectorAll('p,h2');
  function visible(first: number, last: number) {
    const start = paragraphs[first],
      end = paragraphs[last];
    if (start == null || end == null) throw new Error('Missing paragraph');
    range.setStartBefore(start);
    range.setEndAfter(end);
    return nav.bookOutline.current(0, range);
  }
  expect(visible(0, 0)?.label).toBe('Parent');
  expect(visible(1, 2)?.label).toBe('First');
  expect(visible(1, 4)?.label).toBe('First');
  expect(nav.progress(0, 0.5, visible(3, 4)?.id).chapter).toBe('Second');
  expect(visible(2, 2)?.id).toBe('toc-0-0');
  expect(visible(2, 4)?.label).toBe('Second');
  expect(visible(4, 4)?.label).toBe('Second');
  expect(nav.outline[0]?.children[1]?.target).toMatchObject({ outlineId: 'toc-0-1' });
  book.destroy();
});

it('resolves coincident and unsorted anchors and ignores trailing empty targets', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook(
        'intro</p><div id="one">  <span hidden="">hidden</span>First</div><p id="two">Last</p><p id="empty">',
      ),
    ),
  );
  book.toc = [
    { label: 'Last', href: 'a.xhtml#two' },
    { label: 'Group', href: 'a.xhtml#one', subitems: [{ label: 'First', href: 'a.xhtml#one' }] },
    { label: 'Empty', href: 'a.xhtml#empty' },
  ];
  const nav = new Navigation(book);
  const doc = await book.sections[0]?.createDocument();
  if (doc === undefined) throw new Error('Empty test chapter');
  const range = doc.createRange();
  range.selectNodeContents(doc.body);
  const current = nav.bookOutline.current(0, range);
  expect(current?.label).toBe('First');
  if (current === undefined) throw new Error('Missing target');
  expect(nav.bookOutline.arrival(current.target, doc)?.toString()).toBe('First');
  expect(nav.bookOutline.arrival({ ...current.target, outlineId: 'toc-2' }, doc)).toBeNull();
  book.destroy();
});

it('locates the reading point near the end without comparing every preceding heading', async () => {
  const ids = Array.from({ length: 128 }, (_, i) => `h${String(i)}`);
  const body = ids.map((id) => `<span id="${id}">${id}</span>`).join('');
  const book = await openPublication(new EpubArchive(sampleBook(body)));
  book.toc = ids.map((id) => ({ label: id, href: `a.xhtml#${id}` }));
  const nav = new Navigation(book);
  const doc = await book.sections[0]?.createDocument();
  const text = doc?.getElementById('h125')?.firstChild;
  if (doc === undefined || text == null) throw new Error();
  const range = doc.createRange();
  range.setStart(text, 2);
  range.collapse(true);
  const comparisons = vi.spyOn(range, 'comparePoint');
  expect(nav.bookOutline.current(0, range)?.label).toBe('h125');
  expect(comparisons.mock.calls.length).toBeLessThan(16);
  book.destroy();
});

it('reuses unchanged source text and assigns hits to headings in reading order', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook('intro sky<span id="one">moon sky</span><span id="two">sun sky sky</span>'),
    ),
  );
  const first = book.sections[0];
  if (first === undefined) throw new Error();
  const doc = await first.createDocument();
  first.createDocument = async () => doc;
  book.toc = [
    { label: 'Intro', href: 'a.xhtml' },
    { label: 'Moon', href: 'a.xhtml#one' },
    { label: 'Sun', href: 'a.xhtml#two' },
  ];
  const nav = new Navigation(book);
  const publish = vi.fn<(results: SearchResultSet) => void>();
  await nav.search('moon', publish);
  const walks = vi.spyOn(doc, 'createTreeWalker');
  await nav.search('sky', publish);
  expect(publish.mock.lastCall?.[0].hits.map((hit) => hit.chapter)).toEqual([
    'Intro',
    'Moon',
    'Sun',
    'Sun',
  ]);
  expect(walks).not.toHaveBeenCalled();
  book.destroy();
});

it('targets the repeated quote by source and context in a newly mounted document', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook('again night', 'reflowable', '<p>night</p><p>🧭 again <em>ni</em>ght!</p>'),
    ),
  );
  const nav = new Navigation(book);
  const passage = {
    section: 0,
    source: 'b.xhtml',
    exact: 'night',
    prefix: '🧭 again ',
    suffix: '!',
    start: 0,
    end: 5,
    kind: 'literal',
    version: '1',
    heading: 'Night',
  } as const;
  const hit = { id: 'doc', matchIndex: 1, preview: 'night', previewMatches: [], passage };
  const target = nav.match(hit, '');
  expect(target.index).toBe(1);
  const doc = await book.sections[1]?.createDocument();
  if (doc === undefined || typeof target.anchor !== 'function') throw new Error('Missing target');
  const range = target.anchor(doc) as Range;
  expect(range.toString()).toBe('night');
  expect(range.startContainer.parentElement?.localName).toBe('em');
  expect(nav.ranges(doc, 1)[0]?.toString()).toBe('night');
  expect(() => nav.match({ ...hit, passage: { ...passage, source: 'missing' } }, '')).toThrow();
  const stale = nav.match({ ...hit, passage: { ...passage, exact: 'absent' } }, '');
  if (typeof stale.anchor !== 'function') throw new Error('Missing anchor');
  expect(() => (stale.anchor as (doc: Document) => unknown)(doc)).toThrow();
  book.destroy();
});

it('keeps native search usable after a transient external result', async () => {
  const book = await openPublication(new EpubArchive(sampleBook('again night')));
  const nav = new Navigation(book);
  const publish = vi.fn<(results: SearchResultSet) => void>();
  await nav.search('again', publish);
  const native = publish.mock.lastCall?.[0].hits[0];
  const doc = await book.sections[0]?.createDocument();
  if (native === undefined || doc === undefined) throw new Error('Missing native result');
  const passage = {
    section: 0,
    source: 'a.xhtml',
    exact: 'night',
    prefix: 'again ',
    suffix: '',
    start: 6,
    end: 11,
    kind: 'literal',
    version: '1',
    heading: 'Night',
  } as const;
  vi.useFakeTimers();
  const frame = document.body.createEl('iframe');
  onTestFinished(() => {
    frame.remove();
    book.destroy();
    vi.useRealTimers();
  });
  const mounted = frame.contentDocument;
  if (mounted === null || mounted.defaultView === null) throw new Error('Missing content document');
  mounted.body.textContent = doc.body.textContent;
  const highlights = new Map<string, Set<Range>>();
  Object.assign(mounted.defaultView, {
    CSS: { highlights },
    Highlight: class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  });
  const selected = (): string[] => Array.from(highlights.get('book-search') ?? [], String);
  const target = nav.match({ ...native, passage }, '', window);
  if (typeof target.anchor !== 'function') throw new Error('Missing target');
  const range = target.anchor(mounted) as Range;
  expect(range.toString()).toBe('night');
  expect(selected()).toEqual(['night']);
  vi.advanceTimersByTime(5000);
  expect(selected()).toEqual(['again']);
  expect(nav.match(native, 'again').index).toBe(0);
  nav.cancel();
  expect(target.anchor(mounted)).toBeNull();
});
