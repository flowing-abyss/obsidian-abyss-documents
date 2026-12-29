import type { BookTarget } from 'foliate-js/epub.js';
import { expect, it, vi } from 'vitest';
import type { FoliateBook } from './book.js';
import { openFb2 } from './fb2-book.js';
import { followReference } from './footnotes.js';
import { Illustrations } from './illustration.js';
import { Navigation } from './navigation.js';
import { offsets, textRange } from './publication.js';
import { inlinePublisherStyles } from './publisher-styles.js';

// eslint-disable-next-line sonarjs/no-clear-text-protocols -- FB2 namespace identifier, never fetched.
const namespace = 'http://www.gribuser.ru/xml/fictionbook/2.0';
const xlink = 'http://www.w3.org/1999/xlink';
function root(xml: string): Element {
  const doc = new DOMParser().parseFromString(
    `<FictionBook xmlns="${namespace}" xmlns:x="${xlink}" xmlns:f="${namespace}">${xml}</FictionBook>`,
    'application/xml',
  );
  if (doc.querySelector('parsererror') !== null) throw new Error('Bad fixture.');
  return doc.documentElement;
}

function section(book: FoliateBook, index = 0) {
  const item = book.sections[index];
  if (item === undefined) throw new Error('Missing chapter.');
  return item;
}

function anchor(target: BookTarget | null) {
  if (typeof target?.anchor !== 'function') throw new Error('Missing anchor.');
  return target.anchor;
}

function point(book: FoliateBook, index = 0, range?: Range) {
  if (book.point === undefined) throw new Error('Missing point.');
  return book.point(index, range);
}

it('maps source text exactly across inline markup, stanza lines, tables and extension elements', async () => {
  const xml = root(`<f:body><f:section>
    <f:p>One &#x1f314;<f:emphasis>two</f:emphasis><!--skip--><f:strong>three</f:strong><![CDATA[ <raw>]]></f:p>
    <poem><stanza><v>A<emphasis>b</emphasis></v><v>Cd</v></stanza></poem>
    <empty-line/><table><tr><th colspan="2">Top</th></tr><tr><td rowspan="2">Left</td><td>Right</td></tr></table>
    <unknown><x:p>foreign</x:p></unknown>
  </f:section></f:body>`);
  const doc = await section(openFb2(xml)).createDocument();
  expect(doc.documentElement.namespaceURI).toBe('http://www.w3.org/1999/xhtml');
  expect(doc.body.textContent).toBe(xml.firstElementChild?.firstElementChild?.textContent);
  expect(doc.querySelector('p > em + strong')?.textContent).toBe('three');
  expect(doc.querySelector('blockquote')?.textContent).toBe('AbCd');
  expect(doc.querySelector('blockquote em')?.textContent).toBe('b');
  expect(doc.querySelectorAll('blockquote .verse')).toHaveLength(2);
  expect(doc.querySelector('br')).not.toBeNull();
  expect(doc.querySelector('table th[colspan="2"]')?.textContent).toBe('Top');
  expect(doc.querySelector('table td[rowspan="2"]')?.textContent).toBe('Left');
  expect(offsets(textRange(doc, 9, 16))).toMatchObject({ start: 9, end: 16, exact: '🌔twothr' });
});

