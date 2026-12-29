import type { BookTarget } from 'foliate-js/epub.js';
import type { BookRenderer } from 'foliate-js/paginator.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TextSelection } from '../../document-core/annotation-interaction.js';
import type { ViewportEvent } from '../../document-core/document.js';
import { BookAnnotations } from './annotations.js';
import { epubFormat, fb2Format } from './book-format.js';
import type { FoliateBook } from './book.js';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
import { followReference } from './footnotes.js';
import { Navigation } from './navigation.js';
import { openPublication, point } from './publication.js';
import { BookSave } from './save.js';
import { FoliateViewport } from './viewport.js';

vi.mock('foliate-js/paginator.js', () => ({ createRenderer: renderer }));
vi.mock('foliate-js/fixed-layout.js', () => ({ createRenderer: renderer }));

function renderer(owner: Window) {
  let epub: FoliateBook,
    doc: Document,
    index = 0;
  const el = owner.document.createElement('section') as BookRenderer;
  const before = owner.document.createElement('style');
  const style = owner.document.createElement('style');
  el.open = (book) => {
    epub = book;
  };
  el.goTo = async (target: BookTarget) => {
    index = target.index;
    const item = epub.sections[index];
    if (item === undefined) throw new Error();
    const source = await item.createDocument();
    const frame = owner.document.createElement('iframe');
    el.replaceChildren(frame);
    const win = frame.contentDocument?.defaultView;
    if (win == null) throw new Error('No chapter window');
    doc = win.document;
    doc.documentElement.replaceWith(doc.importNode(source.documentElement, true));
    for (const img of doc.querySelectorAll('img[src="map.png"]'))
      img.setAttribute('src', 'blob:book-map');
    for (const cover of doc.querySelectorAll('image[href="map.png"]'))
      cover.setAttribute('href', 'blob:book-cover');
    doc.head.prepend(before);
    doc.head.append(style);
    Object.defineProperties(win, {
      CSS: { value: { highlights: new Map() } },
      Highlight: {
        value: class extends Set<Range> {
          constructor(...ranges: Range[]) {
            super(ranges);
          }
        },
      },
    });
    Object.defineProperty(win.Range.prototype, 'getClientRects', {
      value: () => [new DOMRect(5, 6, 40, 20)],
    });
    el.dispatchEvent(new CustomEvent('load', { detail: { doc, index } }));
    const anchor = typeof target.anchor === 'function' ? target.anchor(doc) : target.anchor;
    const range = anchor instanceof win.Range ? anchor : doc.createRange();
    if (range !== anchor) range.selectNodeContents(doc.body);
    el.dispatchEvent(
      new CustomEvent('relocate', { detail: { index, range, fraction: 0, reason: 'navigation' } }),
    );
  };
  el.getContents = () => [{ doc, index }];
  el.next = () => el.goTo({ index: 1 });
  el.prev = () => el.goTo({ index: 0 });
  el.setStyles = (css) => {
    [before.textContent, style.textContent] = typeof css === 'string' ? ['', css] : css;
  };
  el.destroy = vi.fn();
  return el;
}

async function setup(layout = 'reflowable', text = 'hello 🌙 world', second?: string) {
  const archive = new EpubArchive(sampleBook(text, layout, second));
  const book = await openPublication(archive);
  const save = new BookSave(
    epubFormat,
    { archive, token: { mtime: 0, sha256: 'a', byteSize: 1 } },
    vi.fn(),
    vi.fn(),
  );
  const events = vi.fn<(event: ViewportEvent) => void>();
  const writable = layout === 'reflowable';
  const marks = new BookAnnotations(book, save, writable, events);
  const view = new FoliateViewport(book, new Navigation(book), marks, {
    save,
    writable,
    start: null,
  });
  const host = document.body.createDiv();
  onTestFinished(async () => {
    await view.destroy();
    save.destroy();
    book.destroy();
    host.remove();
  });
  await view.mount(host);
  view.onEvent(events);
  const frame = host.querySelector<HTMLIFrameElement>('[data-document-viewport]');
  const pane = frame?.contentDocument?.querySelector<BookRenderer>('section');
  if (frame === null || pane == null) throw new Error('Missing book frame');
  function chapter() {
    const doc = pane?.getContents()[0]?.doc;
    if (doc === undefined) throw new Error('No chapter');
    return doc;
  }
  return { view, events, host, book, frame, pane, chapter, save };
}

it.each([
  ['  word', '  w'],
  ['\u200b🌙', '\u200b🌙'],
  ['Z', 'Z'],
])('gives the paginator a complete character after a wrap before %j', async (suffix, expected) => {
  const { view, pane, chapter, book } = await setup('reflowable', `Here${suffix}`);
  const doc = chapter();
  const text = doc.querySelector('p')?.firstChild;
  if (text == null) throw new Error('Missing text');
  const range = doc.createRange();
  range.setStart(text, 4);
  const address = point(book, 0, range);
  const navigate = vi.spyOn(pane, 'goTo').mockResolvedValue();
  await view.goTo({ coordinateSpace: 'text', section: 0, address }, { passive: true });
  const anchor = navigate.mock.calls[0]?.[0].anchor;
  if (typeof anchor !== 'function') throw new Error('Missing anchor');
  const restored = anchor(doc);
  if (restored == null || typeof restored === 'number' || !('startContainer' in restored))
    throw new Error('Missing range');
  expect(restored.startOffset).toBe(4);
  expect(restored.toString()).toBe(expected);
});

