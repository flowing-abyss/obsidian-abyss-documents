import { expect, it, vi } from 'vitest';
import { openMobi } from './mobi-book.js';
import { kf8Fixture } from './mobi-kf8-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';
import { point, textRange } from './publication.js';

const href = 'kindle:pos:fid:0000:off:0000000000';
function kf8(combo: boolean, fixed = false, link = href) {
  return kf8Fixture(
    [`<p aid="target">🌙<a href="${link}">Go</a><img src="kindle:embed:1"/></p>`],
    combo,
    fixed,
  );
}

it.each([true, false])(
  'keeps native KF8 skeleton ordinals, resolves async aid links and embedded images after saving (combo %s)',
  async (combo) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover');
    const source = kf8(combo);
    const book = await openMobi(source);
    expect(book.sections).toHaveLength(1);
    const entry = book.sections[0];
    if (entry === undefined) throw new Error('Missing KF8 section');
    expect(entry.id).toBe('skel:1');
    const doc = await entry.createDocument();
    expect(doc.querySelector('img')?.src).toBe('blob:cover');
    expect(doc.body.textContent).toBe('🌙Go');
    const target = book.resolveHref(href);
    expect(target?.index).toBe(0);
    if (typeof target?.anchor !== 'function') throw new Error('Missing anchor');
    expect(target.anchor(doc)).toBe(doc.querySelector('p'));
    const position = point(book, 0, textRange(doc, 1, 2));
    expect(position).toMatch(/^mobi:1:s1:\d+:[a-f0-9]{8}$/u);
    const copy = new MobiSource(source.write(position, []));
    expect(copy.samePublication(source)).toBe(true);
    const reopened = await openMobi(copy);
    expect(reopened.resolveHref(copy.state.position ?? '')).toMatchObject({ index: 0 });
    reopened.destroy();
    book.destroy();
  },
);
it('refuses fixed layout KF8', async () => {
  await expect(openMobi(kf8(false, true))).rejects.toThrow(/Fixed-layout/u);
});
it('opens and resolves a KF8 link with uppercase FID and OFF tokens', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover');
  const book = await openMobi(kf8(false, false, 'kindle:pos:FID:0000:OFF:0000000000'));
  const doc = await book.sections[0]?.createDocument();
  const link = doc?.querySelector('a')?.getAttribute('data-book-href');
  expect(book.resolveHref(link ?? '')).toMatchObject({ index: 0 });
  book.destroy();
});

it('projects HTML character references in a KF8 fragment that is not well-formed XHTML', async () => {
  const book = await openMobi(kf8Fixture(['<p>Coast&nbsp;road</p><script>hidden</script>']));
  expect(book.sections[0]?.sourceText).toBe('Coast\u00a0road');
  book.destroy();
});