it('keeps book and chapter titles distinct, including nested sections and multi-line headings', async () => {
  const book = openFb2(
    root(`<description><title-info><book-title>Collected</book-title></title-info></description>
    <body><title><p>Collected</p></title>
      <section><title><p>Book</p><p>I</p></title>
        <section><title><p>Part</p></title><section><title id="leaf"><p>Deep <emphasis>section</emphasis></p></title></section></section>
        <section><title><p>Sibling</p></title></section>
      </section>
      <section><section><title><p>Last</p></title></section></section>
    </body>`),
  );
  expect(book.toc).toMatchObject([
    { label: 'Collected' },
    {
      label: 'Book I',
      subitems: [{ label: 'Part', subitems: [{ label: 'Deep section' }] }, { label: 'Sibling' }],
    },
    { label: 'Last' },
  ]);
  expect((await section(book).createDocument()).querySelector('h1')?.textContent).toBe('Collected');
  const doc = await section(book, 1).createDocument();
  expect(doc.querySelector('h2')?.textContent).toBe('BookI');
  const address = book.toc?.[1]?.subitems?.[0]?.subitems?.[0]?.href ?? '';
  const target = book.resolveHref(address);
  expect(target?.index).toBe(1);
  const title = anchor(target)(doc);
  expect(title).toBe(doc.querySelector('h4'));
  expect(title).toBe(anchor(book.resolveHref('#leaf'))(doc));
  expect(() => anchor(target)(document)).toThrow();
});

it('opens an XLink footnote in its named body and returns to the clicked reference', async () => {
  const book = openFb2(
    root(`<body><section><p id="from">One<a type="note" x:href="#note">1</a></p></section></body>
    <body name="notes"><title><p>Notes</p></title><section id="note"><title><p>1</p></title><p>Note text<a x:href="#from">Back</a></p></section></body>`),
  );
  expect(book.sections.map((s) => s.id)).toEqual([
    '/body[1]/*[1]',
    '/body[2]/*[1]',
    '/body[2]/*[2]',
  ]);
  expect(section(book, 2).linear).toBe('no');
  const page = await section(book).createDocument();
  const link = page.querySelector('[data-book-href="#note"][role="doc-noteref"][tabindex="0"]');
  if (link === null) throw new Error('Missing reference.');
  const to = book.resolveHref(section(book).resolveHref('#note'));
  if (to === null) throw new Error('Missing note.');
  expect(to.index).toBe(2);
  const doc = await section(book, 2).createDocument();
  const returns: BookTarget[] = [];
  const target = followReference(to, link, 0, (back) => {
    returns.push(back);
  });
  expect(anchor(target)(doc)).toBe(doc.querySelector('section[role="doc-footnote"]'));
  expect(doc.querySelector('[role="doc-backlink"]')?.getAttribute('data-book-href')).toBe('#from');
  doc.querySelector('button')?.click();
  expect(doc.body.textContent).toBe('1Note textBack');
  expect(anchor(returns[0] ?? null)(page)).toBe(link);
});

it('lands on a specific note paragraph and places the return control beside it', async () => {
  const book = openFb2(
    root(`<body><section><p>River<a type="note" x:href="#two">[2]</a></p></section></body>
    <body name="notes"><section><p id="one">First</p><p id="two">Second</p></section></body>`),
  );
  const page = await section(book).createDocument();
  const link = page.querySelector('a');
  const target = book.resolveHref('#two');
  if (link === null || target === null) throw new Error('Missing reference.');
  const doc = await section(book, target.index).createDocument();
  const back = vi.fn<(target: BookTarget) => void>();
  const note = anchor(followReference(target, link, 0, back))(doc);
  expect(note).toBe(doc.querySelectorAll('p')[1]);
  doc.querySelector<HTMLButtonElement>('p[data-abyss-note] > button')?.click();
  expect(anchor(back.mock.calls[0]?.[0] ?? null)(page)).toBe(link);
});

