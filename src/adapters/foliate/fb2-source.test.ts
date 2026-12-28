import { describe, expect, it } from 'vitest';
import { Fb2Source } from './fb2-source.js';

// eslint-disable-next-line sonarjs/no-clear-text-protocols -- FictionBook namespace.
const namespace = 'http://www.gribuser.ru/xml/fictionbook/2.0';
const owner = 'urn:abyss-documents:reader:1';
const mark = {
  id: 'aaaabbbb-cccc-dddd-eeee-111122223333',
  source: '/body[1]/*[1]',
  start: 0,
  end: 2,
  exact: 'Я🌱',
  prefix: '',
  suffix: ' останусь',
  created: '2026-12-27T18:21:15.000Z',
  color: '#b0Fa09',
  comment: 'Заметка 👋 <&>',
};
const position = 'fb2:Здесь 🌿';
const state = { version: 1, position, marks: [mark] };
const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));
const base64 = (text: string) => Buffer.from(text).toString('base64');
const payload = base64(JSON.stringify(state));
const record = (data = payload, type = owner) =>
  `<custom-info info-type="${type}">${data}</custom-info>`;
const body = '<body><section><p>Я🌱 останусь</p></section></body><binary id="image">AQID</binary>';
const xml = (metadata: string) =>
  `<FictionBook xmlns="${namespace}">${metadata}${body}</FictionBook>`;
const book = (custom = '') => xml(`<description><title-info/>${custom}</description>`);
const parse = (input: string) => new Fb2Source(utf8(input));
const writable = { positionWritable: true, marksWritable: true };

describe('FB2 embedded reader state', () => {
  it('inserts one ASCII field before output, preserving every surrounding byte', () => {
    const foreign = record('А &amp; B', 'other');
    const before =
      `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\r\n<FictionBook xmlns="${namespace}">\r\n` +
      `<!-- ${record()} --><description data='a>b'><title-info><![CDATA[</description><output/>]]></title-info>` +
      `<?skip <output/> ?>${foreign}\r\n  `;
    const after = `<output/><output/></description>\r\n${body}</FictionBook>`;
    const original = parse(before + after);
    expect(original.state).toEqual({ position: null, marks: [], ...writable });
    const saved = original.write(position, [mark]);
    expect(saved).toEqual(utf8(before + record() + after));
    const reopened = new Fb2Source(saved);
    expect(reopened.state).toEqual({ position, marks: [mark], ...writable });
    expect(reopened.samePublication(original)).toBe(true);
    expect(original.samePublication(reopened)).toBe(true);
    const edited = { ...mark, comment: '🗒️' };
    const changed = new Fb2Source(reopened.write(null, [edited]));
    expect(changed.state).toEqual({ position: null, marks: [edited], ...writable });
    expect(changed.samePublication(original)).toBe(true);
    expect(changed.root.getElementsByTagNameNS(namespace, 'custom-info')).toHaveLength(2);
    expect(new Fb2Source(changed.write(position, [])).state.marks).toEqual([]);
  });

  it.each(['<!--><foo/>-->', '<!---><foo/>-->'])(
    'keeps foreign metadata on deletion when a comment starts with a partial delimiter %s',
    (comment) => {
      const foreign = comment + record('critical', 'owner');
      const own = record(base64(JSON.stringify({ ...state, position: null })));
      const source = parse(book(foreign + own));
      const cleared = source.write(null, []);
      expect(cleared).toEqual(utf8(book(foreign)));
      const reopened = new Fb2Source(cleared);
      expect(reopened.state).toEqual({ position: null, marks: [], ...writable });
      expect(reopened.samePublication(source)).toBe(true);
    },
  );

  it('uses the description prefix, ignoring other namespaces and fake closing tags', () => {
    const before =
      `<FictionBook xmlns="${namespace}" xmlns:f="${namespace}"><f:description xmlns="urn:other">` +
      '<custom-info>foreign</custom-info><output/><!-- </f:description> --><f:custom-info info-type="else">5</f:custom-info>';
    const after = `</f:description >${body}</FictionBook>`;
    const saved = parse(before + after).write(position, [mark]);
    expect(saved).toEqual(
      utf8(`${before}<f:custom-info info-type="${owner}">${payload}</f:custom-info>${after}`),
    );
    expect(new Fb2Source(saved).state.marks).toEqual([mark]);
  });

  it('only excludes its own record when comparing publications', () => {
    const foreign = record('book', 'library');
    const original = parse(book(foreign));
    const current = book(record() + foreign);
    expect(original.samePublication(parse(current))).toBe(true);
    for (const [from, to] of [
      ['останусь', 'уйду'],
      ['AQID', 'AQIE'],
      ['library', 'Library'],
      ['<title-info/>', '<title-info />'],
    ] as const) {
      expect(original.samePublication(parse(current.replace(from, to)))).toBe(false);
    }
  });

  it.each([
    '',
    '<description/>',
    '<description></description><description></description>',
    '<description><output/><custom-info info-type="x">y</custom-info></description>',
    `<description><title-info>${record()}</title-info></description>`,
    `<description>${record()}${record()}</description>`,
    `<description>${record(payload, 'urn:abyss-documents:reader:2')}</description>`,
    `<description>${record().replace('info-type', 'other="true" info-type')}</description>`,
  ])('keeps an ambiguous description read-only %#', (description) => {
    const source = parse(xml(description));
    expect(source.state).toMatchObject({ positionWritable: false, marksWritable: false });
    expect(() => source.write(position, [])).toThrow();
  });

  it.each([
    '',
    '!!',
    '/w==',
    '<item/>',
    `<!-- hidden -->${payload}`,
    base64('no JSON'),
    base64('{"version":2,"version":1,"position":null,"marks":[]}'),
    base64(JSON.stringify(state).replace('"start":0', '"st\\u0061rt":3,"start":0')),
    ...[
      { version: 2 },
      { future: true },
      { position: '' },
      { position: 7 },
      { marks: null },
      { marks: [mark, { ...mark, id: mark.id.toUpperCase() }] },
    ].map((change) => base64(JSON.stringify({ ...state, ...change }))),
  ])('never overwrites undecodable or unsupported records %#', (data) => {
    const source = parse(book(record(data)));
    expect(source.state).toEqual({
      position: null,
      marks: [],
      positionWritable: false,
      marksWritable: false,
    });
    expect(() => source.write(null, [])).toThrow();
  });

  it.each([
    { start: -1 },
    { start: 0.1 },
    { end: 0 },
    { end: 3 },
    { exact: '' },
    { exact: 1 },
    { exact: 'Я\ud83c', suffix: '\udf31 останусь' },
    { prefix: '\ud83c' },
    { suffix: '\udf31' },
    { prefix: null },
    { suffix: 1 },
    { comment: false },
    { color: 'url(bad)' },
    { source: '' },
    { id: '?' },
    { created: '?' },
    { extra: true },
  ])('rejects invalid marks even in otherwise valid state %#', (change) => {
    const bad = JSON.stringify({ ...state, marks: [{ ...mark, ...change }] });
    expect(parse(book(record(base64(bad)))).state.marksWritable).toBe(false);
  });

  it('refuses invalid pending changes', () => {
    const source = parse(book());
    expect(() => source.write('', [])).toThrow();
    expect(() => source.write(null, [mark, mark])).toThrow();
    expect(() => source.write(null, [{ ...mark, end: Number.MAX_SAFE_INTEGER + 1 }])).toThrow();
  });
});

