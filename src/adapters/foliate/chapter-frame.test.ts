import { expect, it, onTestFinished, vi } from 'vitest';
import { loadChapterFrame } from './chapter-frame.js';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
import { resolveMark } from './marks-chapter.js';
import { offsets, openPublication, point } from './publication.js';
import { inlinePublisherStyles } from './publisher-styles.js';

const local = 'blob:http://localhost/test';

it('keeps marks and CFI positions when stylesheets occur inside the body', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook(
        '<link rel="stylesheet" href="missing.css"/><link rel="stylesheet" href="theme.css"/><b>Word</b> after',
      ),
    ),
  );
  onTestFinished(() => {
    book.destroy();
  });
  const section = book.sections[0];
  if (section === undefined) throw new Error('Missing fixture chapter.');
  const source = await section.createDocument();
  const rendered = await section.createDocument();
  rendered.querySelector('link[href="theme.css"]')?.setAttribute('href', 'blob:theme');
  vi.stubGlobal(
    'fetch',
    async () => new Response('b { color: red }', { headers: { 'content-type': 'text/css' } }),
  );
  await inlinePublisherStyles(window, rendered);
  const bold = rendered.querySelector('b')?.firstChild;
  if (bold == null) throw new Error('Missing text.');
  const range = rendered.createRange();
  range.selectNodeContents(bold);
  const mark = {
    ...offsets(range),
    source: 'a.xhtml',
    id: crypto.randomUUID(),
    created: '2026-01-01T00:00:00Z',
    color: '#ffff00',
    comment: '',
  };
  expect(resolveMark(source, mark)?.toString()).toBe('Word');
  expect(
    book.resolveCFI(point(book, 0, range)).anchor(source).startContainer.parentElement?.localName,
  ).toBe('b');
  expect(rendered.head.querySelector('style')?.textContent).toContain('red');
});

function fixture() {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  document.body.append(frame);
  onTestFinished(() => {
    frame.remove();
  });
  return frame;
}

async function loadSandbox(frame: HTMLIFrameElement): Promise<void> {
  await vi.waitFor(() => {
    expect(frame.hasAttribute('srcdoc')).toBe(true);
  });
  frame.dispatchEvent(new Event('load'));
}

it('rejects non-local chapters without navigating the frame', async () => {
  const frame = fixture();
  await expect(loadChapterFrame(frame, 'https://invalid.example')).rejects.toThrow('local EPUB');
  expect(frame.hasAttribute('src')).toBe(false);
});

it.each([local, 'blob:app://obsidian/chapter'])(
  'preserves the XML tree and inlines only local CSS from %s',
  async (src) => {
    const frame = fixture();
    const xml =
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="blob:style" media="screen"/><link rel="stylesheet" href="missing.css"/><link rel="stylesheet" href="blob:image"/></head><body><p><span/>After<img src="blob:image"/></p></body></html>';
    const css = 'p { color: #345; }';
    const read = vi.fn(async (url: string) =>
      url === 'blob:style'
        ? new Response(css, { headers: { 'content-type': 'text/css' } })
        : new Response(xml),
    );
    vi.stubGlobal('fetch', read);
    const loaded = loadChapterFrame(frame, src);
    await loadSandbox(frame);
    expect(frame.srcdoc).not.toContain('After');
    await loaded;
    const doc = frame.contentDocument;
    expect(doc?.querySelector('span')?.nextSibling?.textContent).toBe('After');
    expect(doc?.querySelector('img')?.getAttribute('src')).toBe('blob:image');
    expect(doc?.querySelector('style[media="screen"]')?.textContent).toBe(css);
    expect(doc?.querySelector('link')).toBeNull();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(read.mock.calls).toEqual([[src], ['blob:style'], ['blob:image']]);
  },
);

it('rejects invalid chapter XML before insertion', async () => {
  const frame = fixture();
  vi.stubGlobal('fetch', async () => new Response('<bad>'));
  await expect(loadChapterFrame(frame, local)).rejects.toThrow('Invalid EPUB');
  expect(frame.hasAttribute('srcdoc')).toBe(false);
});

it('resolves nested publisher styles in place without following external or circular imports', async () => {
  // jsdom only exposes a CSSOM in its main document.
  vi.spyOn(document.implementation, 'createHTMLDocument').mockReturnValue(document);
  const frame = fixture();
  const xml = `<html xmlns="http://www.w3.org/1999/xhtml"><head>
      <style>@import "blob:layout"; p { color: red }</style>
      <link rel="stylesheet" href="blob:layout" media="print" title="Chapter" id="theme"/>
    </head><body><p>After</p></body></html>`;
  const files = new Map([
    [
      'blob:layout',
      '@import url("blob:font") layer(book) supports(display:grid) screen; @import "https://invalid.example/font.css"; p { color: blue }',
    ],
    [
      'blob:font',
      '@import "blob:layout"; @font-face { font-family: Publisher; src: url("blob:local") }',
    ],
  ]);
  const read = vi.fn(async (url: string) =>
    url === local
      ? new Response(xml)
      : new Response(files.get(url), { headers: { 'content-type': 'text/css' } }),
  );
  vi.stubGlobal('fetch', read);
  const loaded = loadChapterFrame(frame, local);
  await loadSandbox(frame);
  await loaded;
  const styles = frame.contentDocument?.querySelectorAll('style');
  expect(styles).toHaveLength(5);
  expect(styles?.[0]?.textContent).toMatch(
    /@layer book.*@supports.*display:grid.*@media screen.*@font-face.*blob:local/su,
  );
  expect(styles?.[1]?.textContent).toContain('blue');
  expect(styles?.[2]?.textContent).toContain('red');
  expect(styles?.[3]?.matches('style[media="print"][title="Chapter"]:not([id])')).toBe(true);
  expect(styles?.[3]?.textContent).toContain('@font-face');
  expect(styles?.[4]?.id).toBe('theme');
  expect(frame.contentDocument?.head.textContent).not.toContain('@import');
  expect(read.mock.calls.map(([url]) => url)).toEqual([local, 'blob:layout', 'blob:font']);
});

