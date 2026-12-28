import { sampleBook } from '../../src/adapters/foliate/fixture.test-support.js';

export const bookFormats = ['epub', 'fb2'] as const;
export type BookFormat = (typeof bookFormats)[number];

function fb2(body: string): Uint8Array {
  return new TextEncoder().encode(
    `<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
    <description><title-info><book-title>Trails</book-title><lang>en</lang></title-info></description>
    <body>${body}</body></FictionBook>`,
  );
}

export function twoChapters(format: BookFormat, paragraphs: string): Uint8Array {
  return format === 'epub'
    ? sampleBook(paragraphs)
    : fb2(`<section><p>${paragraphs}</p></section><section><p>good night</p></section>`);
}

export function twoHeadings(format: BookFormat, paragraphs: string): Uint8Array {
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
