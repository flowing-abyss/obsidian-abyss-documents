import type { BookTarget, EPUB } from 'foliate-js/epub.js';
import type { BookRenderer } from 'foliate-js/paginator.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TextSelection } from '../../document-core/annotation-interaction.js';
import type { ViewportEvent } from '../../document-core/document.js';
import { BookAnnotations } from './annotations.js';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
import { followReference } from './footnotes.js';
import { Navigation } from './navigation.js';
import { openPublication } from './publication.js';
import { EpubSave } from './save.js';
import { FoliateViewport } from './viewport.js';

vi.mock('foliate-js/paginator.js', () => ({ createRenderer: renderer }));
vi.mock('foliate-js/fixed-layout.js', () => ({ createRenderer: renderer }));

function renderer(owner: Window) {
  let epub: EPUB,
    doc: Document,
    index = 0;
  const el = owner.document.createElement('section') as BookRenderer;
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
    doc.body.replaceWith(doc.importNode(source.body, true));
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
    style.textContent = css;
  };
  el.destroy = vi.fn();
  return el;
}

async function setup(layout = 'reflowable', text = 'hello 🌙 world', second?: string) {
  const archive = new EpubArchive(sampleBook(text, layout, second));
  const book = await openPublication(archive);
  const save = new EpubSave(archive, { mtime: 0, sha256: 'a', byteSize: 1 }, vi.fn(), vi.fn());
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
  function tap(x: number, target: Element = chapter().body, detail = 1) {
    target.dispatchEvent(
      new MouseEvent('click', { clientX: x, bubbles: true, cancelable: true, detail }),
    );
  }
  tap(250);
  expect(events).toHaveBeenCalledWith({ type: 'reading-tap', count: 1 });
  tap(480, chapter().body, 2);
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

it('makes absolute chapter font sizes respond to reader scaling and preserves relative styles', async () => {
  const { chapter } = await setup(
    'reflowable',
    '<span style="font-size:12pt!important">Text</span><em style="font-size:1.2em">Large</em><style>p{font-size:12px}</style>',
  );
  const doc = chapter();
  const inline = doc.querySelector('span')?.style;
  expect(inline?.fontSize).toBe('1rem');
  expect(inline?.getPropertyPriority('font-size')).toBe('important');
  expect(doc.querySelector('em')?.style.fontSize).toBe('1.2em');
  const rule = doc.body.querySelector('style')?.sheet?.cssRules[0] as CSSStyleRule;
  expect(rule.style.fontSize).toBe('0.75rem');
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