it('does not save passive layout changes and navigates to an address without physical pages', async () => {
  const { view, events } = await setup();
  expect(view.readingAnchor).toBeNull();
  view.setLayout({ pages: 'single', scrolling: 'continuous' });
  view.stepScale(1);
  expect(view.readingAnchor).toBeNull();
  expect(events).toHaveBeenCalledWith({ type: 'scale-change', scale: 1.1 });
  await view.turn(1);
  expect(view.readingAnchor).toMatchObject({ section: 1 });
  await view.goToFraction(0);
  expect(view.readingAnchor).toMatchObject({ section: 0 });
  const before = view.readingAnchor;
  await view.goTo({ coordinateSpace: 'text', section: 1, address: 'b.xhtml' }, { passive: true });
  expect(view.readingAnchor).toBe(before);
  expect(view.resumeLocation).toMatchObject({ section: 1 });
});

it('keeps fixed layout locations on their spine items and honors page zoom modes', async () => {
  const { view, events, pane } = await setup('pre-paginated');
  await view.goTo({ pageIndex: 1 });
  expect(events).toHaveBeenCalledWith({ type: 'page-change', pageIndex: 1 });
  expect(view.readingAnchor).toMatchObject({ section: 1 });
  view.setScale('page-width');
  expect(pane.getAttribute('zoom')).toBe('fit-width');
  view.setScale('page-fit');
  expect(pane.getAttribute('zoom')).toBe('fit-page');
  view.setScale(5);
  view.stepScale(1);
  expect(pane.getAttribute('zoom')).toBe('5');
});

it('adapts spreads to pane width and text size and restores the default paper', async () => {
  const { view, pane, frame, chapter } = await setup();
  const doc = chapter();
  const style = () => doc.defaultView?.getComputedStyle(doc.body);
  expect(pane.getAttribute('max-column-count')).toBe('1');
  Object.defineProperty(frame, 'clientWidth', { value: 1200 });
  view.setScale('page-width');
  expect(pane.getAttribute('max-column-count')).toBe('2');
  view.setScale(3);
  expect(pane.getAttribute('max-column-count')).toBe('1');
  const profile = { brightness: 1, contrast: 1, imageDim: 0 };
  view.setReadingColors({ ...profile, background: '#123456', foreground: '#ffffff' });
  expect(style()?.fontSize).toBe('36px');
  expect(style()?.backgroundColor).toBe('rgb(18, 52, 86)');
  view.setScale(0.1);
  view.setReadingColors({ ...profile, pageColors: null });
  expect(style()?.fontSize).toBe('12.6px');
  expect(style()?.backgroundColor).toBe('rgb(255, 255, 255)');
  expect(view.readingAnchor).toBeNull();
});

it('follows a link with Enter and reports a broken link without changing position', async () => {
  const { view, events, chapter } = await setup(
    'reflowable',
    '<a href="missing.xhtml">Bad</a><a href="b.xhtml#night">Next</a>',
  );
  const doc = chapter();
  const links = doc.querySelectorAll('a');
  links[0]?.click();
  await vi.waitFor(() => {
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'reader-error' }));
  });
  expect(view.readingAnchor).toBeNull();
  links[1]?.focus();
  doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  expect(chapter().querySelector('[aria-label^="Back to reference"]')).toBeNull();
});

it('leaves shortcuts alone and reverses only horizontal arrows for right-to-left books', async () => {
  const { view, book, chapter } = await setup();
  book.dir = 'rtl';
  function key(key: string, ctrlKey = false) {
    return chapter().dispatchEvent(
      new KeyboardEvent('keydown', { key, ctrlKey, cancelable: true }),
    );
  }
  expect(key('PageDown', true)).toBe(true);
  for (const shortcut of ['f', 'z', 's']) expect(key(shortcut, true)).toBe(false);
  expect(key('x')).toBe(true);
  expect(key('ArrowLeft')).toBe(false);
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  expect(key('ArrowRight')).toBe(false);
  await expect.poll(() => view.readingAnchor?.section).toBe(0);
  expect(key('PageDown')).toBe(false);
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
});

it('turns only on single edge taps outside controls in paginated mode', async () => {
  const { view, chapter, frame, events } = await setup('reflowable', '<button>Control</button>');
  Object.defineProperty(frame, 'clientWidth', { value: 500 });
  events.mockClear();
  function tap(x: number, target: Element = chapter().body, detail = 1) {
    target.dispatchEvent(
      new MouseEvent('click', { clientX: x, bubbles: true, cancelable: true, detail }),
    );
  }
  tap(250);
  expect(events).toHaveBeenCalledWith({ type: 'reading-tap', count: 1 });
  tap(250, chapter().body, 2);
  tap(480, chapter().querySelector('button') ?? chapter().body);
  view.setLayout({ pages: 'single', scrolling: 'continuous' });
  tap(480);
  view.setLayout({ pages: 'single', scrolling: 'page-by-page' });
  tap(480);
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  tap(10);
  await expect.poll(() => view.readingAnchor?.section).toBe(0);
  expect(events.mock.calls.filter(([event]) => event.type === 'reading-position')).toHaveLength(2);
});

