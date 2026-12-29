import { describe, expect, it } from 'vitest';
import type { EpubMark } from '../foliate/epub-state.js';
import { HtmlSource } from './source.js';

const position = 'html:1:12:abcdef12:10000';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const original = encoder.encode(
  '\uFEFF<!doctype html>\r\n<p>one <mark>old</mark> one <a href="#x"><i>😄&amp;B</i></a>\r\n<p>end',
);
const a: EpubMark = {
  source: 'body',
  id: '01234567-aaaa-bbbb-cccc-123456789abc',
  color: '#ffed00',
  start: 8,
  end: 15,
  exact: 'one 😄&B',
  prefix: 'one old ',
  suffix: '\nend',
  comment: '</mark>--><script>hidden!</script>',
  created: '2026-01-02T03:04:05Z',
};
const b: EpubMark = {
  ...a,
  id: 'abcd4567-aaaa-bbbb-cccc-123456789abc',
  color: '#abcdef',
  start: 13,
  end: 18,
  exact: '&B\nen',
  prefix: 'one old one 😄',
  suffix: 'd',
};

function project(input: string): Document {
  const doc = new DOMParser().parseFromString(input, 'text/html');
  doc.querySelectorAll('script,style,template').forEach((el) => {
    el.remove();
  });
  return doc;
}

function read(input: string | Uint8Array): HtmlSource {
  return new HtmlSource(typeof input === 'string' ? encoder.encode(input) : input, project);
}

