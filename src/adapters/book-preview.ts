import {
  publicationPreview,
  type PublicationPreview,
} from '../document-core/publication-preview.js';
import { fb2Format, mobiFormat } from './foliate/book-format.js';
import { openEpubPreview, paragraphs, previewBook } from './foliate/epub-preview.js';
import { projectHtml } from './html/projection.js';
import { HtmlSource } from './html/source.js';
import { decodeTxt } from './txt/source.js';

export function supportsBook(format: string): boolean {
  return ['epub', 'html', 'htm', 'txt', 'fb2', 'mobi', 'prc', 'azw3'].includes(format);
}

export async function openBookPreview(
  format: string,
  data: ArrayBuffer,
  signal: AbortSignal,
): Promise<PublicationPreview> {
  signal.throwIfAborted();
  const bytes = new Uint8Array(data);
  if (format === 'epub') return openEpubPreview(data, signal);
  if (format === 'txt') {
    const text = decodeTxt(bytes).text.replace(/\r\n?/gu, '\n');
    return publicationPreview(
      { kind: 'book', initialSection: 0, sections: ['body'] },
      async () => text,
      signal,
    );
  }
  if (format === 'html' || format === 'htm') {
    const text = paragraphs(new HtmlSource(bytes, projectHtml).doc);
    return publicationPreview(
      { kind: 'book', initialSection: 0, sections: ['body'] },
      async () => text,
      signal,
    );
  }
  const book =
    format === 'fb2'
      ? await fb2Format.open(fb2Format.parse(bytes))
      : await mobiFormat.open(mobiFormat.parse(bytes));
  return previewBook(book, signal);
}
