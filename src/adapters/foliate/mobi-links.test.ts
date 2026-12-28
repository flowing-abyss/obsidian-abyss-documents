import { expect, it } from 'vitest';
import type { FoliateBook } from './book.js';
import { followReference } from './footnotes.js';
import { openMobi } from './mobi-book.js';
import { mobiFixture } from './mobi-fixture.test-support.js';
import { kf8Fixture } from './mobi-kf8-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';

it('keeps unresolved MOBI links as text outside the tab order', async () => {
  const html =
    '<p><a filepos="9999999999">[9]</a> <a href="kindle:pos:fid:01:off:00">Other</a> <a filepos="0000000000">Start</a></p>';
  const book = await openMobi(new MobiSource(mobiFixture(html)));
  const doc = await book.sections[0]?.createDocument();
  expect(doc?.body.textContent).toBe('[9] Other Start');
  const active = doc?.querySelectorAll('a[data-book-href],a[tabindex],a[role]');
  expect(active).toHaveLength(1);
  expect(active?.[0]?.textContent).toBe('Start');
  expect(active?.[0]?.getAttribute('tabindex')).toBe('0');
  book.destroy();
});

function follow(book: FoliateBook, index: number, link: Element, dest: Document) {
  const to = book.resolveHref(link.getAttribute('data-book-href') ?? '');
  if (to === null) throw new Error('Missing link target');
  const { anchor } = followReference(to, link, index, () => {});
  if (typeof anchor !== 'function') throw new Error('Missing link anchor');
  return anchor(dest);
}

const source =
  '<p>Text<a href="kindle:pos:fid:1:off:0"><sup><span aid="source"></span>[1]</sup></a></p>';
const notes =
  '<p>Afterword.</p><div aid="note"><a href="kindle:pos:fid:0:off:0">[1]</a> Note.</div>';

it.each(['[1]', '1'])(
  'returns from KF8 note %s without adding a button inside the reference',
  async (label) => {
    const book = await openMobi(
      kf8Fixture([source.replace('[1]', label), notes.replace('[1]', label)]),
    );
    const [chapter, end] = await Promise.all(book.sections.map((entry) => entry.createDocument()));
    const ref = chapter?.querySelector('[role=doc-noteref]');
    const back = end?.querySelector('a');
    if (chapter == null || end == null || ref == null || back == null)
      throw new Error('Missing note links');
    expect(book.sections[1]?.linear).toBe('yes');
    expect(follow(book, 0, ref, end)).toBe(end.querySelector('[aid=note]'));
    expect(end.querySelector('.abyss-note-back')).not.toBeNull();
    expect(follow(book, 1, back, chapter)).toBe(ref.querySelector('[aid=source]'));
    expect(chapter.querySelector('.abyss-note-back')).toBeNull();
    expect(back.getAttribute('role')).toBe('doc-backlink');
    expect(back.getAttribute('tabindex')).toBe('0');
    book.destroy();
  },
);

it.each([
  [`<p aid="other">Earlier text.</p>${source}`, notes],
  [source, notes.replace('[1]', '[2]')],
  [source, notes.replace('<div aid="note">', '<div aid="note">Text.</div><div>')],
])('leaves unpaired numbered KF8 links alone (%#)', async (text, afterword) => {
  const book = await openMobi(kf8Fixture([text, afterword]));
  const doc = await book.sections[1]?.createDocument();
  expect(doc?.querySelector('a')?.getAttribute('role')).toBe('doc-noteref');
  book.destroy();
});

it('drops a filepos target that only existed in discarded markup', async () => {
  const html = '<p><a filepos="0000000046">[9]</a></p><script>1</script>';
  const book = await openMobi(new MobiSource(mobiFixture(html)));
  const doc = await book.sections[0]?.createDocument();
  expect(doc?.body.textContent).toBe('[9]');
  expect(doc?.querySelector('[data-book-href],[tabindex],[role]')).toBeNull();
  expect(book.resolveHref('filepos:0000000046')).toBeNull();
  book.destroy();
});