it('retains a selection for the popover and follows the exact passage until deletion', async () => {
  const { view, chapter, save } = await setup();
  const doc = chapter();
  const text = doc.querySelector('p')?.firstChild;
  if (text == null) throw new Error();
  const select = vi.fn<(value: TextSelection | null) => void>();
  const { selectionObserver: observer } = view;
  observer.onSelection(select);
  const range = doc.createRange();
  range.setStart(text, 6);
  range.setEnd(text, 8);
  doc.getSelection()?.addRange(range);
  doc.dispatchEvent(new Event('selectionchange'));
  const selection = select.mock.lastCall?.[0];
  if (selection == null) throw new Error('Missing selection');
  expect(selection.text).toBe('🌙');
  expect(observer.retain?.(selection.token)).toBe(true);
  doc.getSelection()?.removeAllRanges();
  doc.dispatchEvent(new Event('selectionchange'));
  expect(observer.resolveAnchor?.(selection.token)?.width).toBe(40);
  await view.annotationInteraction?.commitSelection(selection.token, {
    kind: 'highlight',
    color: '#ffff00',
  });
  expect(observer.release?.(selection.token)).toBe(false);
  const mark = save.marks[0];
  if (mark === undefined) throw new Error('Highlight not created');
  expect(mark).toMatchObject({ source: 'a.xhtml', exact: '🌙', start: 6, end: 7 });
  const destination = { coordinateSpace: 'text', section: 0, address: `mark:${mark.id}` } as const;
  await view.turn(1);
  await expect(view.goTo({ ...destination, section: 1 })).rejects.toThrow();
  expect(view.annotationEditor?.selectAnnotation(mark.id)).toBe(true);
  await view.goTo(destination);
  expect(chapter().head.textContent).toContain(
    `::highlight(abyss-${mark.id}){text-decoration:underline}`,
  );
  expect(view.readingAnchor).toMatchObject({ section: 0 });
  expect(view.readingAnchor?.address).toContain(':6)');
  save.edit([]);
  await expect(view.goTo(destination)).rejects.toThrow();
});

it('previews search without moving, highlights the chosen hit, and rejects expired results', async () => {
  const { view, chapter, events } = await setup();
  view.search('night');
  const hit = await vi.waitFor(() => {
    const event = events.mock.lastCall?.[0];
    if (event?.type !== 'search-results' || event.results.hits[0] === undefined)
      throw new Error('Missing results');
    return event.results.hits[0];
  });
  expect(view.readingAnchor).toBeNull();
  await view.selectSearchHit(hit, 'night');
  expect(chapter().defaultView?.CSS.highlights.get('book-search')?.size).toBe(1);
  const position = view.readingAnchor;
  if (position === null) throw new Error('Missing search position');
  expect(position.section).toBe(1);
  view.search('');
  expect(chapter().defaultView?.CSS.highlights.get('book-search')?.size).toBe(0);
  await expect(view.selectSearchHit(hit, 'night')).rejects.toThrow();
  await view.turn(-1);
  await view.goTo(position);
  expect(view.readingAnchor).toEqual(position);
});

it('reports a failed search separately from an empty result', async () => {
  const { view, events, book } = await setup();
  const first = book.sections[0];
  if (first === undefined) throw new Error();
  const cause = new Error('Missing chapter');
  vi.spyOn(first, 'createDocument').mockRejectedValue(cause);
  view.search('hello');
  await vi.waitFor(() => {
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'reader-error', cause }));
  });
  expect(events).toHaveBeenCalledWith({
    type: 'search-results',
    results: { query: 'hello', hits: [], complete: true, failed: true },
  });
});

it('distinguishes user scrolling from layout relocations and ignores events after close', async () => {
  const { host, view, pane, frame, events } = await setup();
  view.focus();
  expect(document.activeElement).toBe(frame);
  function relocate(reason: string, index = 0) {
    pane.dispatchEvent(new CustomEvent('relocate', { detail: { index, fraction: 0.25, reason } }));
  }
  relocate('resize');
  expect(view.readingAnchor).toBeNull();
  relocate('scroll');
  expect(view.readingAnchor?.section).toBe(0);
  relocate('navigation', 1);
  expect(view.readingAnchor?.section).toBe(1);
  const position = { coordinateSpace: 'text', section: 0, address: 'epubcfi(/6/2)' } as const;
  view.restoreReadingAnchor(position);
  view.restoreReadingAnchor({ pageIndex: 1 });
  expect(view.resumeLocation).toEqual(position);
  expect(view.readingAnchor?.section).toBe(1);
  const pending = view.turn(-1);
  await view.destroy();
  await pending;
  events.mockClear();
  relocate('scroll');
  expect(view.readingAnchor?.section).toBe(1);
  expect(events).not.toHaveBeenCalled();
  expect(host.children).toHaveLength(0);
});

it('ignores a late chapter error after the search has been cleared', async () => {
  const { view, events, book } = await setup();
  const first = book.sections[0];
  if (first === undefined) throw new Error();
  vi.spyOn(first, 'createDocument').mockRejectedValueOnce(new Error('Missing chapter'));
  view.search('hello');
  view.search('');
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  expect(events).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reader-error' }));
  expect(events).toHaveBeenLastCalledWith({
    type: 'search-results',
    results: { query: '', hits: [], complete: true },
  });
});

