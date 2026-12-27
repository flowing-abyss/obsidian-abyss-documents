import { expect, it, vi } from 'vitest';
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