it('only projects unique internal targets, inert text and local raster data', async () => {
  const blobs = trackBlobs();
  const book = openFb2(
    root(`<body><section id="safe" onload="bad()" style="color:red">
    <image x:href="#art" alt="&lt;img onload='x'&gt;"/><image x:href="https://invalid.example/#art"/>
    <image x:href="#vector"/><image x:href="#lie"/><image x:href="#bad"/><image x:href="#twice"/>
    <a x:href="javascript:run()">one</a><a href="#safe">two</a><a x:href="//invalid.example/#safe">three</a>
    <a x:href="#dup">four</a><a x:href="#safe" onclick="bad()">five</a><p id="dup"/><p id="dup"/>
    <style>bad CSS</style><script>bad()</script><iframe srcdoc="&lt;script&gt;bad()"/>
    <x:img src="https://invalid.example"/><constructor>&lt;/span&gt;</constructor></section></body>
    <binary id="art" content-type="image/png">iVBORw0K
    GgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=</binary>
    <binary id="vector" content-type="image/svg+xml">PHN2Zy8+</binary>
    <binary id="lie" content-type="image/png">PHN2Zy8+</binary>
    <binary id="bad" content-type="image/png">iVBORw0KGgo;bad</binary>
    <binary id="twice" content-type="image/jpeg">/9j/</binary><binary id="twice" content-type="image/jpeg">/9j/</binary>`),
  );
  const doc = await load(book, blobs);
  expect(doc.querySelectorAll('[src]')).toHaveLength(1);
  const png = blobs.get(doc.querySelector('img')?.src ?? '');
  if (png === undefined) throw new Error('Missing local image.');
  expect(png.type).toBe('image/png');
  expect(new Uint8Array(await png.arrayBuffer()).slice(0, 8)).toEqual(
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
  );
  expect(doc.querySelector('img')?.alt).toBe("<img onload='x'>");
  expect(
    doc.querySelector(
      'script,iframe,body style,[href],[srcdoc],[style],[onclick],[onload],constructor',
    ),
  ).toBeNull();
  expect(doc.body.textContent).toContain('</span>');
  expect(doc.querySelectorAll('[data-book-href]')).toHaveLength(1);
  expect(doc.querySelector('[role="link"]')?.textContent).toBe('five');
  expect(book.resolveHref('#dup')).toBeNull();
  expect(book.resolveHref('https://invalid.example/#safe')).toBeNull();
  book.destroy();
  expect(blobs.size).toBe(0);
});

it('preserves the second identical occurrence by scalar offset and bounds its context', async () => {
  const repeated = '🌙'.repeat(60);
  const source = root(
    `<body><section><p>${repeated}<emphasis>${repeated}</emphasis></p></section></body>`,
  );
  const book = openFb2(source);
  const doc = await section(book).createDocument();
  const range = doc.createRange();
  range.setStart(doc.querySelector('em')?.firstChild ?? doc.body, 8);
  range.setEnd(doc.querySelector('em')?.firstChild ?? doc.body, 24);
  const address = point(book, 0, range);
  expect(address).toMatch(/^fb2:/u);
  expect(address).not.toContain('🌙'.repeat(25));
  const reopened = openFb2(source);
  const fresh = await section(reopened).createDocument();
  const restored = anchor(reopened.resolveHref(address))(fresh);
  if (!(restored instanceof Range)) throw new Error('Missing point.');
  expect(restored.collapsed).toBe(true);
  expect(restored.startContainer).toBe(fresh.querySelector('em')?.firstChild);
  expect(offsets(restored).start).toBe(64);
  expect(point(reopened, 0, restored)).toBe(address);
});

it('rejects invalid addresses, changed context and a changed chapter at navigation time', async () => {
  const xml =
    '<body><section><p>Now</p><p>here</p></section><section><p>Nowhere</p></section></body>';
  const book = openFb2(root(xml));
  const doc = await section(book).createDocument();
  const point0 = point(book);
  const address = point(book, 0, textRange(doc, 3, 7));
  const changed = openFb2(root(xml.replace('Now', 'No')));
  expect(changed.resolveHref(address)).toBeNull();
  expect(changed.resolveHref(point0)).toBeNull();
  const shorter = openFb2(root('<body><section><p>No</p></section></body>'));
  expect(shorter.resolveHref(address)).toBeNull();
  expect(shorter.resolveHref(point(book, 1))).toBeNull();
  for (const s of ['fb2:', 'fb2:{}', 'fb2:[]', `fb2:${'1'.repeat(1024)}`, `${address} `])
    expect(book.resolveHref(s)).toBeNull();
  expect(() => point(book, 42)).toThrow();
  expect(() => point(book, 1, textRange(doc, 1, 3))).toThrow();
  expect(() => point(book, 0, document.createRange())).toThrow();
  const target = book.resolveHref(address);
  doc.body.append('changed');
  expect(() => anchor(target)(doc)).toThrow();
  expect(() => point(book, 0, textRange(doc, 0, 3))).toThrow();
});