it('allows the next navigation to proceed after a chapter times out', async () => {
  const { view, book } = await setup();
  const chapter = book.sections[1];
  if (chapter === undefined) throw new Error();
  vi.spyOn(chapter, 'createDocument').mockReturnValueOnce(new Promise<Document>(() => {}));
  vi.useFakeTimers();
  try {
    const timeout = expect(view.turn(1)).rejects.toThrow(/load/u);
    const next = view.turn(-1);
    await vi.advanceTimersByTimeAsync(15000);
    await timeout;
    await next;
    expect(view.readingAnchor?.section).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('defaults to book type before publisher styles and leaves fixed layouts alone', async () => {
  const { chapter, view } = await setup(
    'reflowable',
    '<em style="font-family:sans-serif">Letter</em>',
  );
  const doc = chapter();
  const family = (chapter: Document) =>
    chapter.defaultView?.getComputedStyle(chapter.documentElement).fontFamily;
  expect(family(doc)).toBe('serif');
  const em = doc.querySelector('em');
  if (em === null) throw new Error('Missing author type');
  expect(doc.defaultView?.getComputedStyle(em).fontFamily).toBe('sans-serif');
  const publisher = doc.createElement('style');
  publisher.textContent = ':where(html){font-family:monospace}';
  doc.head.append(publisher);
  view.stepScale(1);
  expect(family(doc)).toBe('monospace');
  const fixed = await setup('pre-paginated');
  expect(family(fixed.chapter())).not.toBe('serif');
});

it('changes publisher text colors only on custom paper and preserves illustrations', async () => {
  const { chapter, view } = await setup(
    'reflowable',
    '<style>p,span{color:#111;background:white} span{display:inline} text{color:red}</style><span>Ink</span><svg xmlns="http://www.w3.org/2000/svg"><text>Art</text></svg>',
  );
  const doc = chapter();
  const style = (selector: string) =>
    doc.defaultView?.getComputedStyle(doc.querySelector(selector) ?? doc.body);
  const profile = { brightness: 1, contrast: 1, imageDim: 0 };
  view.setReadingColors({ ...profile, background: '#151515', foreground: '#fefefe' });
  expect(style('span[hidden]')?.display).toBe('none');
  expect(style('span:not([hidden])')?.color).toBe('rgb(254, 254, 254)');
  expect(style('p')?.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(style('text')?.color).toBe('rgb(255, 0, 0)');
  view.setReadingColors({ ...profile, pageColors: null });
  expect(style('span:not([hidden])')?.color).toBe('rgb(17, 17, 17)');
  expect(style('p')?.backgroundColor).toBe('rgb(255, 255, 255)');
});

it('avoids repeated style writes and pagination on unchanged or automatic layout updates', async () => {
  const { view, pane, frame } = await setup();
  const write = vi.spyOn(pane, 'setStyles');
  const render = vi.fn();
  pane.render = render;
  const set = pane.setAttribute.bind(pane);
  const update = vi.spyOn(pane, 'setAttribute').mockImplementation((name, value) => {
    set(name, value);
    // Foliate's attributeChangedCallback renders on every write, even of the same value.
    if (name === 'flow' || name === 'max-inline-size') render();
  });
  view.setScale(1);
  expect(update).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  Object.defineProperty(frame, 'clientWidth', { value: 1200 });
  view.stepScale(1);
  expect(render).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  view.setLayout({ pages: 'single', scrolling: 'page-by-page' });
  expect(render).toHaveBeenCalledTimes(2);
  view.setLayout({ pages: 'single', scrolling: 'continuous' });
  view.setLayout({ pages: 'single', scrolling: 'continuous' });
  expect(render).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenCalledOnce();
});

it('makes absolute chapter font sizes respond to reader scaling and preserves relative styles', async () => {
  const { chapter } = await setup(
    'reflowable',
    '<span style="font-size:12pt!important">Text</span><em style="font-size:1.2em;line-height:1.4">Large</em><style id="publisher">p{font-size:12px;line-height:16px!important}</style>',
  );
  const doc = chapter();
  const inline = doc.querySelector('span')?.style;
  expect(inline?.fontSize).toBe('1rem');
  expect(inline?.getPropertyPriority('font-size')).toBe('important');
  expect(doc.querySelector('em')?.style.fontSize).toBe('1.2em');
  expect(doc.querySelector('em')?.style.lineHeight).toBe('1.4');
  const rule = doc.querySelector<HTMLStyleElement>('#publisher')?.sheet
    ?.cssRules[0] as CSSStyleRule;
  expect(rule.style.fontSize).toBe('0.75rem');
  expect(rule.style.lineHeight).toBe('1rem');
  expect(rule.style.getPropertyPriority('line-height')).toBe('important');
});

it('returns from a numbered note to the exact reference without changing book text', async () => {
  const { view, chapter } = await setup(
    'reflowable',
    '<a href="b.xhtml#n">113</a> repeat <a href="b.xhtml#n"><span>113</span></a>',
    '<ol><li value="113"><span><a id="n"></a>Note text</span></li></ol>',
  );
  chapter().querySelectorAll('a')[1]?.querySelector('span')?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  const back = chapter().querySelector<HTMLElement>('[aria-label="Back to reference 113"]');
  expect(back).not.toBeNull();
  expect(chapter().body.textContent).toBe('Note text');
  back?.focus();
  expect(
    chapter().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true })),
  ).toBe(true);
  back?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(0);
  expect(chapter().activeElement).toBe(chapter().querySelectorAll('a')[1]);
});
it('adds a return action to semantic notes, leaves ordinary chapter links alone', async () => {
  const { chapter, view } = await setup(
    'reflowable',
    '<a href="b.xhtml#n">*</a>',
    '<aside role="doc-footnote" id="n">A footnote</aside>',
  );
  chapter().querySelector('a')?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  expect(chapter().querySelector('[aria-label="Back to reference *"]')).not.toBeNull();
});

it('counts the last visible page as the end, but waits for the bottom in scrolling mode', async () => {
  const { view, pane, events } = await setup();
  Object.assign(pane, { atEnd: true });
  await view.goToFraction(1);
  expect(events).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'reading-progress', fraction: 1 }),
  );
  events.mockClear();
  Object.assign(pane, { scrolled: true, end: 701, viewSize: 900 });
  await view.goToFraction(1);
  expect(events).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: 'reading-progress', fraction: 1 }),
  );
  Object.assign(pane, { end: 899.7 });
  await view.goToFraction(1);
  expect(events).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'reading-progress', fraction: 1 }),
  );
});

it('dismisses the annotation controls after turning away from a highlight', async () => {
  const { view, pane } = await setup();
  const focus = vi.fn();
  view.annotationInteraction?.onAnnotationFocus(focus);
  pane.dispatchEvent(
    new CustomEvent('relocate', { detail: { index: 0, fraction: 0.4, reason: 'snap' } }),
  );
  expect(focus).toHaveBeenCalledWith(null);
});

