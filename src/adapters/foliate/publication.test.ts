import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
import { offsets, openPublication, point, safeMarkup, textRange } from './publication.js';

describe('reading untrusted books', () => {
  it('removes active content and navigation without shifting offsets', () => {
    const html = safeMarkup(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><meta http-equiv="refresh" content="0;url=https://invalid.example"/></head><body onload="bad()"><script>evil</script><img src="//example.org/a"/><p>😀<b>hi</b></p></body></html>',
    );
    const doc = new DOMParser().parseFromString(html, 'application/xhtml+xml');
    expect(doc.querySelector('script,[onload],img[src],[http-equiv="refresh"]')).toBeNull();
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
    const range = textRange(doc, 5, 7);
    expect(range.toString()).toBe('hi');
    expect(offsets(range)).toMatchObject({ start: 5, end: 7 });
  });
  it('rejects custom entities and malformed content', () => {
    expect(() => safeMarkup('<!ENTITY x SYSTEM "x">')).toThrow();
    expect(() => safeMarkup('<html>')).toThrow();
  });
});

it('blocks scripts and hands internal links to the reader', async () => {
  const book = await openPublication(
    new EpubArchive(
      sampleBook(
        '<a href="b.xhtml#night" target="_blank" ping="p">Night</a><a href="https://invalid.example">Away</a>',
      ),
    ),
  );
  const doc = await book.sections[0]?.createDocument();
  if (doc === undefined) throw new Error();
  expect(doc.querySelector('a[role="link"][tabindex="0"]')?.getAttribute('data-book-href')).toBe(
    'b.xhtml#night',
  );
  expect(doc.querySelector('a[href],a[ping],a[target]')).toBeNull();
  const script = { isScript: true, allow: true };
  book.transformTarget.dispatchEvent(new CustomEvent('load', { detail: script }));
  expect(script.allow).toBe(false);
  expect(() => point(book, 2)).toThrow();
  expect(() => textRange(doc, 0, 100)).toThrow(RangeError);
  book.destroy();
});

it('strips non-stylesheet resources and active SVG content', () => {
  const svg = safeMarkup(
    '<svg><link href="theme.css" rel="stylesheet"/><link rel="prefetch" href="next.xhtml"/><animate/><image href="art.png"/></svg>',
  );
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  expect(doc.querySelector('link[rel="prefetch"], animate')).toBeNull();
  expect(doc.querySelector('link')?.getAttribute('href')).toBe('theme.css');
  expect(doc.querySelector('image')?.getAttribute('href')).toBe('art.png');
  expect(() => safeMarkup('<html><body/></html>')).toThrow();
});

it.each([
  [
    'mixed layout',
    '<itemref idref="a"/>',
    '<itemref idref="a" properties="rendition:layout-pre-paginated"/>',
    /mixed/iu,
  ],
  [
    'unsupported spine item',
    'href="a.xhtml" media-type="application/xhtml+xml"',
    'href="a.xhtml" media-type="text/plain"',
    /chapter type/iu,
  ],
] as const)('rejects a book with %s', async (_name, from, to, error) => {
  const files = unzipSync(sampleBook());
  const opf = files['package.opf'];
  if (opf === undefined) throw new Error();
  files['package.opf'] = strToU8(strFromU8(opf).replace(from, to));
  const book = new EpubArchive(zipSync(files, { level: 0 }));
  await expect(openPublication(book)).rejects.toThrow(error);
});
