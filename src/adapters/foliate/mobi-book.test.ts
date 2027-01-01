import { zlibSync } from 'fflate';
import type { BookTarget } from 'foliate-js/epub.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { followReference, noteStyles } from './footnotes.js';
import { openMobi } from './mobi-book.js';
import { mobiFixture } from './mobi-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';
import { Navigation } from './navigation.js';
import { point, textRange } from './publication.js';
import { savedLocation } from './save.js';

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Missing fixture element');
  return value;
}
function anchor(target: BookTarget | null) {
  if (typeof target?.anchor !== 'function') throw new Error('Missing target.');
  return target.anchor;
}
const sample = (html: string) =>
  new MobiSource(mobiFixture(html, Uint8Array.of(255, 216, 255, 224)));
it('isolates markup, resolves local resources and revokes URLs', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  const book = await openMobi(
    sample(
      `<body dir="rtl"><meta http-equiv="refresh" content="0;url=https://example.com"><img recindex="1" onerror="bad()" srcset="//bad"><img recindex="1"><img src="https://example.com"><img recindex="99"><script>bad()</script><iframe src="//bad"></iframe><svg><image href="//bad"/></svg><style>@import "//bad"</style><a href="javascript:bad()">Bad</a><p style="color:red">Blue</p></body>`,
    ),
  );
  const section = required(book.sections[0]);
  const doc = await section.createDocument();
  expect(doc.querySelector('script,iframe,meta,svg,[srcset],[onerror],[href],[style]')).toBeNull();
  expect(doc.body.textContent).toBe('BadBlue');
  expect(doc.querySelectorAll('img')).toHaveLength(2);
  expect(doc.querySelector('img')?.src).toMatch(/^blob:/u);
  expect(doc.body.dir).toBe('rtl');
  const url = await section.load?.();
  expect(url).toMatch(/^blob:/u);
  expect(await section.load?.()).toBe(url);
  expect(fetch).not.toHaveBeenCalled();
  section.unload?.();
  book.destroy();
  expect(revoke).toHaveBeenCalledWith(url);
  expect(revoke).toHaveBeenCalledWith(doc.querySelector('img')?.src);
});

it('keeps MOBI6 reading direction across page breaks and an empty preface', async () => {
  const book = await openMobi(
    sample(
      '<html dir="rtl"><body><mbp:pagebreak/><p>א</p><mbp:pagebreak/><body dir="ltr"><p>Text</p><mbp:pagebreak/><p>ב</p></body></html>',
    ),
  );
  expect(book.dir).toBe('rtl');
  const documents = await Promise.all(book.sections.map((entry) => entry.createDocument()));
  expect(documents.map((doc) => doc.body.dir)).toEqual(['rtl', 'ltr', 'rtl']);
  book.destroy();
});