it('recognizes namespaced EPUB note semantics on XML documents', async () => {
  const { view, chapter } = await setup(
    'reflowable',
    '<a href="b.xhtml#n">*</a>',
    '<aside xmlns:epub="http://www.idpf.org/2007/ops" epub:type="footnote" id="n">Note</aside>',
  );
  chapter().querySelector('a')?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  expect(chapter().querySelector('.abyss-note-back')).not.toBeNull();
});
it('returns from an inline note number without inserting characters into the passage', async () => {
  const { view, chapter } = await setup(
    'reflowable',
    '<a href="b.xhtml#n">113</a>',
    '<p id="n"><sup>113</sup> Note</p>',
  );
  chapter().querySelector('a')?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  expect(chapter().body.textContent).toBe('113 Note');
  chapter().querySelector('sup')?.click();
  await vi.waitFor(() => {
    expect(view.readingAnchor?.section).toBe(0);
  });
});
it('respects a publisher backlink without marking its destination as a note', async () => {
  const { view, chapter } = await setup(
    'reflowable',
    '<a href="b.xhtml#night" role="doc-backlink">113</a>',
  );
  chapter().querySelector('a')?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
  expect(chapter().querySelector('.abyss-note-back')).toBeNull();
});

it('flashes just the current note and detaches the previous return action within a chapter', () => {
  const doc = new DOMParser().parseFromString(
    '<a data-book-href="#n">1</a><p><sup>1</sup> First</p><p>1 Second</p>',
    'text/html',
  );
  const source = doc.querySelector('a');
  const [first, second] = doc.querySelectorAll('p');
  if (source === null || first === undefined || second === undefined)
    throw new Error('Missing reference');
  const animate = vi.fn();
  Object.assign(first, { animate });
  const go = vi.fn();
  for (const target of [first, second]) {
    const ref = followReference({ index: 0, anchor: () => target }, source, 0, go);
    if (typeof ref.anchor !== 'function') throw new Error('Missing target');
    expect(ref.anchor(doc)).toBe(target);
  }
  expect(animate).toHaveBeenCalledWith(expect.any(Array), { duration: 2300 });
  first.querySelector('sup')?.click();
  expect(go).not.toHaveBeenCalled();
  expect(first.hasAttribute('data-abyss-note')).toBe(false);
  expect(second.querySelector('button')?.hasAttribute('data-inside')).toBe(true);
  expect(doc.querySelectorAll('button')).toHaveLength(1);
});

it('keeps the page turn anchor when a sidebar resize lands before the turn settles', async () => {
  const { view, pane, chapter } = await setup();
  const range = chapter().createRange();
  range.setStart(chapter().body.firstChild?.firstChild ?? chapter().body, 3);
  pane.next = async () => {
    pane.dispatchEvent(
      new CustomEvent('relocate', { detail: { index: 0, range, reason: 'page', fraction: 0.1 } }),
    );
    pane.dispatchEvent(
      new CustomEvent('relocate', { detail: { index: 0, reason: 'anchor', fraction: 0 } }),
    );
  };
  await view.turn(1);
  expect(view.readingAnchor?.address).toContain(':3)');
  expect(view.resumeLocation?.address).not.toBe(view.readingAnchor?.address);
});

it('closes editing for a continuous turn or jump even without a gesture reason', async () => {
  const { view, pane } = await setup();
  view.setLayout({ pages: 'single', scrolling: 'continuous' });
  const focus = vi.fn();
  view.annotationInteraction?.onAnnotationFocus(focus);
  pane.next = async () => {
    pane.dispatchEvent(
      new CustomEvent('relocate', { detail: { index: 0, fraction: 0.3, reason: null } }),
    );
  };
  await view.turn(1);
  expect(focus).toHaveBeenCalledWith(null);
  focus.mockClear();
  await view.goToFraction(1);
  expect(focus).toHaveBeenCalledWith(null);
});

it('handles arrows in the outer book frame and passes the close shortcut from either frame to the host', async () => {
  const { view, chapter, frame } = await setup();
  const events = vi.fn((e: KeyboardEvent) => {
    e.preventDefault();
  });
  frame.addEventListener('keydown', events);
  const outer = frame.contentDocument;
  if (outer == null) throw new Error('Missing reader');
  outer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
  await vi.waitFor(() => {
    expect(view.readingAnchor?.section).toBe(1);
  });
  for (const doc of [outer, chapter()]) {
    const close = new KeyboardEvent('keydown', {
      key: 'w',
      code: 'KeyW',
      metaKey: true,
      cancelable: true,
    });
    doc.dispatchEvent(close);
    expect(close.defaultPrevented).toBe(true);
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', metaKey: true, shiftKey: true }));
    expect(events).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: 'p', metaKey: true, shiftKey: true }),
    );
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: '=' }));
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', ctrlKey: true, isComposing: true }));
  }
  expect(events).toHaveBeenCalledTimes(8);
  expect(events.mock.calls[0]?.[0]).toMatchObject({
    key: 'w',
    code: 'KeyW',
    metaKey: true,
    bubbles: true,
  });
});