it('bounds generated styles even when many small imports share a long condition', async () => {
  const doc = document.implementation.createHTMLDocument();
  vi.spyOn(document.implementation, 'createHTMLDocument').mockReturnValue(document);
  const sheet = doc.createElement('style');
  sheet.textContent = `@import "blob:layout" layer(${'a'.repeat(90_000)});`;
  doc.head.append(sheet);
  vi.stubGlobal(
    'fetch',
    async (url: string) =>
      new Response(url === 'blob:layout' ? '@import "blob:leaf";'.repeat(200) : 'p{color:red}', {
        headers: { 'content-type': 'text/css' },
      }),
  );
  await expect(inlinePublisherStyles(window, doc)).rejects.toThrow('EPUB stylesheets too large');
});

it('rejects a chapter when its reader window is gone', async () => {
  const frame = document.implementation.createHTMLDocument().createElement('iframe');
  await expect(loadChapterFrame(frame, local)).rejects.toThrow('Reader window unavailable');
});

it('keeps the chapter and its other styles when a CSS blob is unavailable', async () => {
  const frame = fixture();
  const xml = `<html xmlns="http://www.w3.org/1999/xhtml"><head>
    <link rel="stylesheet" href="blob:gone"/><style>p {font-family: serif}</style>
    </head><body><p>Chapter</p></body></html>`;
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const cause = new TypeError('Failed to fetch');
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === local) return new Response(xml);
    throw cause;
  });
  const loaded = loadChapterFrame(frame, local);
  await loadSandbox(frame);
  await loaded;
  expect(frame.contentDocument?.body.textContent).toBe('Chapter');
  expect(frame.contentDocument?.querySelector('style')?.textContent).toContain('serif');
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining('abyss-documents'),
    expect.objectContaining({ cause }),
  );
});

it.each(['load', 'error'])('waits for the fixed page image to settle on %s', async (event) => {
  const frame = fixture();
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body><img loading="lazy" src="blob:image"/></body></html>',
      ),
  );
  const loaded = loadChapterFrame(frame, local, true);
  await loadSandbox(frame);
  await vi.waitFor(() => {
    expect(frame.contentDocument?.querySelector('img')?.loading).toBe('eager');
  });
  frame.contentDocument?.querySelector('img')?.dispatchEvent(new Event(event));
  await loaded;
});

it('uses the declared fixed viewport without waiting for lazy illustrations', async () => {
  const frame = fixture();
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        '<html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=400,height=600"/></head><body><img loading="lazy" src="blob:image"/></body></html>',
      ),
  );
  const loaded = loadChapterFrame(frame, local, true);
  await loadSandbox(frame);
  await loaded;
  expect(frame.contentDocument?.querySelector('img')?.getAttribute('loading')).toBe('lazy');
});

it('keeps the original SVG text positions and the order of cascade layers before imports', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook(
        '<svg xmlns="http://www.w3.org/2000/svg"><style>@layer defaults, book; @import "palette.css" layer(book);</style><style>text{fill:url(#gradient)}</style><text>Word</text></svg><style>text{fill:blue}</style>After',
      ),
    ),
  );
  onTestFinished(() => {
    book.destroy();
  });
  const doc = await book.sections[0]?.createDocument();
  if (doc == null) throw new Error('Missing fixture chapter.');
  const before = doc.body.textContent;
  const style = doc.querySelector('style');
  if (style === null) throw new Error('Missing SVG style.');
  style.textContent = style.textContent.replace('palette.css', 'blob:palette');
  vi.spyOn(document.implementation, 'createHTMLDocument').mockReturnValue(document);
  vi.stubGlobal(
    'fetch',
    async () => new Response('text { fill: red }', { headers: { 'content-type': 'text/css' } }),
  );
  await inlinePublisherStyles(window, doc);
  expect(doc.body.textContent).toBe(before);
  expect(doc.querySelector('svg')?.children).toHaveLength(3);
  expect(doc.querySelector('svg style')).toBeNull();
  expect(doc.body.textContent).toContain('text{fill:url(#gradient)}');
  expect(doc.head.textContent).toMatch(/url\(#gradient\).*fill:blue/su);
  expect(doc.head.textContent).toMatch(/@layer defaults, book;.*@layer book.*fill: red/su);
});