it('restores image-only sections, paragraph boundaries and a caret at the end', async () => {
  const book = openFb2(
    root(
      '<body><image x:href="#cover"/><section><p>blue</p><p>moon🌙</p></section></body><binary id="cover" content-type="image/jpeg">/9j/</binary>',
    ),
  );
  const target = book.resolveHref(point(book));
  expect(target?.index).toBe(0);
  expect(target?.anchor).toBe(0);
  const cover = await section(book).createDocument();
  expect(cover.querySelector('img')).not.toBeNull();
  expect(cover.querySelector('[src]')).toBeNull();
  const doc = await section(book, 1).createDocument();
  for (const offset of [0, 4, 9]) {
    const range = doc.createRange();
    range.selectNodeContents(doc.body);
    if (offset === 9) range.collapse(false);
    else range.setStart(doc.querySelector('p')?.firstChild ?? doc.body, offset);
    const address = point(book, 1, range);
    const restored = anchor(book.resolveHref(address))(doc);
    if (!(restored instanceof Range)) throw new Error('Missing point.');
    expect(offsets(restored).start).toBe(offset);
  }
  expect(() => openFb2(root('<body/>'))).toThrow();
});

function trackBlobs() {
  const blobs = new Map<string, Blob>();
  let next = 0;
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL(blob: Blob) {
        const url = `blob:test-${++next}`;
        blobs.set(url, blob);
        return url;
      },
      revokeObjectURL(url: string) {
        blobs.delete(url);
      },
    }),
  );
  return blobs;
}

async function load(book: FoliateBook, blobs: Map<string, Blob>, index = 0) {
  const url = await section(book, index).load?.();
  const blob = blobs.get(url ?? '');
  if (blob === undefined) throw new Error('Missing chapter blob.');
  const source = await blob.text();
  const doc = new DOMParser().parseFromString(source, 'application/xhtml+xml');
  await inlinePublisherStyles(window, doc);
  return doc;
}

it('loads isolated XHTML lazily and revokes each chapter URL on unload or destroy', async () => {
  const blobs = trackBlobs();
  const book = openFb2(
    root('<body><section><p>&lt;script&gt; &amp; &#13;</p></section><section/></body>'),
  );
  const chapter = section(book);
  expect(blobs.size).toBe(0);
  const first = await chapter.load?.();
  expect(first).toMatch(/^blob:/u);
  const blob = blobs.get(first ?? '');
  if (blob === undefined) throw new Error('Missing chapter blob.');
  expect(blob.type).toBe('application/xhtml+xml');
  const source = await blob.text();
  const doc = new DOMParser().parseFromString(source, 'application/xhtml+xml');
  expect(doc.querySelector('parsererror,script')).toBeNull();
  expect(doc.body.textContent).toBe('<script> & \r');
  expect(await chapter.load?.()).toBe(first);
  chapter.unload?.();
  expect(blobs.size).toBe(0);
  expect(await chapter.load?.()).not.toBe(first);
  await section(book, 1).load?.();
  expect(blobs.size).toBe(2);
  book.destroy();
  expect(blobs.size).toBe(0);
  expect(() => chapter.load?.()).toThrow();
});