it('enlarges a local illustration outside the chapter without a page turn or progress edit', async () => {
  const { view, chapter, frame, events, pane } = await setup(
    'reflowable',
    '<img alt="Map" src="map.png"/><svg xmlns="http://www.w3.org/2000/svg"><title>Star</title><style>path{fill:red}</style><svg><path d="M1 0"/></svg></svg><svg xmlns="http://www.w3.org/2000/svg"><image href="map.png"/></svg>',
  );
  const doc = chapter(),
    outer = frame.contentDocument;
  const image = doc.querySelector('img');
  if (outer === null || image === null) throw new Error('Missing image');
  const dialogProto = Object.getPrototypeOf(outer.createElement('dialog')) as HTMLDialogElement;
  Object.assign(dialogProto, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
  });
  expect(image.tabIndex).toBe(0);
  image.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, cancelable: true }));
  pane.dispatchEvent(
    new CustomEvent('relocate', { detail: { index: 0, reason: 'scroll', fraction: 0.1 } }),
  );
  const modal = outer.querySelector('dialog');
  expect(modal?.open).toBe(true);
  expect(modal?.querySelector('img')?.alt).toBe('Map');
  const map = modal?.querySelector('img');
  if (map == null) throw new Error('Missing preview');
  Object.defineProperties(map, { naturalWidth: { value: 300 }, naturalHeight: { value: 200 } });
  map.dispatchEvent(new Event('load'));
  expect(map.style.getPropertyValue('--ratio')).toBe('1.5');
  expect(modal?.querySelector('button')).toBeNull();
  expect(doc.querySelectorAll('img')).toHaveLength(1);
  modal?.querySelector('img')?.click();
  expect(outer.querySelector('dialog')).toBeNull();
  image.focus();
  image.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  expect(outer.querySelector('dialog')?.open).toBe(true);
  outer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  outer.querySelector('dialog')?.click();
  doc.querySelector('path')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const preview = outer.querySelector('dialog img');
  expect(preview?.getAttribute('alt')).toBe('Star');
  expect(preview?.getAttribute('src')).toContain('data:image/svg+xml');
  expect(decodeURIComponent(preview?.getAttribute('src') ?? '')).toContain(
    '<style>path{fill:red}</style>',
  );
  expect(doc.querySelector('svg style')).toBeNull();
  preview?.dispatchEvent(new Event('error'));
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'reader-error' }));
  expect(outer.querySelector('dialog')).toBeNull();
  const cover = doc.querySelector('image');
  cover?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(outer.querySelector('dialog img')?.getAttribute('src')).toBe('blob:book-cover');
  outer.querySelector('dialog')?.click();
  expect(view.readingAnchor?.section).toBe(0);
});

it('preserves image links and never enlarges network resources', async () => {
  const { chapter, frame, view } = await setup(
    'reflowable',
    '<img src="https://invalid.example/hidden"/><a href="b.xhtml#night"><img alt="Next" src="map.png"/></a>',
  );
  const [blocked, linked] = chapter().querySelectorAll('img');
  blocked?.click();
  expect(frame.contentDocument?.querySelector('dialog')).toBeNull();
  linked?.click();
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
});

it('samples a scroll on close before the renderer debounce without claiming passive reflow', async () => {
  const { view, chapter, pane, events } = await setup();
  const range = chapter().createRange();
  const text = chapter().querySelector('p')?.firstChild;
  if (text == null) throw new Error('Empty paragraph');
  range.setStart(text, 4);
  range.collapse(true);
  const current = { index: 0, range };
  Object.assign(pane, { pendingScroll: () => current });
  pane.dispatchEvent(new Event('scroll'));
  // Obsidian hides the leaf before notifying the view of its close.
  Object.assign(pane, { pendingScroll: () => null });
  const anchor = view.readingAnchor;
  expect(anchor?.address).toContain(':4)');
  expect(view.resumeLocation).toBe(anchor);
  expect(events).toHaveBeenLastCalledWith({ type: 'reading-position', location: anchor });
  pane.dispatchEvent(
    new CustomEvent('relocate', { detail: { index: 0, range, reason: 'scroll', fraction: 0.1 } }),
  );
  expect(view.readingAnchor).toBe(anchor);
  range.setStart(text, 6);
  Object.assign(pane, { pendingScroll: () => current });
  expect(view.readingAnchor?.address).toContain(':6)');
});

it('leaves page-sized images available for toolbar, exit and edge gestures in mobile reading mode', async () => {
  const { frame, chapter, events, view } = await setup('pre-paginated', '<img src="map.png"/>');
  Object.defineProperties(frame, { clientWidth: { value: 400 }, clientHeight: { value: 620 } });
  const img = chapter().querySelector('img');
  if (img === null) throw new Error('Missing cover');
  vi.spyOn(img, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 620));
  const sheet = chapter().defaultView?.frameElement;
  if (sheet == null) throw new Error('Missing sheet');
  Object.defineProperties(sheet, { clientWidth: { value: 1200 }, clientHeight: { value: 1860 } });
  vi.spyOn(sheet, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 620));
  const tap = (clientX: number, detail: number) =>
    img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail, clientX }));
  tap(636, 1);
  tap(636, 2);
  expect(events).toHaveBeenCalledWith({ type: 'reading-tap', count: 1 });
  expect(events).toHaveBeenCalledWith({ type: 'reading-tap', count: 2 });
  expect(frame.contentDocument?.querySelector('dialog')).toBeNull();
  tap(1155, 1);
  await expect.poll(() => view.readingAnchor?.section).toBe(1);
});

it('does not present a broken or partial SVG as an enlargeable illustration', async () => {
  const { chapter } = await setup(
    'reflowable',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="map.png"/><image href="map.png"/></svg><svg xmlns="http://www.w3.org/2000/svg"><image href="https://invalid.example/hidden"/></svg>',
  );
  expect(chapter().querySelector('[aria-haspopup="dialog"]')).toBeNull();
});