describe('HTML source', () => {
  it.each(['a < b > c', '< 42', '3 < 5', 'x<2', 'one <'])(
    'preserves literal comparisons in text: %s',
    async (exact) => {
      const input = `<p>${exact}</p>`;
      const mark = { ...a, start: 0, end: exact.length, exact, prefix: '', suffix: '' };
      const saved = await read(input).write(position, [mark]);
      const parsed = project(decoder.decode(saved));
      expect(Array.from(parsed.querySelectorAll('mark'), (el) => el.textContent).join('')).toBe(
        exact,
      );
      expect(decoder.decode(await read(saved).write(null, []))).toBe(input);
    },
  );

  it('splits overlapping portable highlights at links and restores every original byte', async () => {
    const source = read(original);
    const bytes = await source.write(position, [a, b]);
    const html = decoder.decode(bytes);
    expect(html).toContain('<mark>old</mark>');
    expect(html).toContain('&amp;B</mark></i></a>');
    expect(html).not.toContain('hidden!');
    const browser = project(html);
    const fragment = browser.querySelector('i mark:last-child');
    expect(fragment?.getAttribute('data-abyss-id')).toBe(`${a.id} ${b.id}`);
    expect(fragment?.getAttribute('style')).toContain(b.color);
    expect(browser.querySelector('p:last-child mark')?.textContent).toBe('en');
    const reopened = read(bytes);
    expect(reopened.doc.isEqualNode(source.doc)).toBe(true);
    expect(reopened.state).toEqual({
      position,
      marks: [a, b],
      marksWritable: true,
      positionWritable: true,
    });
    expect(reopened.samePublication(source)).toBe(true);
    expect(source.samePublication(read(decoder.decode(original).slice(1)))).toBe(false);
    const underneath = await reopened.write(null, [a]);
    expect(
      project(decoder.decode(underneath)).querySelector('i mark')?.getAttribute('style'),
    ).toContain(a.color);
    expect(Array.from(await read(underneath).write(null, []))).toEqual(Array.from(original));
  });

  it.each([
    ['<p>Cross the <strong>blue</strong> bridge', 'Cross the blue bridge'],
    ['<pre>\r\nCross the <b>blue</b>\r\n bridge', 'Cross the blue\n bridge'],
    ['<p>Cross the > blue &unknown; bridge', 'Cross the > blue &unknown; bridge'],
  ])('includes whitespace by an inline boundary in %s', async (input, exact) => {
    const source = read(input);
    const saved = await source.write(null, [
      { ...a, start: 0, end: exact.length, prefix: '', exact, suffix: '' },
    ]);
    const doc = project(decoder.decode(saved));
    expect(Array.from(doc.querySelectorAll('mark'), (mark) => mark.textContent).join('')).toBe(
      exact,
    );
    expect(await read(saved).write(null, [])).toEqual(encoder.encode(input));
  });

  it('does not mistake prose or another reader’s attribute for ownership', async () => {
    const input =
      '<p data-abyss-identifier="foreign">Abyss uses data-abyss-id and abyss-documents:reader:1: in HTML.';
    const saved = await read(input).write(position, []);
    expect(await read(saved).write(null, [])).toEqual(encoder.encode(input));
  });

  it('rejects a saved trailer swallowed by raw text even if a declaration mimics it', async () => {
    const saved = decoder.decode(await read('<p>Hello').write(position, []));
    const trailer = saved.slice(saved.indexOf('<!--abyss-'));
    const source = read(`<p>Hello<!${trailer.slice(4, -3)}><textarea>unfinished${trailer}`);
    expect(source.state.positionWritable).toBe(false);
    await expect(source.write(position, [])).rejects.toThrow();
  });

  it('updates only the trailer when reading further', async () => {
    const saved = await read(original).write(null, [a]);
    const next = await read(saved).write(position, [a]);
    expect(decoder.decode(saved).split('<!--abyss-')[0]).toBe(
      decoder.decode(next).split('<!--abyss-')[0],
    );
    const cleared = await read(next).write(position, []);
    expect(read(cleared).state.position).toBe(position);
    expect(await read(cleared).write(null, [])).toEqual(original);
  });

  it('supports tightly adjacent anchors, numeric references and leading text', async () => {
    const raw = 'A&#x1F604;&#38;C\r\nD</body></html>';
    const saved = await read(raw).write(null, [
      { ...a, start: 0, end: 2, exact: 'A😄', prefix: '', suffix: '&C\nD' },
      { ...b, start: 2, end: 6, exact: '&C\nD', prefix: 'A😄', suffix: '' },
    ]);
    expect(decoder.decode(saved)).toContain('A&#x1F604;</mark><mark');
    expect(await read(saved).write(null, [])).toEqual(encoder.encode(raw));
  });

  it.each([
    '<!--abyss-documents:reader:1:!?-->',
    '<!--abyss-documents:reader:2:abc-->',
    '<!--unfinished',
    '<!abyss-documents:reader:1:><textarea>unfinished',
    '<textarea>unfinished',
    '<script>unfinished',
    '<mark data-abyss-id="other">x</mark>',
  ])('locks damaged or unsupported files ending in %s', async (tail) => {
    const source = read(`<p>Text${tail}`);
    expect(source.state.marksWritable).toBe(false);
    expect(source.state.positionWritable).toBe(false);
    await expect(source.write(position, [])).rejects.toThrow();
  });

  it('locks stale anchors, duplicate records, forged and misplaced tags without losing valid comments', async () => {
    const html = decoder.decode(await read(original).write(null, [a]));
    const i = html.indexOf('<!--abyss-documents:');
    const wrapper = html.slice(html.indexOf('<mark data'), html.indexOf('</mark></i>') + 7);
    for (const changed of [
      html.replace('old', 'new'),
      html.replace(a.color, b.color),
      html.replace(wrapper, ''),
      html.replace(wrapper, `<script>${wrapper}</script>`),
      html.replace(wrapper, `<span title='${wrapper}'>x</span>`),
      html.replace('one </mark>', 'two </mark>'),
    ]) {
      const current = read(changed);
      expect(current.state.marks).toEqual([a]);
      expect(current.state.marksWritable).toBe(false);
    }
    expect(read(html + html.slice(i)).state.positionWritable).toBe(false);
    expect(read(`${html}\n`).state.positionWritable).toBe(false);
  });

  it('neutralizes stale owned highlights in the read-only projection and leaves other markup intact', async () => {
    const source = read('<p>blue <mark>old</mark>');
    const mark = { ...a, start: 0, end: 4, exact: 'blue', prefix: '', suffix: ' old' };
    const saved = decoder.decode(await source.write(position, [mark]));
    const edited = saved
      .replace('blue', 'pink')
      .replace(
        '<mark>old</mark>',
        `<mark>old</mark><mark data-abyss-id="${b.id}" style="background-color:#abcdef;color:inherit">foreign</mark><mark data-abyss-id="${a.id}" class="custom">custom</mark>`,
      );
    const bytes = encoder.encode(edited);
    const stale = read(bytes);
    expect(stale.state.marksWritable).toBe(false);
    expect(stale.state.marks).toEqual([mark]);
    expect(stale.doc.body.textContent).toBe('pink oldforeigncustom');
    expect(Array.from(stale.doc.querySelectorAll('mark'), (m) => m.textContent)).toEqual([
      'old',
      'foreign',
      'custom',
    ]);
    await expect(stale.write(null, [])).rejects.toThrow();
    expect(decoder.decode(bytes)).toBe(edited);
  });

  it('protects the original when an edit extends the context past the old end', async () => {
    const source = read('<p>hello</p>');
    const mark = { ...a, start: 0, end: 5, exact: 'hello', prefix: '', suffix: '' };
    const saved = decoder.decode(await source.write(position, [mark]));
    const changed = read(saved.replace('</p>', '</p><p>world</p>'));
    expect(changed.state.marks).toEqual([mark]);
    expect(changed.state.marksWritable).toBe(false);
    expect(changed.state.positionWritable).toBe(false);
  });

  it('reuses only a verified projection of the identical marked document', async () => {
    const bytes = await read(original).write(null, [a, b]);
    const source = read(bytes);
    const moved = await source.write(position, [a, b]);
    const copy = new HtmlSource(moved, project, source);
    expect(copy.doc).toBe(source.doc);
    expect(copy.state.position).toBe(position);
    const html = decoder.decode(moved);
    const trailer = html.slice(html.indexOf('<!--abyss-'));
    for (const changed of [html.slice(1), html.replace('old', 'new'), html + trailer, `${html} `]) {
      const current = new HtmlSource(encoder.encode(changed), project, source);
      expect(current.doc).not.toBe(source.doc);
    }
    const stale = read(html + trailer);
    expect(new HtmlSource(moved, project, stale).doc).not.toBe(stale.doc);
  });

  it('rejects invalid positions, unsafe values and stale anchor writes', async () => {
    const source = read(original);
    for (const invalid of ['html:2:3:12345678:0', 'html:1:4:ffffabcd:10001', 'bad']) {
      await expect(source.write(invalid, [])).rejects.toThrow();
    }
    for (const change of [
      { color: '" x="' },
      { id: 'bad' },
      { source: 'other' },
      { prefix: 'new' },
      { suffix: '!' },
      { exact: 'changed' },
    ]) {
      await expect(source.write(null, [{ ...a, ...change }])).rejects.toThrow();
    }
    expect(() => read(new Uint8Array([0xff]))).toThrow(/UTF-8/u);
  });

  it.each(['<textarea>A</textarea>', '<svg><text>A</text></svg>', '<p>&fjlig;'])(
    'never writes inside unsafe contexts or half of an entity %s',
    async (raw) => {
      await expect(
        read(raw).write(null, [
          {
            ...a,
            start: 0,
            end: 1,
            exact: raw.includes('fjlig') ? 'f' : 'A',
            prefix: '',
            suffix: '',
          },
        ]),
      ).rejects.toThrow();
    },
  );
});
