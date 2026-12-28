import type { BookTarget } from 'foliate-js/epub.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { openMobi } from './mobi-book.js';
import { mobiFixture } from './mobi-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';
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
  expect(book.resolveHref(address.replace('Moon', 'Dark'))).toBeNull();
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
  expect(book.toc?.[0]?.label).toBe('Moon');
  fresh.destroy();
  book.destroy();
});

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${crypto.randomUUID()}`);
});
it('recognizes a separate numbered note and ignores non-note chapter links', async () => {
  const intro = '<p>Word<sup><a filepos="0000000000">[1]</a></sup></p><mbp:pagebreak/>';
  const id = String(intro.length).padStart(10, '0');
  const book = await openMobi(sample(`${intro.replace('0000000000', id)}<p>1</p><p>More.</p>`));
  const doc = await required(book.sections[0]).createDocument();
  expect(doc.querySelector('[role=doc-noteref]')?.textContent).toBe('[1]');
  expect(book.sections[1]?.linear).toBe('no');
  const notes = await required(book.sections[1]).createDocument();
  expect(notes.querySelector('[role=doc-footnote]')?.textContent).toContain('More.');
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