it('shares a lazy illustration between references, chapters and zoom until the book is closed', async () => {
  const repeated = '<image x:href="#photo" alt="Photo"/>'.repeat(60);
  const xml = root(`<body><section><p>First</p>${repeated}</section><image x:href="#photo"/></body>
    <binary id="photo" content-type="image/jpeg">/9j/</binary>
    <binary id="unused" content-type="image/jpeg">/9j/</binary>`);
  const blobs = trackBlobs();
  const book = openFb2(xml);
  const searchable = await section(book).createDocument();
  expect(searchable.body.textContent).toBe('First');
  expect(blobs.size).toBe(0);
  const doc = await load(book, blobs);
  const images = Array.from(doc.querySelectorAll('img'));
  expect(images).toHaveLength(60);
  const src = images[0]?.src ?? '';
  expect(src).toMatch(/^blob:/u);
  expect(images.every((el) => el.src === src)).toBe(true);
  expect(blobs.get(src)?.type).toBe('image/jpeg');
  expect(blobs.size).toBe(2);
  const zoom = new Illustrations(vi.fn());
  zoom.attach(doc);
  expect(images[0]?.getAttribute('aria-haspopup')).toBe('dialog');
  const frame = document.createElement('iframe');
  document.body.append(frame);
  try {
    const outer = frame.contentDocument;
    if (outer === null) throw new Error('Missing preview frame.');
    const prototype = Object.getPrototypeOf(outer.createElement('dialog')) as HTMLDialogElement;
    Object.assign(prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    expect(zoom.open(images[0] ?? null, outer)).toBe(true);
    expect(outer.querySelector('dialog img')?.getAttribute('src')).toBe(src);
  } finally {
    zoom.close();
    frame.remove();
  }
  section(book).unload?.();
  expect(blobs.size).toBe(1);
  const next = await load(book, blobs, 1);
  expect(next.querySelector('img')?.src).toBe(src);
  book.destroy();
  expect(blobs.size).toBe(0);
});

it('does not let duplicate source IDs or XML comments redirect the next heading', async () => {
  const book = openFb2(
    root(`<body><section><p id="dup">first</p><p id="dup">second</p>
  <section><title><!--ignore--><p>Chapter</p></title></section>
  <section><title><empty-line/></title></section></section></body>`),
  );
  const doc = await section(book).createDocument();
  expect(book.resolveHref('#dup')).toBeNull();
  const target = book.resolveHref(book.toc?.[0]?.href ?? '');
  expect(anchor(target)(doc)).toBe(doc.querySelector('h3'));
  expect(book.toc).toMatchObject([{ label: 'Chapter' }]);
});

it('carries chapter hierarchy past six levels with subtitle and attribution intact', async () => {
  const deep = `${'<section>'.repeat(
    6,
  )}<title><p>Seventh</p></title><subtitle>More</subtitle><text-author>Name</text-author>${'</section>'.repeat(
    6,
  )}`;
  const book = openFb2(root(`<body>${deep}</body>`));
  const doc = await section(book).createDocument();
  expect(doc.querySelector('h6[aria-level="7"]')?.textContent).toBe('Seventh');
  expect(doc.querySelector('h6[aria-level="8"]')?.textContent).toBe('More');
  expect(doc.querySelector('p')?.textContent).toBe('Name');
});

it('uses the entire Unicode scalar if the renderer bisects a surrogate pair', async () => {
  const book = openFb2(root('<body><section><p>abc😀def</p></section></body>'));
  const doc = await section(book).createDocument();
  const range = doc.createRange();
  range.setStart(doc.querySelector('p')?.firstChild ?? doc.body, 4);
  expect(point(book, 0, range)).toBe(point(book, 0, textRange(doc, 3, 4)));
});

it('starts formatted XML chapters on the first block even when indentation has no layout box', async () => {
  const book = openFb2(
    root('<body><section>\n   <title><p>First line</p></title></section></body>'),
  );
  const doc = await section(book).createDocument();
  const address = point(book);
  const target = anchor(book.resolveHref(address))(doc);
  if (!(target instanceof Range)) throw new Error('Missing range.');
  expect(target.startContainer).toBe(doc.body);
  expect(point(book, 0, target)).toBe(address);
});

it.each(['section section', 'h3', 'h3 .line'])(
  'anchors an indented %s to its own heading text',
  async (selector) => {
    const book = openFb2(
      root(`<body><section><p>Previous 🌙</p>
  <section>
    <title>
      <p>  <emphasis>Next heading</emphasis></p>
    </title>
    <p>Next paragraph</p>
  </section></section></body>`),
    );
    const doc = await section(book).createDocument();
    const sampled = doc.createRange();
    const block = doc.querySelector(selector);
    if (block === null) throw new Error('Missing heading block.');
    sampled.setStart(block, 0);
    const address = point(book, 0, sampled);
    const reopened = await section(book).createDocument();
    const restored = anchor(book.resolveHref(address))(reopened);
    if (!(restored instanceof Range)) throw new Error('Missing heading point.');
    expect(restored.startContainer).toBe(reopened.querySelector('em')?.firstChild);
    expect(restored.startOffset).toBe(0);
    expect(point(book, 0, restored)).toBe(address);
  },
);

it('keeps a page starting with a non-breaking space on its own paragraph', async () => {
  const book = openFb2(root('<body><section><p>Here</p><p>&#160;</p><p>Next</p></section></body>'));
  const doc = await section(book).createDocument();
  const paragraph = doc.querySelectorAll('p')[1];
  if (paragraph == null) throw new Error('Missing paragraph.');
  const sample = doc.createRange();
  sample.setStart(paragraph, 0);
  const restored = anchor(book.resolveHref(point(book, 0, sample)))(doc);
  if (!(restored instanceof Range)) throw new Error('Missing caret.');
  expect(restored.startContainer).toBe(paragraph.firstChild);
  expect(restored.startOffset).toBe(0);
});

it('keeps a text caret at the end of a paragraph before inter-block indentation', async () => {
  const book = openFb2(root('<body><section><p>Here</p>\n   <p>Next</p></section></body>'));
  const doc = await section(book).createDocument();
  const here = doc.querySelector('p')?.firstChild;
  if (here == null) throw new Error('Missing paragraph.');
  const sample = doc.createRange();
  sample.setStart(here, 4);
  const address = point(book, 0, sample);
  const restored = anchor(book.resolveHref(address))(doc);
  if (!(restored instanceof Range)) throw new Error('Missing caret.');
  expect(restored.startContainer).toBe(here);
  expect(restored.startOffset).toBe(4);
  expect(point(book, 0, restored)).toBe(address);
});

it('distinguishes an image from the following text at the same scalar offset', async () => {
  trackBlobs();
  const xml = `<body><section><p>Earlier 🌙</p><image x:href="#missing"/><image x:href="#art"/><p>Following</p></section></body>
  <binary id="art" content-type="image/jpeg">/9j/</binary>`;
  const book = openFb2(root(xml));
  const doc = await section(book).createDocument();
  const sample = doc.createRange();
  sample.setStart(doc.querySelector('img') ?? doc, 0);
  const picture = point(book, 0, sample);
  sample.setStart(doc.querySelector('p:last-child')?.firstChild ?? doc, 0);
  const following = point(book, 0, sample);
  expect(picture).not.toBe(following);
  const fresh = await section(book).createDocument();
  const restored = anchor(book.resolveHref(picture))(fresh);
  const text = anchor(book.resolveHref(following))(fresh);
  if (!(restored instanceof Range && text instanceof Range)) throw new Error('Missing point.');
  expect(restored.startContainer).toBe(fresh.querySelector('img'));
  expect(text.startContainer).toBe(fresh.querySelector('p:last-child')?.firstChild);
  expect(point(book, 0, restored)).toBe(picture);
  const gone = openFb2(root(xml.replace('<image x:href="#art"/>', '')));
  expect(gone.resolveHref(picture)).toBeNull();
  for (const damaged of [xml.replace('#art', '#other'), xml.replace('/9j/', '/9j/!')]) {
    expect(openFb2(root(damaged)).resolveHref(picture)).toBeNull();
  }
  const moved = openFb2(
    root(xml.replace('Earlier 🌙', 'Earlier ').replace('<p>Following', '🌙<p>Following')),
  );
  expect(moved.resolveHref(picture)).toBeNull();
  expect(moved.resolveHref(following)).not.toBeNull();
  sample.setStartBefore(doc.querySelector('img') ?? doc);
  expect(point(book, 0, sample)).toBe(picture);
  fresh.querySelector('img')?.remove();
  expect(() => anchor(book.resolveHref(picture))(fresh)).toThrow();
});

it('counts embedded CDATA before illustrations and rejects invalid image ordinals', async () => {
  trackBlobs();
  const book = openFb2(
    root(`<body><section><p><![CDATA[Before]]></p><image x:href="#art"/></section></body>
  <binary id="art" content-type="image/jpeg">/9j/</binary>`),
  );
  const doc = await section(book).createDocument();
  const sample = doc.createRange();
  sample.setStart(doc.querySelector('img') ?? doc, 0);
  const address = point(book, 0, sample);
  expect(book.resolveHref(address)).not.toBeNull();
  for (const image of [0, null, '2', -1, 2.1]) {
    const invalid = `fb2:${JSON.stringify(['/body[1]/*[1]', 6, 'Before', '', image])}`;
    expect(book.resolveHref(invalid)).toBeNull();
  }
});

it('restores a nested illustration before later prose, and the second of two textless images', async () => {
  trackBlobs();
  const image = '<image x:href="#art"/>';
  const book = openFb2(
    root(`<body><section><p>First</p><section>\n  ${image}<p>Later</p></section></section>
  <section>${image}${image}</section></body><binary id="art" content-type="image/jpeg">/9j/</binary>`),
  );
  for (const [index, selector] of ['section section', 'img:last-child'].entries()) {
    const doc = await section(book, index).createDocument();
    const sample = doc.createRange();
    sample.setStart(doc.querySelector(selector) ?? doc, 0);
    const address = point(book, index, sample);
    const fresh = await section(book, index).createDocument();
    const restored = anchor(book.resolveHref(address))(fresh);
    if (!(restored instanceof Range)) throw new Error('Missing illustration.');
    expect(restored.startContainer).toBe(fresh.querySelectorAll('img')[index]);
    expect(point(book, index, restored)).toBe(address);
  }
});

it('restores text immediately after a leading illustration separately from opening the chapter', async () => {
  const book = openFb2(
    root(`<body><section><image x:href="#art"/><p>First line</p></section></body>
    <binary id="art" content-type="image/jpeg">/9j/</binary>`),
  );
  const doc = await section(book).createDocument();
  const address = point(book, 0, textRange(doc, 0, 1));
  expect(address).not.toBe(point(book));
  const target = anchor(book.resolveHref(address))(doc);
  if (!(target instanceof Range)) throw new Error('Missing range.');
  expect(target.startContainer).toBe(doc.querySelector('p')?.firstChild);
  expect(target.startOffset).toBe(0);
  expect(point(book, 0, target)).toBe(address);
});

it('skips missing standalone artwork without renumbering the XML source', async () => {
  const book = openFb2(
    root(`<body><image x:href="#missing"/><image x:href="#broken"/>
  <section><title><p>First</p></title><p>Start</p></section></body>
  <binary id="broken" content-type="image/jpeg">/9j/!</binary>`),
  );
  expect(book.sections.map((s) => s.id)).toEqual(['/body[1]/*[3]']);
  expect(book.resolveHref(book.toc?.[0]?.href ?? '')?.index).toBe(0);
  expect((await section(book).createDocument()).body.textContent).toBe('FirstStart');
  book.destroy();
});

it('names each search hit after its own nested heading across inline markup', async () => {
  const book = openFb2(
    root(`<body><section>
  <section><title><p>North</p></title><p>🌙 river crossing</p></section>
  <section><title><p>South</p></title><p>river <emphasis>crossing</emphasis></p></section>
  </section></body>`),
  );
  const nav = new Navigation(book);
  let names: string[] = [];
  await nav.search('river crossing', (result) => {
    names = result.hits.map((hit) => hit.chapter ?? '');
  });
  expect(names).toEqual(['North', 'South']);
  book.destroy();
});
