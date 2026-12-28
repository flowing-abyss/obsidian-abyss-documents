import { sampleBook } from '../../src/adapters/foliate/fixture.test-support.js';
import { mobiFixture } from '../../src/adapters/foliate/mobi-fixture.test-support.js';

export const nightWalkFormats = ['fb2', 'mobi'] as const;
export const bookFormats = ['epub', ...nightWalkFormats] as const;
export type BookFormat = (typeof bookFormats)[number];
export type NightWalkFormat = (typeof nightWalkFormats)[number];

function fb2(body: string): Uint8Array {
  return new TextEncoder().encode(
    `<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
    <description><title-info><book-title>Trails</book-title><lang>en</lang></title-info></description>
    <body>${body}</body></FictionBook>`,
  );
}

export function twoChapters(format: BookFormat, paragraphs: string): Uint8Array {
  if (format === 'mobi')
    return mobiFixture(`<p>${paragraphs}</p><mbp:pagebreak/><p>good night</p>`);
  return format === 'epub'
    ? sampleBook(paragraphs)
    : fb2(`<section><p>${paragraphs}</p></section><section><p>good night</p></section>`);
}

export function twoHeadings(format: BookFormat, paragraphs: string): Uint8Array {
  if (format === 'mobi')
    return mobiFixture(
      `<h2>First trail</h2><p>${paragraphs}</p><h2>Second trail</h2><p>${paragraphs}</p>`,
    );
  if (format === 'epub')
    return sampleBook(
      `${paragraphs}</p><div id="next"><h2>Second trail</h2><p>${paragraphs}</p></div><p>`,
      'reflowable',
      undefined,
      '<li><a href="a.xhtml#next">Second trail</a></li>',
    );
  return fb2(`<section>
    <section><title><p>First trail</p></title><p>${paragraphs}</p></section>
    <section><title><p>Second trail</p></title><p>${paragraphs}</p></section>
    </section>`);
}

export function nightWalk(format: NightWalkFormat, passage: string): Uint8Array {
  const emphasis = format === 'mobi' ? 'em' : 'emphasis';
  const paragraphs = Array.from({ length: 240 }, (_, i) =>
    i === 117
      ? `<p><${emphasis}>${passage}</${emphasis}></p>`
      : `<p>${String(i)}. По тропе мы вышли к реке. 🌙 На берегу росли сосны.</p>`,
  ).join('');
  const river = `<p><strong>Lantern light</strong> on the water.</p>${paragraphs}`;
  const note = '<p>The bridge was built in spring.</p>';
  if (format === 'fb2')
    return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description><title-info><book-title>Night walk</book-title><lang>ru</lang></title-info></description>
<body>
<section><title><p>The river</p></title>${river}</section>
<section><title><p>The bridge</p></title><p>Crossing the river <a type="note" l:href="#note">[1]</a></p></section>
<section><title><p>The valley</p></title><p>Sunrise.</p></section>
</body>
<body name="notes"><section id="note">${note}</section></body>
</FictionBook>`);

  const html = `<guide><reference type="text" title="The river" filepos="0000000000"></reference></guide>
<h2>The river</h2>${river}
<mbp:pagebreak/><h2>The bridge</h2><p>Crossing the river <sup><a filepos="1111111111">[1]</a></sup></p>
<mbp:pagebreak/><h2>The valley</h2><p>Sunrise.</p>
<mbp:pagebreak/><p>1</p>${note}`;
  const filepos = (target: string) => {
    const offset = new TextEncoder().encode(html.slice(0, html.indexOf(target))).length;
    return String(offset).padStart(10, '0');
  };
  return mobiFixture(
    html.replace('0000000000', filepos('<h2>')).replace('1111111111', filepos('<p>1</p>')),
  );
}