it('announces the initial outline item and briefly underlines only the arrival heading', async () => {
  const { view, chapter, events } = await setup(
    'reflowable',
    'hello',
    '<div id="night"><h2>Night</h2><p>The moon rose.</p></div>',
  );
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'reading-position' }));
  expect(view.resumeLocation?.outlineId).toBe('toc-0');
  const target = {
    coordinateSpace: 'text',
    section: 1,
    address: 'b.xhtml#night',
    outlineId: 'toc-1',
  } as const;
  await view.goTo(target);
  const doc = chapter();
  vi.useFakeTimers();
  try {
    view.indicateLocation(target);
    const registry = doc.defaultView?.CSS.highlights;
    expect(Array.from(registry?.get('book-arrival') ?? [], (r) => (r as Range).toString())).toEqual(
      ['Night'],
    );
    expect(doc.body.textContent).toBe('NightThe moon rose.');
    await vi.advanceTimersByTimeAsync(2300);
    expect(registry?.has('book-arrival')).toBe(false);
    view.indicateLocation(target);
    await view.turn(-1);
    expect(registry?.has('book-arrival')).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('treats the outer margins as part of the same page and repeated edge clicks as turns', async () => {
  const { frame, pane, view, events } = await setup();
  Object.defineProperty(frame, 'clientWidth', { value: 800 });
  const next = vi.spyOn(pane, 'next');
  const tap = (x: number, detail: number) =>
    pane.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, detail }),
    );
  tap(799, 1);
  tap(799, 2);
  await expect.poll(() => next.mock.calls.length).toBe(2);
  expect(events).not.toHaveBeenCalledWith({ type: 'reading-tap', count: 2 });
  tap(1, 1);
  await expect.poll(() => view.readingAnchor?.section).toBe(0);
});

it('consumes an annotation tap and the next dismissal even on an edge, including noncancelable clicks', async () => {
  const { view, chapter, frame, pane } = await setup();
  Object.defineProperty(frame, 'clientWidth', { value: 500 });
  const doc = chapter(),
    text = doc.querySelector('p')?.firstChild;
  if (text == null) throw new Error('Missing text');
  const range = doc.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 4);
  const select = vi.fn<(v: TextSelection | null) => void>();
  view.selectionObserver.onSelection(select);
  doc.getSelection()?.addRange(range);
  doc.dispatchEvent(new Event('selectionchange'));
  const token = select.mock.lastCall?.[0]?.token;
  if (token == null) throw new Error('Missing selection');
  const focus = vi.fn();
  view.annotationInteraction?.onAnnotationFocus(focus);
  await view.annotationInteraction?.commitSelection(token, { kind: 'highlight', color: '#abcdef' });
  const prev = vi.spyOn(pane, 'prev');
  const hit = () =>
    doc.body.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 12, clientY: 10, detail: 1 }),
    );
  hit();
  expect(focus).toHaveBeenCalledWith(expect.objectContaining({ editable: true }));
  pane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 3, detail: 1 }));
  expect(focus).toHaveBeenLastCalledWith(null);
  await Promise.resolve();
  expect(prev).not.toHaveBeenCalled();
});

it('matches a fixed-layout sheet by its load event when getContents omits the index', async () => {
  const { view, pane, chapter } = await setup('pre-paginated', 'First title');
  const doc = chapter();
  Object.assign(pane, { getContents: () => [{ doc }] });
  view.indicateLocation({
    coordinateSpace: 'text',
    section: 0,
    address: 'a.xhtml',
    outlineId: 'toc-0',
  });
  expect(doc.defaultView?.CSS.highlights.has('book-arrival')).toBe(true);
  expect(doc.head.textContent).toContain('::highlight(book-arrival)');
});

it('shows a single visible comment indicator outside the publication and repaints on edit and scroll', async () => {
  const { view, chapter, host, frame, pane } = await setup();
  const doc = chapter(),
    text = doc.querySelector('p')?.firstChild;
  if (text == null) throw new Error('Missing text');
  const indicator = () => host.querySelector('.abyss-book-comment-indicator');
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) =>
    window.setTimeout(() => {
      fn(performance.now());
    }, 0),
  );
  const bounds = new DOMRect(0, 0, 500, 700);
  vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(bounds);
  const selection = vi.fn<(v: TextSelection | null) => void>();
  view.selectionObserver.onSelection(selection);
  const range = doc.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 4);
  doc.getSelection()?.addRange(range);
  doc.dispatchEvent(new Event('selectionchange'));
  const token = selection.mock.lastCall?.[0]?.token;
  if (token == null) throw new Error('No selection');
  const mark = await view.annotationInteraction?.commitSelection(token, {
    kind: 'comment',
    color: '#abcdef',
    seed: 'note',
  });
  if (typeof mark !== 'object') throw new Error('No mark');
  await expect.poll(() => indicator()?.getAttribute('aria-label')).toBe('Has comment');
  expect(doc.body.textContent).toBe('hello 🌙 world');
  bounds.width = 0;
  pane.dispatchEvent(new Event('scroll'));
  await expect.poll(indicator).toBeNull();
  bounds.width = 500;
  pane.dispatchEvent(new Event('scroll'));
  await expect.poll(indicator).not.toBeNull();
  view.annotationInteraction?.updateAnnotations({ annotations: [mark], comment: '  ' });
  await expect.poll(indicator).toBeNull();
  await view.annotationEditor?.undo();
  await expect.poll(indicator).not.toBeNull();
  await view.turn(1);
  await expect.poll(indicator).toBeNull();
});