describe('FB2 XML and encoding', () => {
  it('preserves inert declaration examples in comments, CDATA and processing instructions', () => {
    const example = '<!DOCTYPE FictionBook><?xml-stylesheet href="file.xsl"?>';
    const original = xml(
      `<!-->${example}--><?note <!DOCTYPE FictionBook>?>` +
        `<description><title-info><![CDATA[${example}]]></title-info></description>`,
    );
    const source = parse(original);
    const reopened = new Fb2Source(source.write(position, [mark]));
    expect(reopened.state).toEqual({ position, marks: [mark], ...writable });
    expect(reopened.write(null, [])).toEqual(utf8(original));
  });

  it.each(['windows-1251', 'CP1251'])(
    'splices real %s bytes with Cyrillic on both sides',
    (label) => {
      // CP1251 bytes for Книга and Ёж.
      const before = Uint8Array.of(
        ...utf8(
          `<?xml version="1.0" encoding='${label}'?><FictionBook xmlns="${namespace}"><description><title-info>`,
        ),
        0xca,
        0xed,
        0xe8,
        0xe3,
        0xe0,
        ...utf8('</title-info>\r\n'),
      );
      const after = Uint8Array.of(
        ...utf8('</description><body><section><p>'),
        0xa8,
        0xe6,
        ...utf8('</p></section></body></FictionBook>'),
      );
      const source = new Fb2Source(Uint8Array.of(...before, ...after));
      expect(source.root.textContent).toBe('Книга\nЁж');
      const saved = source.write(position, [mark]);
      expect(saved).toEqual(Uint8Array.of(...before, ...utf8(record()), ...after));
      const reopened = new Fb2Source(saved);
      expect(reopened.state).toEqual({ position, marks: [mark], ...writable });
      expect(reopened.samePublication(source)).toBe(true);
      expect(reopened.write(null, [])).toEqual(Uint8Array.of(...before, ...after));
    },
  );

  it.each(['LE', 'BE'])('preserves UTF-16%s with BOM and Unicode before the insert', (order) => {
    const encode = (text: string) => {
      const bytes = Buffer.from(`\uFEFF<?xml version="1.0" encoding="UTF-16"?>${text}`, 'utf16le');
      return new Uint8Array(order === 'LE' ? bytes : bytes.swap16());
    };
    const title = record('🌱', 'test');
    const source = new Fb2Source(encode(book(title)));
    const saved = source.write(position, [mark]);
    expect(saved).toEqual(encode(book(title + record())));
    expect(new Fb2Source(saved).state.position).toBe(position);
  });

  it.each([
    '<FictionBook/>',
    '<root/>',
    '<FictionBook xmlns="else"><body/></FictionBook>',
    book().slice(0, -1),
    book('&undefined;'),
    `<!DOCTYPE FictionBook [<!ENTITY x "123">]>${book('&x;')}`,
    `<?xml-stylesheet href="file.xsl"?>${book()}`,
    `<!--><!DOCTYPE fake>--><!DOCTYPE FictionBook>${book()}`,
    `<!--<?xml-stylesheet?>--><?xml-stylesheet href="file.xsl"?>${book()}`,
    `<?xml version="1.0" encoding="ISO-8859-1"?>${book()}`,
    `\uFEFF<?xml version="1.0" encoding="windows-1251"?>${book()}`,
    `<?xml version="1.0" encoding="UTF-16"?>${book()}`,
  ])('rejects unsafe or malformed input %#', (invalid) => {
    expect(() => parse(invalid)).toThrow();
  });

  it('never decodes broken UTF-8 with substitution', () => {
    expect(() => new Fb2Source(Uint8Array.of(...utf8(book()), 0xc3))).toThrow();
  });
});