it('matches filepos by decoded byte offset, preserves Unicode context and anchors images', async () => {
  const prefix = '<p>Книга 🌙</p><a filepos="0000000000">[1]</a><mbp:pagebreak/>';
  const id = String(new TextEncoder().encode(prefix).length).padStart(10, '0');
  const first = prefix.replace('0000000000', id);
  const source = sample(`${first}<h2>Moon</h2><img recindex="1"><p>Notes 🌙 here</p>`);
  const book = await openMobi(source);
  const doc = await required(book.sections[1]).createDocument();
  const link = (await required(book.sections[0]).createDocument()).querySelector(
    '[data-book-href]',
  );
  expect(link?.getAttribute('data-book-href')).toBe(`filepos:${id}`);
  expect(anchor(book.resolveHref(`filepos:${id}`))(doc)).toBe(doc.getElementById(`filepos${id}`));
  expect(book.sections[1]?.id).toBe(`filepos:${String(Number(id) - '<mbp:pagebreak/>'.length)}`);
  const range = textRange(doc, 11, 12);
  const address = point(book, 1, range);
  expect(await savedLocation(book, address)).toMatchObject({ section: 1, address });
  expect(await savedLocation(book, `filepos:${id}`)).toBeNull();
  expect(book.resolveHref(address.replace('mobi:', 'fb2:'))).toBeNull();
  expect(address).toMatch(/^mobi:1:f\d+:11:[a-f0-9]{8}$/u);
  const changed = await openMobi(
    sample(`${first}<h2>Dark</h2><img recindex="1"><p>Notes 🌙 here</p>`),
  );
  expect(changed.resolveHref(address)).toBeNull();
  changed.destroy();
  expect(book.resolveHref(point(book, 1))).toMatchObject({ index: 1 });
  const fresh = await openMobi(source);
  const other = await required(fresh.sections[1]).createDocument();
  const target = anchor(fresh.resolveHref(address))(other);
  expect(target).toMatchObject({ startOffset: 8 });
  range.setStart(required(doc.querySelector('img')), 0);
  const image = point(book, 1, range);
  expect(anchor(fresh.resolveHref(image))(other)).toMatchObject({
    startContainer: other.querySelector('img'),
  });
  const old = `mobi:${JSON.stringify([
    book.sections[1]?.id,
    4,
    'Moon',
    'Notes 🌙 here',
    Number(image.split(':').pop()),
  ])}`;
  expect(anchor(fresh.resolveHref(old))(other)).toMatchObject({
    startContainer: other.querySelector('img'),
  });
  expect(book.toc?.[0]?.label).toBe('Moon');
  fresh.destroy();
  book.destroy();
});

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${crypto.randomUUID()}`);
});
function linkedChapter(chapter: string, label = '[1]') {
  const html = `<p>Word<sup><a filepos="0000000000">${label}</a></sup></p><mbp:pagebreak/>${chapter}`;
  const offset = new TextEncoder().encode(html.slice(0, html.indexOf('|'))).length;
  return openMobi(
    sample(html.replace('0000000000', String(offset).padStart(10, '0')).replaceAll('|', '')),
  );
}

it('recognizes a dedicated PRC note starting with a standalone numbered line', async () => {
  const book = await linkedChapter('|<p><span>1 </span><br><br></p><p>More.</p>');
  const doc = await required(book.sections[0]).createDocument();
  expect(doc.querySelector('[role=doc-noteref]')?.textContent).toBe('[1]');
  expect(book.sections[1]?.linear).toBe('no');
  const notes = await required(book.sections[1]).createDocument();
  expect(notes.querySelector('[role=doc-footnote]')?.textContent).toContain('More.');
  book.destroy();
});
it.each([
  ['a deep anchor', '<p>1</p><p>Text.</p>|<p>Later.</p>'],
  ['an earlier heading', '<h2>Chapter</h2>|<p>1</p><p>Text.</p>'],
  ['earlier text', '<div>Introduction</div>|<p>1</p><p>Text.</p>'],
  ['a later heading', '|<p>1</p><h3>Chapter</h3><p>Text.</p>'],
  ['another reference', '|<p>1</p><p><a filepos="0000000000">Introduction</a></p>'],
])('keeps a numbered chapter with %s in reading order', async (_, chapter) => {
  const book = await linkedChapter(chapter);
  expect(book.sections[1]?.linear).toBe('yes');
  book.destroy();
});
it.each(['Chapter 1', '[2]', '*'])(
  'keeps a chapter referenced by a mismatched superscript %s',
  async (label) => {
    const book = await linkedChapter('|<p>1</p><p>Text.</p>', label);
    expect(book.sections[1]?.linear).toBe('yes');
    book.destroy();
  },
);
it('shows a return arrow next to a bare numeric note and navigates to its superscript', async () => {
  const book = await linkedChapter('|<p>1</p><p>More.</p>', '1');
  const page = await required(book.sections[0]).createDocument();
  const link = required(page.querySelector('sup [data-book-href]'));
  const target = required(book.resolveHref(required(link.getAttribute('data-book-href'))));
  const notes = await required(book.sections[target.index]).createDocument();
  const back = vi.fn<(target: BookTarget) => void>();
  const block = anchor(followReference(target, link, 0, back))(notes);
  expect(block).toBe(notes.querySelector('[role=doc-footnote]'));
  const button = required(notes.querySelector('button'));
  expect(button.getAttribute('aria-label')).toBe('Back to reference 1');
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(noteStyles + required(notes.querySelector('style')).textContent);
  const arrows = Array.from(sheet.cssRules).filter(
    (rule) =>
      rule instanceof CSSStyleRule &&
      rule.selectorText.endsWith('::before') &&
      button.matches(rule.selectorText.replace('::before', '')) &&
      rule.style.content.includes('↩'),
  );
  expect(arrows).not.toHaveLength(0);
  button.click();
  expect(anchor(back.mock.calls[0]?.[0] ?? null)(page)).toBe(link);
  book.destroy();
});
it('drops an image pointing to a compressed FONT record even if it expands to a JPEG signature', async () => {
  const compressed = zlibSync(Uint8Array.of(255, 216, 255, 224));
  const font = new Uint8Array(24 + compressed.length);
  font.set(new TextEncoder().encode('FONT'));
  const fields = new DataView(font.buffer);
  fields.setUint32(8, 1);
  fields.setUint32(12, 24);
  font.set(compressed, 24);
  const book = await openMobi(new MobiSource(mobiFixture('<p>Text</p><img recindex="1">', font)));
  const doc = await required(book.sections[0]).createDocument();
  expect(doc.body.textContent).toBe('Text');
  expect(doc.querySelector('img')).toBeNull();
  book.destroy();
});
it('preserves a UTF-8 scalar split between PalmDOC text records', async () => {
  const body = `${'x'.repeat(4095)}🌙end`;
  const book = await openMobi(new MobiSource(mobiFixture(body)));
  expect(book.sections[0]?.sourceText).toBe(body);
  expect(() => point(book, 5)).toThrow();
  expect(book.sections[0]?.resolveHref('filepos:5')).toBe('filepos:5');
  book.destroy();
});
it('decodes compressed PalmDOC text and builds navigation from a native guide', async () => {
  const html =
    '<guide><reference type="toc" filepos="0000000000"></guide><a filepos="0000000000">Start</a>';
  const bytes = mobiFixture(html);
  const fields = new DataView(bytes.buffer, bytes.byteOffset);
  fields.setUint16(fields.getUint32(78), 2);
  const book = await openMobi(new MobiSource(bytes));
  expect(book.toc?.[0]).toMatchObject({ label: 'Start', href: 'filepos:0000000000' });
  expect(book.resolveHref('filepos:0000000000')?.index).toBe(0);
  book.destroy();
});
it('skips empty page breaks, ignores broken illustrations and keeps heading targets', async () => {
  const book = await openMobi(
    new MobiSource(
      mobiFixture('<mbp:pagebreak/><h2>Start</h2><img recindex="1">', Uint8Array.of(1, 2, 3)),
    ),
  );
  expect(book.sections).toHaveLength(1);
  const doc = await required(book.sections[0]).createDocument();
  expect(doc.querySelector('img')).toBeNull();
  expect(anchor(book.resolveHref('heading:0:0'))(doc)).toBe(doc.querySelector('h2'));
  book.destroy();
  await expect(openMobi(sample('<script>abc</script>'))).rejects.toThrow(/readable/u);
});
it('does not skip chapters on self links, broken or nonnumeric references', async () => {
  const source = sample(
    '<sup><a filepos="0000000000">[1]</a><a filepos="9999999999">*</a></sup><a href="kindle:pos:fid:01:off:00">Other</a>',
  );
  const book = await openMobi(source);
  expect(book.sections[0]?.linear).toBe('yes');
  expect(book.resolveHref('filepos:9999999999')).toBeNull();
  book.destroy();
});

it('allocates local illustrations only for the requested chapter and releases them on unload', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  const book = await openMobi(
    sample('<p>First</p><mbp:pagebreak/><img recindex="1"><img recindex="1">'),
  );
  expect(create).not.toHaveBeenCalled();
  const chapter = required(book.sections[1]);
  const doc = await chapter.createDocument();
  const url = required(doc.querySelector('img')).src;
  expect(create).toHaveBeenCalledTimes(1);
  expect(doc.querySelectorAll('img')[1]?.src).toBe(url);
  await chapter.load?.();
  expect(create).toHaveBeenCalledTimes(2);
  chapter.unload?.();
  expect(revoke).toHaveBeenCalledWith(url);
  const next = await chapter.createDocument();
  expect(next.querySelector('img')?.src).not.toBe(url);
  book.destroy();
  expect(revoke).toHaveBeenCalledTimes(3);
});

it('searches and cancels an illustrated book without loading any image resources', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  const book = await openMobi(
    sample(Array<string>(6).fill('<p>Word</p><img recindex="1">').join('<mbp:pagebreak/>')),
  );
  const nav = new Navigation(book);
  await nav.search('Word', ({ hits, complete }) => {
    if (complete) expect(hits).toHaveLength(6);
  });
  const last = vi.spyOn(required(book.sections[5]), 'createDocument');
  await nav.search('Word', () => {
    nav.cancel();
    book.destroy();
  });
  expect(create).not.toHaveBeenCalled();
  expect(last).not.toHaveBeenCalled();
});