it('waits for a second touch before showing the toolbar and cancels delayed work on a page turn', async () => {
  const { frame, chapter, events, pane } = await setup();
  Object.defineProperty(frame, 'clientWidth', { value: 500 });
  const tap = (screenX = 250) =>
    chapter().body.dispatchEvent(
      new PointerEvent('click', {
        bubbles: true,
        detail: 1,
        pointerType: 'touch',
        screenX,
        clientX: screenX,
        screenY: 150,
      }),
    );
  vi.useFakeTimers();
  try {
    events.mockClear();
    tap();
    tap(254);
    await vi.advanceTimersByTimeAsync(400);
    expect(events.mock.calls.filter(([e]) => e.type === 'reading-tap')).toEqual([
      [{ type: 'reading-tap', count: 2 }],
    ]);
    tap();
    await vi.advanceTimersByTimeAsync(400);
    expect(events).toHaveBeenLastCalledWith({ type: 'reading-tap', count: 1 });
    events.mockClear();
    tap();
    const range = chapter().createRange();
    range.selectNodeContents(chapter().body);
    Object.assign(pane, { pendingScroll: () => ({ index: 0, range }) });
    pane.dispatchEvent(new Event('scroll'));
    pane.dispatchEvent(
      new CustomEvent('relocate', { detail: { index: 0, range, reason: 'scroll', fraction: 0.1 } }),
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(events).not.toHaveBeenCalledWith({ type: 'reading-tap', count: 1 });
    tap();
    tap(490);
    await vi.advanceTimersByTimeAsync(400);
    expect(events).not.toHaveBeenCalledWith({ type: 'reading-tap', count: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it('accepts short pen taps on mobile without turning pages or combining a pen and a finger', async () => {
  document.body.addClass('is-mobile');
  onTestFinished(() => {
    document.body.removeClass('is-mobile');
  });
  const { frame, chapter, events, view } = await setup();
  Object.defineProperty(frame, 'clientWidth', { value: 500 });
  const doc = chapter();
  Object.assign(doc, { caretPositionFromPoint: () => null, caretRangeFromPoint: () => null });
  const tap = (pointerType = 'pen', clientX = 490) => {
    for (const type of ['pointerdown', 'pointerup', 'click'])
      doc.body.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          detail: 1,
          isPrimary: true,
          pointerType,
          clientX,
          screenX: clientX,
        }),
      );
  };
  vi.useFakeTimers();
  try {
    tap();
    tap();
    await vi.advanceTimersByTimeAsync(400);
    expect(view.readingAnchor).toBeNull();
    expect(events).toHaveBeenLastCalledWith({ type: 'reading-tap', count: 2 });
    events.mockClear();
    tap('touch', 250);
    tap('pen', 250);
    await vi.advanceTimersByTimeAsync(400);
    expect(events).not.toHaveBeenCalledWith({ type: 'reading-tap', count: 2 });
    expect(events).toHaveBeenLastCalledWith({ type: 'reading-tap', count: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a final resize while Obsidian saves a detached book before destroy', async () => {
  let resize: (() => void) | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { host, pane, frame } = await setup();
  const write = vi.spyOn(pane, 'setStyles');
  Object.defineProperty(frame, 'clientWidth', { value: 1200, configurable: true });
  resize?.();
  expect(write).toHaveBeenCalledOnce();
  host.remove();
  Object.defineProperty(frame, 'clientWidth', { value: 390 });
  resize?.();
  expect(write).toHaveBeenCalledOnce();
});
it('keeps the inline source reference on close while reading or scrolling an FB2 note', async () => {
  const xml =
    '<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description></description><body><section><p>First</p></section><section><p>See <a l:href="#note" type="note">[1]</a> here</p></section></body><body name="notes"><section id="note"><p>Details</p></section></body></FictionBook>';
  const archive = fb2Format.parse(new TextEncoder().encode(xml));
  const book = await fb2Format.open(archive);
  const save = new BookSave(
    fb2Format,
    { archive, token: { mtime: 0, sha256: 'a', byteSize: 1 } },
    vi.fn(),
    vi.fn(),
  );
  const marks = new BookAnnotations(book, save, true, vi.fn());
  const view = new FoliateViewport(book, new Navigation(book), marks, {
    save,
    writable: true,
    start: null,
  });
  const host = document.body.createDiv();
  onTestFinished(async () => {
    await view.destroy();
    save.destroy();
    book.destroy();
    host.remove();
  });
  await view.mount(host);
  await view.turn(1);
  const pane = host
    .querySelector('iframe')
    ?.contentDocument?.querySelector<BookRenderer>('section');
  if (pane == null) throw new Error('Missing paginator');
  const events: ViewportEvent[] = [];
  view.onEvent((event) => events.push(event));
  await Promise.resolve();
  const lastProgress = () => events.filter((event) => event.type === 'reading-progress').pop();
  const before = lastProgress();
  expect(before).toMatchObject({ chapter: 'Section 2' });
  pane.getContents()[0]?.doc.querySelector('a')?.click();
  await expect.poll(() => view.resumeLocation?.section).toBe(2);
  expect(lastProgress()).toEqual(before);
  expect(events.filter((event) => event.type === 'reading-position').pop()).toMatchObject({
    location: { section: 1 },
  });
  const note = pane.getContents()[0]?.doc;
  if (note === undefined) throw new Error('Missing note');
  const range = note.createRange();
  range.selectNodeContents(note.body);
  pane.pendingScroll = () => ({ index: 2, range });
  expect(view.readingAnchor).toMatchObject({
    section: 1,
    address: 'fb2:["/body[1]/*[2]",4,"See ","[1] here"]',
  });
});

it('ignores about:blank relocations and pending scroll before the requested chapter loads', async () => {
  const { view, events, pane } = await setup();
  const previous = view.resumeLocation;
  events.mockClear();
  const blank = document.implementation.createHTMLDocument();
  const range = blank.createRange();
  range.selectNodeContents(blank.body);
  pane.dispatchEvent(
    new CustomEvent('relocate', { detail: { index: 1, range, reason: 'anchor', fraction: 0 } }),
  );
  expect(view.resumeLocation).toBe(previous);
  expect(events).not.toHaveBeenCalled();
  pane.pendingScroll = () => ({ index: 1, range });
  expect(view.readingAnchor).toBeNull();
});
