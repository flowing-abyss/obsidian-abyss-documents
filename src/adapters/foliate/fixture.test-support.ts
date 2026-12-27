import { strToU8, zipSync } from 'fflate';

export function sampleBook(
  text = 'hello 🌙 world',
  layout = 'reflowable',
  second = '<p id="night">good night</p>',
  extraHeadings = '',
): Uint8Array {
  const html = (body: string): Uint8Array =>
    strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Night</title></head><body>${body}</body></html>`,
    );
  return zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'package.opf': strToU8(
      `<package version="3.0" xmlns="http://www.idpf.org/2007/opf" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:6a9dc361-1b4e-4e16-b9f0-36df9240d28e</dc:identifier><dc:title>Night</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta><meta property="rendition:layout">${layout}</meta></metadata><manifest><item id="toc" href="toc.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
    ),
    'toc.xhtml': html(
      `<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol><li><a href="a.xhtml">Stars</a></li>${
        extraHeadings
      }<li><a href="b.xhtml#night">Night</a></li></ol></nav>`,
    ),
    'a.xhtml': html(`<p>${text}</p>`),
    'b.xhtml': html(second),
  });
}
