import { zipSync } from 'fflate';
import { expect, it } from 'vitest';
import { EpubArchive } from './epub-archive.js';
import { readState, writeState, type EpubMark } from './epub-state.js';

const metadata = 'META-INF/metadata.xml';
const annotations = 'META-INF/annotations.json';
const position = 'epubcfi(/6/2)';
const other = 'epubcfi(/6/4[<&>]!/4/2/1:37)';
const namespace = 'urn:abyss-documents:reader:1';
const owner = 'urn:abyss-documents:reader';
const context = 'https://www.w3.org/ns/epub-anno.jsonld';
// eslint-disable-next-line sonarjs/no-clear-text-protocols -- OCF metadata namespace, never fetched.
const root = 'http://www.idpf.org/2013/metadata';
const source = 'OPS/текст 1.xhtml';
const mark: EpubMark = {
  id: '11111111-2222-4333-8444-555555555555',
  source,
  start: 3,
  end: 6,
  exact: '😀é',
  prefix: 'the',
  suffix: 'end',
  color: '#af03b6',
  comment: 'abc <script>',
  created: '2026-01-02T03:04:05.000Z',
};
const encode = (value: string) => new TextEncoder().encode(value);
const fixture = (extra: Record<string, string> = {}) =>
  zipSync({
    mimetype: [encode('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': encode(
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'book.opf': encode('<package/>'),
    [source]: encode('<html><body>the😀éend</body></html>'),
    ...Object.fromEntries(Object.entries(extra).map(([name, value]) => [name, encode(value)])),
  });
const book = new EpubArchive(fixture());
const withXml = (xml: string) => new EpubArchive(fixture({ [metadata]: xml }));
const withJson = (json: string) => new EpubArchive(fixture({ [annotations]: json }));
const xml = (value: string) => `<metadata xmlns="${root}">${value}</metadata>`;
const owned = `<pos:position xmlns:pos="${namespace}" attr='untouched'>${position}</pos:position>`;
const foreign = {
  id: 'urn:uuid:22222222-2222-4333-8444-555555555555',
  type: 'Annotation',
  motivation: 'highlighting',
  created: mark.created,
  target: { source, selector: [{ type: 'TextPositionSelector', start: 3, end: 6 }] },
  body: { type: 'TextualBody', value: 'foreign' },
};
const set = {
  '@context': context,
  id: 'urn:uuid:33333333-2222-4333-8444-555555555555',
  type: 'AnnotationSet',
  about: { 'dc:title': '👋' },
  items: [foreign],
};
const json = (archive: EpubArchive): unknown => JSON.parse(archive.text(annotations) ?? 'null');

it('writes and reopens only a position without creating an annotation set', () => {
  expect(readState(new EpubArchive(writeState(book, 'epubcfi(/6/2)', []))).position).toBe(
    'epubcfi(/6/2)',
  );
  const saved = new EpubArchive(writeState(book, position, []));
  expect(saved.has(annotations)).toBe(false);
  const doc = new DOMParser().parseFromString(saved.text(metadata) ?? '', 'application/xml');
  expect(doc.documentElement.namespaceURI).toBe(root);
  expect(doc.getElementsByTagNameNS(namespace, 'position').item(0)?.textContent).toBe(position);
});
it('returns the original archive even when callers supply equivalent fields in another order', () => {
  const bytes = fixture();
  expect(writeState(new EpubArchive(bytes), null, [])).toBe(bytes);
  const saved = writeState(book, position, [mark]);
  const { comment, ...rest } = mark;
  expect(writeState(new EpubArchive(saved), position, [{ comment, ...rest }])).toBe(saved);
});
it('edits only position text, preserving attributes, foreign prefixes, comments, CDATA and processing instructions', () => {
  const before = `<?xml version="1.0"?><m:metadata xmlns:m="${root}" x='>'><!-- ${owned} --><thing xmlns="x"><![CDATA[${owned}]]></thing>`;
  const after = '</m:metadata><?test value="</m:metadata>"?>';
  const original = withXml(before + owned + after);
  const saved = new EpubArchive(writeState(original, other, []));
  expect(saved.text(metadata)).toBe(
    before + owned.replace(position, 'epubcfi(/6/4[&lt;&amp;&gt;]!/4/2/1:37)') + after,
  );
  expect(readState(saved).position).toBe(other);
  const appended = new EpubArchive(writeState(withXml(before + after), position, []));
  expect(appended.text(metadata)?.startsWith(before)).toBe(true);
  expect(appended.text(metadata)?.endsWith(after)).toBe(true);
  expect(readState(appended).position).toBe(position);
});
it('expands empty prefixed root metadata without rewriting unrelated bytes', () => {
  const saved = new EpubArchive(
    writeState(withXml(`<x:metadata xmlns:x="${root}" attr='1'/><!--keep-->`), position, []),
  );
  expect(saved.text(metadata)).toContain("attr='1'>");
  expect(saved.text(metadata)).toContain('</x:metadata><!--keep-->');
  expect(readState(saved).position).toBe(position);
});
it.each([
  '<broken>',
  '<metadata/>',
  xml(owned + owned),
  xml(owned.replace(namespace, 'urn:abyss-documents:reader:2')),
  xml(owned.replace(position, 'oops')),
  xml(owned.replace(position, `<!--hello-->${position}`)),
  xml(`<item>${owned}</item>`),
  `<!DOCTYPE metadata>${xml('')}`,
])('blocks unsafe position writes, but permits independent annotations %#', (input) => {
  const archive = withXml(input);
  expect(readState(archive)).toMatchObject({
    position: null,
    positionWritable: false,
    marksWritable: true,
  });
  expect(() => writeState(archive, position, [])).toThrow();
  expect(new EpubArchive(writeState(archive, null, [mark])).text(metadata)).toBe(input);
});
it('writes an AnnotationSet using a relative URL, Unicode positions, and plain text', () => {
  const saved = new EpubArchive(writeState(book, null, [mark]));
  expect(saved.has(metadata)).toBe(false);
  expect(json(saved)).toMatchObject({
    '@context': context,
    type: 'AnnotationSet',
    id: expect.stringMatching(/^urn:uuid:[a-f0-9-]{36}$/u) as unknown,
    about: {},
    items: [
      {
        id: `urn:uuid:${mark.id}`,
        type: 'Annotation',
        created: mark.created,
        motivation: 'highlighting',
        target: {
          source: 'OPS/%D1%82%D0%B5%D0%BA%D1%81%D1%82%201.xhtml',
          selector: [{ type: 'TextPositionSelector', start: 3, end: 6 }],
        },
        body: { type: 'TextualBody', format: 'text/plain', value: 'abc <script>' },
      },
    ],
  });
  expect(readState(saved)).toEqual({
    position: null,
    positionWritable: true,
    marksWritable: true,
    marks: [mark],
  });
  const empty = new EpubArchive(writeState(saved, null, []));
  expect(empty.has(annotations)).toBe(false);
});
it('preserves non-owned annotations and fields when adding, recoloring, editing and deleting a mark', () => {
  const existing = { ...set, custom: { number: 0.25 } };
  const original = withJson(JSON.stringify(existing));
  expect(readState(original).marks).toEqual([]);
  const saved = new EpubArchive(writeState(original, position, [mark]));
  expect(json(saved)).toMatchObject({
    ...existing,
    items: [foreign, { id: `urn:uuid:${mark.id}` }],
  });
  const input = JSON.stringify({
    ...existing,
    items: [
      foreign,
      {
        ...foreign,
        id: `urn:uuid:${mark.id}`,
        target: {
          source,
          selector: [{ type: 'TextPositionSelector', start: 3, end: 6, unknown: 7 }],
        },
        body: { type: 'TextualBody', format: 'text/plain', value: mark.comment, tags: ['abc'] },
        [owner]: {
          version: 1,
          color: mark.color,
          prefix: mark.prefix,
          suffix: mark.suffix,
          exact: mark.exact,
        },
      },
    ],
  });
  const modified = { ...mark, color: '#bbbbbb', comment: '' };
  const edited = new EpubArchive(writeState(withJson(input), null, [modified]));
  expect(readState(edited).marks).toEqual([modified]);
  expect(json(edited)).toMatchObject({
    ...existing,
    items: [
      foreign,
      { target: { selector: [{ unknown: 7 }] }, body: { tags: ['abc'], value: '' } },
    ],
  });
  const empty = new EpubArchive(writeState(edited, null, []));
  expect(json(empty)).toEqual(existing);
});
it('keeps the identity of an initially empty foreign set after removing the last annotation', () => {
  const existing = { ...set, items: [] };
  const saved = new EpubArchive(writeState(withJson(JSON.stringify(existing)), null, [mark]));
  expect(readState(saved).marks).toEqual([mark]);
  expect(json(new EpubArchive(writeState(saved, null, [])))).toEqual(existing);
});
it('blocks colliding identifiers and invalid local selectors without discarding existing records', () => {
  const archive = withJson(JSON.stringify(set));
  expect(() => writeState(archive, null, [{ ...mark, id: foreign.id.slice(9) }])).toThrow();
  expect(() => writeState(archive, null, [mark, mark])).toThrow();
  expect(() => writeState(archive, null, [{ ...mark, start: 6 }])).toThrow();
  expect(() => writeState(archive, null, [{ ...mark, id: 'bad' }])).toThrow();
  expect(() => writeState(archive, null, [{ ...mark, source: 'missing' }])).toThrow();
  expect(() => writeState(archive, 'bad', [])).toThrow();
});
it.each([
  '{',
  '{}',
  JSON.stringify({ ...set, '@context': 'https://example.invalid' }),
  JSON.stringify({ ...set, items: [foreign, foreign] }),
  JSON.stringify({ ...set, items: [{ ...foreign, [owner]: { version: 2 } }] }),
  JSON.stringify({ ...set, items: [{ ...foreign, [owner]: { version: 1 } }] }),
  ...[
    '"extra":1,"extr\\u0061":2',
    '"extra":[{"key":1,"key":2}]',
    '"extra":9007199254740993',
    '"extra":1.00000000000000001',
    '"extra":1e999',
  ].map((extra) => `{${extra},${JSON.stringify(set).slice(1)}`),
])(
  'leaves incompatible, ambiguous or lossy JSON untouched while updating the position %#',
  (input) => {
    const archive = withJson(input);
    expect(readState(archive)).toMatchObject({ positionWritable: true, marksWritable: false });
    expect(() => writeState(archive, null, [mark])).toThrow();
    expect(new EpubArchive(writeState(archive, position, [])).text(annotations)).toBe(input);
  },
);
it('reads existing annotations in signed publications without allowing either write', () => {
  const archive = new EpubArchive(writeState(book, position, [mark]));
  const signed = new EpubArchive(
    fixture({
      'META-INF/signatures.xml': 'signed',
      [annotations]: archive.text(annotations) ?? '',
      [metadata]: archive.text(metadata) ?? '',
    }),
  );
  expect(readState(signed)).toEqual({
    position,
    marks: [mark],
    positionWritable: false,
    marksWritable: false,
  });
  expect(() => writeState(signed, other, [mark])).toThrow();
});

it('preserves an existing position when only annotations change', () => {
  const saved = new EpubArchive(writeState(book, position, []));
  const next = new EpubArchive(writeState(saved, null, [mark]));
  expect(next.text(metadata)).toBe(saved.text(metadata));
  expect(readState(next).position).toBe(position);
});
it('protects foreign XML with a mismatched character encoding', () => {
  const archive = withXml(`<?xml version="1.0" encoding="windows-1252"?>${xml('')}`);
  expect(readState(archive).positionWritable).toBe(false);
});
it('rejects selector changes to missing files without deleting the original annotation', () => {
  const saved = new EpubArchive(writeState(book, null, [mark]));
  expect(() => writeState(saved, null, [{ ...mark, source: 'unlisted.xhtml' }])).toThrow();
});
it('retains the set and unrelated fields after deleting its last owned annotation', () => {
  const saved = new EpubArchive(writeState(book, null, [mark]));
  const extended = withJson(
    `{"custom":{"empty":false,"key":"esc\\"aped"} ,${(saved.text(annotations) ?? '').slice(1)}`,
  );
  const next = new EpubArchive(writeState(extended, null, []));
  expect(json(next)).toMatchObject({ items: [], custom: { empty: false, key: 'esc"aped' } });
});
