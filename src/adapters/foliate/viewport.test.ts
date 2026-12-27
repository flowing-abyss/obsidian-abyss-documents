import type { BookTarget, EPUB } from 'foliate-js/epub.js';
import type { BookRenderer } from 'foliate-js/paginator.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TextSelection } from '../../document-core/annotation-interaction.js';
import type { ViewportEvent } from '../../document-core/document.js';
import { BookAnnotations } from './annotations.js';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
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

async function setup(layout = 'reflowable', text = 'hello 🌙 world') {
  const archive = new EpubArchive(sampleBook(text, layout));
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
  await view.goTo(destination);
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
