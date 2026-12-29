import { expect, it, onTestFinished, vi } from 'vitest';
import type { TextSelection } from '../../document-core/annotation-interaction.js';
import type { TextLocation, ViewportEvent } from '../../document-core/document.js';
import { BookAnnotations } from '../foliate/annotations.js';
import type { FoliateBook } from '../foliate/book.js';
import { Navigation } from '../foliate/navigation.js';
import type { BookEdits } from '../foliate/save.js';
import { parseHtmlPosition } from './position.js';
import { HtmlViewport } from './viewport.js';

function point(address: string): TextLocation {
  return { coordinateSpace: 'text', section: 0, address };
}

function setup(start: TextLocation | null = null, writable = true) {
  const source = document.implementation.createHTMLDocument();
  source.documentElement.lang = 'en';
  const style = source.createElement('style');
  style.textContent = 'h1{color:red}';
  source.head.append(style);
  const title = source.createElement('h1');
  title.textContent = '🌙';
  const para = source.createElement('p');
  para.id = 'here';
  para.textContent = 'see text';
  const link = source.createElement('a');
  link.dataset['bookHref'] = '#here';
  link.textContent = 'go';
  source.body.append(title, para, link);
  const createDocument = vi.fn(async () => source);
  const book: FoliateBook = {
    dir: 'ltr',
    rendition: {},
    toc: [{ label: 'Here', href: '#here' }],
    sections: [
      {
        id: 'body',
        size: 10,
        createDocument,
        resolveHref: (href) => href,
        sourceText: source.body.textContent,
      },
    ],
    resolveHref: (href) =>
      href === '#here' ? { index: 0, anchor: (doc) => doc.getElementById('here') } : null,
    destroy: vi.fn(),
  };
  const save: BookEdits = { marks: [], edit: vi.fn() };
  const events = vi.fn<(event: ViewportEvent) => void>();
  const nav = new Navigation(book);
  const marks = new BookAnnotations(book, save, writable, events);
  const view = new HtmlViewport(book, nav, marks, { start, writable, save });
  const host = document.body.createDiv();
  onTestFinished(async () => {
    await view.destroy();
    host.remove();
  });
  const layout = { height: 1100, top: 412, width: 500, clientHeight: 100 };
  const attach = marks.attach.bind(marks);
  const attached = vi.spyOn(marks, 'attach').mockImplementation((doc, index, frame, allow) => {
    const win = doc.defaultView;
    if (win === null) throw new Error();
    Object.defineProperties(doc.documentElement, {
      clientWidth: { value: layout.width },
      clientHeight: { value: layout.clientHeight },
      scrollHeight: { get: () => layout.height },
    });
    const text = doc.querySelector('p')?.firstChild;
    Object.defineProperty(doc, 'caretPositionFromPoint', {
      value: () => ({ offsetNode: text, offset: 4 }),
      configurable: true,
    });
    const rect = () => new DOMRect(10, layout.top - doc.documentElement.scrollTop, 20, 20);
    Object.defineProperties(win.Range.prototype, {
      getBoundingClientRect: { value: rect },
      getClientRects: { value: () => [rect()] },
    });
    Object.defineProperty(win.Element.prototype, 'getBoundingClientRect', { value: rect });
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
    attach(doc, index, frame, allow);
  });
  const mount = async () => {
    await view.mount(host);
    view.onEvent(events);
    const frame = host.querySelector<HTMLIFrameElement>(
      '.abyss-book-surface > iframe.abyss-html-frame.abyss-book-frame[data-document-viewport]',
    );
    const doc = frame?.contentDocument;
    const win = doc?.defaultView;
    if (frame === null || doc == null || win == null) throw new Error('Missing frame');
    return { frame, doc, win, root: doc.documentElement };
  };
  return { view, events, marks, mount, layout, host, save, createDocument, attached, book, source };
}

it('validates versioned offsets and normalized fractions', () => {
  expect(parseHtmlPosition('html:1:32:abcd1234:5000')).toEqual({
    offset: 32,
    crc: 'abcd1234',
    fraction: 0.5,
  });
  for (const address of [
    'html:2:0:abcd1234:0',
    'html:1:0:xyz:0',
    'html:1:-1:abcd1234:0',
    'html:1:2:abcd1234:10001',
    'html:1:9007199254740992:abcd1234:0',
  ])
    expect(parseHtmlPosition(address)).toBeNull();
});

it('mounts a restricted copy, replays progress and frees the frame', async () => {
  const { mount, view, events, attached, host } = setup(null, false);
  const { frame, doc } = await mount();
  expect(frame.srcdoc).toMatch(/^<!doctype html>/iu);
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
  const policy = doc.head.querySelector('meta')?.content;
  for (const clause of [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    "form-action 'none'",
    "base-uri 'none'",
  ])
    expect(policy).toContain(clause);
  expect(doc.head.textContent).toContain('h1{color:red}');
  expect(view.annotationEditor).toBeNull();
  expect(view.readingAnchor).toBeNull();
  expect(events).toHaveBeenCalledWith({ type: 'reading-progress', fraction: 0, chapter: 'Here' });
  expect(events).toHaveBeenCalledWith({ type: 'reading-position', location: view.resumeLocation });
  expect(attached).toHaveBeenCalledWith(doc, 0, frame, expect.any(Function));
  view.focus();
  expect(document.activeElement).toBe(frame);
  await view.destroy();
  expect(host.childElementCount).toBe(0);
});

it('samples real motion in Unicode scalars and preserves the exact anchor during passive reflow', async () => {
  const { mount, view, layout, events } = setup();
  const { root, doc, win } = await mount();
  root.scrollTop = 400;
  doc.dispatchEvent(new Event('scroll'));
  const anchor = view.readingAnchor;
  if (anchor === null) throw new Error();
  expect(parseHtmlPosition(anchor.address)).toMatchObject({ offset: 5, fraction: 0.4 });
  expect(events).toHaveBeenCalledWith({ type: 'reading-progress', fraction: 0.4, chapter: 'Here' });
  layout.top = 612;
  layout.height = 1500;
  win.dispatchEvent(new Event('resize'));
  expect(root.scrollTop).toBe(600);
  doc.dispatchEvent(new Event('scroll'));
  view.stepScale(1);
  expect(events).toHaveBeenCalledWith({ type: 'scale-change', scale: 1.1 });
  expect(view.readingAnchor).toBe(anchor);
  view.clearReadingAnchor();
  expect(view.readingAnchor).toBeNull();
  const restored = setup(anchor);
  restored.layout.top = 712;
  const second = await restored.mount();
  expect(second.root.scrollTop).toBe(700);
  restored.layout.top = 812;
  second.doc.body.dispatchEvent(new Event('load'));
  await vi.waitFor(() => {
    expect(second.root.scrollTop).toBe(800);
  });
  expect(restored.view.readingAnchor).toBeNull();
  Object.assign(second.root, { scrollTop: 300 });
  second.doc.body.dispatchEvent(new Event('load'));
  expect(second.root.scrollTop).toBe(300);
  expect(parseHtmlPosition(restored.view.readingAnchor?.address ?? '')?.fraction).toBeCloseTo(0.3);
});

it('uses a proportional fallback for stale text without committing the fallback', async () => {
  const { mount, view, layout } = setup(point('html:1:5:12345678:5000'));
  const { root, win } = await mount();
  expect(root.scrollTop).toBe(500);
  layout.height = 2100;
  win.dispatchEvent(new Event('resize'));
  expect(root.scrollTop).toBe(1000);
  expect(view.readingAnchor).toBeNull();
  root.scrollTop = 800;
  expect(view.readingAnchor?.address).toMatch(/:4000$/u);
});

it('turns, reveals internal links and marks, and finds text without scrolling on preview', async () => {
  const { mount, view, events, save, marks } = setup();
  const { root, doc, win } = await mount();
  await view.turn(1);
  expect(root.scrollTop).toBeGreaterThan(0);
  await view.goToFraction(0.5);
  expect(root.scrollTop).toBe(500);
  doc.querySelector('a')?.click();
  expect(root.scrollTop).toBe(400);
  view.indicateLocation({ ...point('#here'), outlineId: 'toc-0' });
  expect(win.CSS.highlights.has('book-arrival')).toBe(true);
  await view.goToFraction(0);
  expect(win.CSS.highlights.has('book-arrival')).toBe(false);
  view.search('text');
  await vi.waitFor(() => {
    expect(win.CSS.highlights.get('book-search')?.size).toBe(1);
  });
  expect(root.scrollTop).toBe(0);
  const result = events.mock.calls.flatMap(([e]) =>
    e.type === 'search-results' ? e.results.hits : [],
  )[0];
  if (result === undefined) throw new Error();
  await view.selectSearchHit(result, 'text');
  expect(root.scrollTop).toBe(400);
  await view.goToFraction(0);
  const mark = {
    source: 'body',
    start: 5,
    end: 9,
    exact: 'text',
    prefix: '🌙see ',
    suffix: 'go',
    id: 'm',
    color: '#ffffff',
    comment: 'hello',
    created: new Date().toISOString(),
  };
  Object.assign(save, { marks: [mark] });
  marks.refresh();
  await view.goTo(point('mark:m'));
  expect(root.scrollTop).toBe(400);
  expect(view.annotationInteraction).toBe(marks);
  await expect(view.goTo(point('mark:missing'))).rejects.toThrow();
});

it('batches image loads within a frame and cancels outstanding work on close', async () => {
  const { mount, view, marks } = setup();
  const { doc } = await mount();
  const update = vi.spyOn(marks, 'positionComments');
  for (let i = 0; i < 60; i++) doc.body.dispatchEvent(new Event('load'));
  expect(update).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(update).toHaveBeenCalledOnce();
  });
  doc.body.dispatchEvent(new Event('load'));
  await view.destroy();
  expect(update).toHaveBeenCalledOnce();
});

it('keeps unsupported SVG text out of the save queue', async () => {
  const { mount, view, events, save, marks } = setup();
  const edit = vi.spyOn(save, 'edit');
  const { doc } = await mount();
  const paragraph = doc.querySelector('p') ?? doc.body;
  const graphic = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const text = doc.createElementNS(graphic.namespaceURI, 'text');
  text.textContent = 'diagram';
  graphic.append(text);
  paragraph.append(graphic);
  const selections: TextSelection[] = [];
  view.selectionObserver.onSelection((s) => {
    if (s !== null) selections.push(s);
  });
  const range = doc.createRange();
  range.selectNodeContents(paragraph);
  doc.getSelection()?.addRange(range);
  doc.dispatchEvent(new Event('selectionchange'));
  const selection = selections[0];
  if (selection === undefined) throw new Error();
  await expect(
    marks.commitSelection(selection.token, { kind: 'highlight', color: '#abcdef' }),
  ).resolves.toBe('dismissed');
  expect(edit).not.toHaveBeenCalled();
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'reader-error' }));
});

it('bridges selection to the existing editor', async () => {
  const { mount, view } = setup();
  const { doc } = await mount();
  const selections: TextSelection[] = [];
  view.selectionObserver.onSelection((s) => {
    if (s !== null) selections.push(s);
  });
  const range = doc.createRange();
  range.selectNodeContents(doc.querySelector('p') ?? doc.body);
  doc.getSelection()?.addRange(range);
  doc.dispatchEvent(new Event('selectionchange'));
  const selection = selections[0];
  if (selection === undefined) throw new Error();
  expect(selection.text).toBe('see text');
  expect(view.selectionObserver.retain?.(selection.token)).toBe(true);
  expect(view.selectionObserver.resolveAnchor?.(selection.token)).toBeTruthy();
  expect(view.selectionObserver.release?.(selection.token)).toBe(true);
});

it('forwards shortcuts to the owning window while leaving typing and native scrolling alone', async () => {
  const { mount, events } = setup();
  const { win, frame, doc, root } = await mount();
  const link = doc.querySelector('a');
  if (link === null) throw new Error();
  link.tabIndex = 0;
  link.focus();
  const press = (key: string, options: KeyboardEventInit = {}) =>
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key, cancelable: true, ...options }));
  expect(press('Enter')).toBe(false);
  expect(root.scrollTop).toBe(400);
  const emit = vi.fn((e: KeyboardEvent) => {
    e.preventDefault();
  });
  frame.addEventListener('keydown', emit);
  expect(press('ArrowDown')).toBe(true);
  expect(press('Escape')).toBe(false);
  expect(press('q', { altKey: true })).toBe(false);
  expect(press('k', { ctrlKey: true })).toBe(false);
  expect(press('f', { ctrlKey: true, isComposing: true })).toBe(true);
  expect(emit).toHaveBeenCalledTimes(3);
  expect(press('f', { ctrlKey: true })).toBe(false);
  expect(press('S', { metaKey: true })).toBe(false);
  expect(press('z', { ctrlKey: true })).toBe(false);
  expect(press('Z', { metaKey: true, shiftKey: true })).toBe(false);
  for (const action of ['search', 'save', 'undo-annotation', 'redo-annotation'])
    expect(events).toHaveBeenCalledWith({ type: 'reader-shortcut', action });
  doc.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail: 1 }));
  expect(events).toHaveBeenCalledWith({ type: 'reading-tap', count: 1 });
});

it('propagates mount failures, skips a disposed mount and clears a partially mounted frame', async () => {
  const { attached, mount, host } = setup();
  const error = new Error('attach failed');
  attached.mockImplementationOnce(() => {
    throw error;
  });
  await expect(mount()).rejects.toBe(error);
  expect(host.childElementCount).toBe(0);
  const other = setup();
  const pending = other.view.mount(other.host);
  await other.view.destroy();
  await pending;
  expect(other.host.childElementCount).toBe(0);
  const missing = setup();
  missing.book.sections.length = 0;
  await expect(missing.mount()).rejects.toThrow('Missing HTML document');
});

it('surfaces event errors with causes and rejects stale or invalid destinations', async () => {
  const { view, mount, events, createDocument, book } = setup();
  const { doc } = await mount();
  const link = doc.querySelector('a');
  if (link === null) throw new Error();
  link.dataset['bookHref'] = '#missing';
  link.click();
  const event = events.mock.calls.flatMap(([e]) => (e.type === 'reader-error' ? [e] : []))[0];
  expect(event?.cause).toBeInstanceOf(Error);
  const error = new Error('search failed');
  createDocument.mockRejectedValueOnce(error);
  view.search('word');
  await vi.waitFor(() => {
    expect(events).toHaveBeenCalledWith({
      type: 'search-results',
      results: { query: 'word', failed: true, complete: true, hits: [] },
    });
  });
  expect(events.mock.calls.some(([e]) => e.type === 'reader-error' && e.cause === error)).toBe(
    true,
  );
  await expect(view.goTo({ pageIndex: 0 })).rejects.toThrow();
  await expect(view.goTo({ ...point('#here'), section: 1 })).rejects.toThrow();
  await expect(view.goTo(point('#missing'))).rejects.toThrow();
  await view.goTo(point('#here'), { passive: true });
  expect(view.readingAnchor).toBeNull();
  vi.spyOn(book, 'resolveHref').mockReturnValueOnce({ index: 0, anchor: 0 });
  await view.goTo(point('#top'));
  expect(view.readingAnchor?.address).toMatch(/:0$/u);
});

it('supports legacy WebView carets and skips sticky chrome when sampling', async () => {
  const { view, mount } = setup();
  const { doc, root } = await mount();
  const para = doc.querySelector('p');
  if (para === null) throw new Error();
  Object.defineProperty(doc, 'caretPositionFromPoint', { value: () => null });
  await view.goToFraction(0.4);
  expect(view.readingAnchor?.address).toContain(':00000000:');
  Object.defineProperty(doc, 'caretPositionFromPoint', { value: undefined });
  const range = doc.createRange();
  range.setStart(para.firstChild ?? para, 0);
  Object.defineProperty(doc, 'caretRangeFromPoint', { value: () => range });
  para.style.position = 'sticky';
  root.scrollTop = 401;
  expect(view.readingAnchor?.address).toContain(':00000000:');
  para.style.position = 'static';
  root.scrollTop = 402;
  expect(view.readingAnchor?.address).toMatch(/^html:1:1:/u);
  await view.goTo(point('html:1:987:00000000:2000'));
  expect(root.scrollTop).toBe(200);
});

it('tracks late layout changes and flushes before hide and disposal', async () => {
  const observe = vi.fn(),
    disconnect = vi.fn(),
    watchBody = vi.fn(),
    releaseBody = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observe;
      disconnect = disconnect;
    },
  );
  const { view, mount, layout, attached } = setup();
  const attach = attached.getMockImplementation();
  if (attach === undefined) throw new Error();
  attached.mockImplementation((doc, index, frame) => {
    attach(doc, index, frame);
    Object.defineProperty(doc.defaultView, 'ResizeObserver', {
      value: class {
        observe = watchBody;
        disconnect = releaseBody;
      },
    });
  });
  const { frame, root, win, doc } = await mount();
  expect(observe).toHaveBeenCalledWith(frame);
  expect(observe).not.toHaveBeenCalledWith(doc.body);
  expect(watchBody).toHaveBeenCalledWith(doc.body);
  const removed = vi.fn();
  view.onEvent(removed)();
  await view.goToFraction(0.8);
  const anchor = view.readingAnchor;
  layout.height = 500;
  root.scrollTop = 400;
  win.dispatchEvent(new Event('resize'));
  expect(view.readingAnchor).toBe(anchor);
  expect(removed).not.toHaveBeenCalled();
  view.indicateLocation(point('missing'));
  view.indicateLocation({ pageIndex: 0 });
  view.restoreReadingAnchor(point('saved'));
  expect(view.resumeLocation).toEqual(point('saved'));
  root.scrollTop = 200;
  document.dispatchEvent(new Event('visibilitychange'));
  expect(view.resumeLocation?.address).toMatch(/:5000$/u);
  root.scrollTop = 100;
  await view.destroy();
  expect(disconnect).toHaveBeenCalled();
  expect(releaseBody).toHaveBeenCalled();
  expect(view.readingAnchor?.address).toMatch(/:2500$/u);
  root.scrollTop = 150;
  doc.dispatchEvent(new Event('scroll'));
  await view.turn(-1);
  await view.goTo(point('#here'));
  view.setScale('page-fit');
  expect(view.readingAnchor?.address).toMatch(/:2500$/u);
});

it('installs the content policy before importing any part of the snapshot', async () => {
  const { host, mount } = setup();
  let firstPolicy: string | undefined;
  const append = host.append.bind(host);
  vi.spyOn(host, 'append').mockImplementation((...children) => {
    append(...children);
    const frameDoc = host.querySelector('iframe')?.contentDocument;
    if (frameDoc == null) throw new Error();
    const importNode = frameDoc.importNode.bind(frameDoc);
    vi.spyOn(frameDoc, 'importNode').mockImplementation((node, deep) => {
      firstPolicy ??= frameDoc.head.querySelector('meta')?.content ?? '';
      return importNode(node, deep);
    });
  });
  const { doc } = await mount();
  expect(firstPolicy).toContain("default-src 'none'");
  expect(doc.documentElement.lang).toBe('en');
});

it('updates comment placement during horizontal motion without taking over progress', async () => {
  const { mount, view, marks, events } = setup();
  const { root, doc } = await mount();
  const position = vi.spyOn(marks, 'positionComments');
  root.scrollLeft = 111;
  doc.dispatchEvent(new Event('scroll'));
  expect(position).toHaveBeenCalled();
  expect(events).toHaveBeenCalledWith({ type: 'geometry-change', reason: 'layout' });
  expect(view.readingAnchor).toBeNull();
});

it('waits for the standards-mode shell and frees it when opening is cancelled', async () => {
  const { host, view, attached } = setup();
  const surface = document.createDocumentFragment();
  vi.spyOn(host, 'append').mockImplementation((...children) => {
    surface.append(...children);
  });
  const pending = view.mount(host);
  await vi.waitFor(() => {
    expect(surface.querySelector('iframe')).toBeTruthy();
  });
  expect(attached).not.toHaveBeenCalled();
  await view.destroy();
  await pending;
  expect(surface.childElementCount).toBe(0);
  expect(attached).not.toHaveBeenCalled();
});

it('releases a detached frame before its load when the controller cancels opening', async () => {
  const { host, view, attached } = setup();
  const surface = document.createDocumentFragment();
  const controller = new AbortController();
  vi.spyOn(host, 'append').mockImplementation((...children) => {
    surface.append(...children);
    controller.abort();
    expect(surface.childElementCount).toBe(0);
  });
  await view.mount(host, controller.signal);
  expect(attached).not.toHaveBeenCalled();
});

it('captures the last movement on pagehide before Obsidian detaches the iframe', async () => {
  const { view, mount, host } = setup();
  const { root, win } = await mount();
  root.scrollTop = 320;
  win.dispatchEvent(new Event('pagehide'));
  host.remove();
  expect(view.readingAnchor?.address).toMatch(/:3200$/u);
});

it('removes a shell that failed to load and rejects the mount', async () => {
  const { host, view, attached } = setup();
  const surface = document.createDocumentFragment();
  vi.spyOn(host, 'append').mockImplementation((...children) => {
    surface.append(...children);
    surface.querySelector('iframe')?.dispatchEvent(new Event('error'));
  });
  await expect(view.mount(host)).rejects.toThrow('Could not load');
  expect(surface.childElementCount).toBe(0);
  expect(attached).not.toHaveBeenCalled();
});

it('captures a pending scroll on resume before the browser delivers its event', async () => {
  const { view, mount } = setup();
  const { root, doc } = await mount();
  const positions: Array<TextLocation | null> = [];
  view.onEvent((event) => {
    if (event.type === 'reading-position') positions.push(view.resumeLocation);
  });
  await Promise.resolve();
  positions.length = 0;
  root.scrollTop = 400;
  const resume = view.resumeLocation;
  expect(resume?.address).toMatch(/:4000$/u);
  expect(resume).toBe(view.readingAnchor);
  doc.dispatchEvent(new Event('scroll'));
  expect(positions).toEqual([resume]);
});

it('navigates to zero-height fragment boxes above a passage', async () => {
  const { view, mount, book } = setup();
  const { root, doc } = await mount();
  const anchor = doc.createElement('div');
  anchor.id = 'footnote';
  doc.body.prepend(anchor);
  const rect = new DOMRect(10, 512, 490, 0);
  Object.defineProperties(anchor, {
    getBoundingClientRect: { value: () => rect },
    getClientRects: { value: () => [rect] },
  });
  vi.spyOn(book, 'resolveHref').mockReturnValueOnce({
    index: 0,
    anchor: (page) => page.getElementById('footnote'),
  });
  await view.goTo(point('#footnote'));
  expect(root.scrollTop).toBe(500);
});

it('keeps the document at the top after moving back to the start, resizing and reopening', async () => {
  const { view, mount, layout } = setup();
  layout.top = 64;
  const { root, win } = await mount();
  await view.goToFraction(0.6);
  root.scrollTop = 0;
  const top = view.readingAnchor;
  expect(top?.address).toMatch(/:0$/u);
  layout.top = 112;
  win.dispatchEvent(new Event('resize'));
  expect(root.scrollTop).toBe(0);
  expect(view.readingAnchor).toBe(top);
  const restored = setup(top);
  expect((await restored.mount()).root.scrollTop).toBe(0);
});

it.each(['mount', 'load'])(
  'uses a full-height article on %s without changing its layout or small scrollers',
  async (when) => {
    const { mount, attached, view, layout } = setup(point('html:1:5:12345678:5000'));
    layout.height = 100;
    const attach = attached.getMockImplementation();
    if (attach === undefined) throw new Error();
    let ready = when === 'mount';
    attached.mockImplementation((doc, index, frame) => {
      attach(doc, index, frame);
      const article = doc.createElement('main');
      const widget = doc.createElement('aside');
      article.append(widget);
      doc.body.append(article);
      Object.defineProperty(doc, 'elementFromPoint', { value: () => widget });
      for (const node of [article, widget]) {
        node.style.overflowY = 'auto';
        node.style.height = node === article ? '100vh' : '50px';
        Object.defineProperties(node, {
          getBoundingClientRect: {
            value: () => new DOMRect(0, 0, 500, node === article ? 100 : 50),
          },
          clientWidth: { value: 500 },
          clientHeight: { value: node === article ? 100 : 50 },
          scrollHeight: { get: () => (ready ? 1100 : 100) },
        });
      }
    });
    const { doc, root } = await mount();
    if (!ready) {
      expect(root.scrollTop).toBe(0);
      ready = true;
      doc.body.dispatchEvent(new Event('load'));
      await vi.waitFor(() => {
        expect(doc.querySelector('main')?.scrollTop).toBe(500);
      });
    }
    expect(doc.querySelector('main')?.style.height).toBe('100vh');
    expect(doc.querySelector('main')?.scrollTop).toBe(500);
    expect(doc.querySelector('aside')?.style.height).toBe('50px');
    expect(doc.querySelector('aside')?.style.overflowY).toBe('auto');
    expect(root.scrollTop).toBe(0);
    expect(view.readingAnchor).toBeNull();
  },
);

it('stays exactly at the end on resize and reopen, even with text visible at the top', async () => {
  const { mount, view, layout } = setup();
  layout.top = 1012;
  const { root, win } = await mount();
  await view.goToFraction(1);
  const end = view.readingAnchor;
  expect(end?.address).toMatch(/^html:1:5:.*:10000$/u);
  layout.height = 1500;
  win.dispatchEvent(new Event('resize'));
  expect(root.scrollTop).toBe(1400);
  expect(view.readingAnchor).toBe(end);
  const restored = setup(end);
  expect((await restored.mount()).root.scrollTop).toBe(1000);
  expect(restored.view.readingAnchor).toBeNull();
});

it.each(['hidden', 'clip'])(
  'unlocks a clipped full-height body with overflow %s',
  async (overflow) => {
    const { mount, layout, view } = setup();
    layout.height = 100;
    const { doc, root } = await mount();
    doc.body.style.setProperty('overflow-y', overflow, 'important');
    Object.defineProperties(doc.body, {
      clientWidth: { value: 500 },
      clientHeight: { value: 100 },
      scrollHeight: { value: 1100 },
    });
    Object.defineProperty(doc, 'elementFromPoint', { value: () => doc.body });
    await view.goToFraction(1);
    expect(doc.body.style.overflowY).toBe('auto');
    expect(doc.body.scrollTop).toBe(1000);
    expect(root.scrollTop).toBe(0);
  },
);

it('retains the native scroller in a clipping wrapper', async () => {
  const { mount, layout, view } = setup();
  layout.height = 116;
  const { doc, root, win } = await mount();
  const clip = doc.createElement('div');
  clip.style.height = '100vh';
  clip.style.overflow = 'hidden';
  const article = doc.createElement('main');
  article.style.height = '100vh';
  article.style.overflowY = 'auto';
  article.style.color = 'blue';
  const original = article.getAttribute('style');
  clip.append(article);
  doc.body.append(clip);
  Object.defineProperties(article, {
    getBoundingClientRect: { value: () => new DOMRect(0, 0, 500, 100) },
    clientWidth: { value: 500 },
    clientHeight: { value: 100 },
    scrollHeight: { value: 1100 },
  });
  Object.defineProperty(doc, 'elementFromPoint', { value: () => article });
  article.scrollTop = 370;
  win.dispatchEvent(new Event('resize'));
  expect(article.getAttribute('style')).toBe(original);
  expect(article.scrollTop).toBe(370);
  expect(root.scrollTop).toBe(0);
  expect(view.readingAnchor).toBeNull();
});

function nested(start: TextLocation | null = null) {
  const f = setup(start);
  const { layout, source } = f;
  Object.assign(layout, { clientHeight: 832, height: 832, width: 1193 });
  const clip = source.createElement('div');
  clip.style.cssText = 'display:grid;height:100vh;overflow:hidden;background:black;color:white';
  const panel = source.createElement('main');
  panel.style.cssText = 'overflow-y:auto;height:704px';
  panel.append(...Array.from(source.body.childNodes));
  clip.append(panel);
  source.body.append(clip);
  const geometry = { top: 54, scale: 1, passage: 400, content: 2223 };
  const attach = f.attached.getMockImplementation();
  if (attach === undefined) throw new Error();
  const caret = vi.fn();
  f.attached.mockImplementation((doc, index, frame) => {
    attach(doc, index, frame);
    const main = doc.querySelector('main');
    if (main === null) throw new Error();
    Object.defineProperties(main, {
      clientHeight: { value: 704 },
      offsetHeight: { value: 704 },
      clientWidth: { value: 933 },
      scrollHeight: { get: () => geometry.content },
      getBoundingClientRect: {
        value: () => new DOMRect(260, geometry.top, 933 * geometry.scale, 704 * geometry.scale),
      },
    });
    Object.defineProperty(doc, 'elementFromPoint', { value: () => main });
    Object.defineProperty(layout, 'top', {
      get: () => geometry.top + (geometry.passage - main.scrollTop) * geometry.scale + 12,
    });
    Object.defineProperty(doc, 'caretPositionFromPoint', {
      value: caret.mockImplementation(() => ({
        offsetNode: doc.querySelector('p')?.firstChild,
        offset: 4,
      })),
    });
  });
  return { ...f, geometry, caret };
}

it('tracks an inset grid panel through non-bubbling scroll, zoom, jumps and reopen', async () => {
  const { view, mount, events, geometry, caret } = nested();
  const { doc, root, win } = await mount();
  const panel = doc.querySelector('main');
  if (panel === null) throw new Error();
  expect(panel.style.height).toBe('704px');
  events.mockClear();
  panel.scrollTop = 400;
  panel.dispatchEvent(new Event('scroll'));
  expect(events).toHaveBeenCalledWith({
    type: 'reading-progress',
    fraction: 400 / 1519,
    chapter: 'Here',
  });
  const anchor = view.readingAnchor;
  expect(anchor?.address).toMatch(/^html:1:5:/u);
  expect(caret).toHaveBeenCalledWith(726.5, 66);
  geometry.top = 110;
  geometry.scale = 1.25;
  geometry.passage = 540;
  view.setScale(1.25);
  expect(panel.scrollTop).toBeCloseTo(540);
  expect(view.readingAnchor).toBe(anchor);
  await view.goToFraction(0);
  expect(panel.scrollTop).toBe(0);
  await view.goTo(point('#here'));
  expect(panel.scrollTop).toBeCloseTo(540);
  await view.turn(1);
  expect(panel.scrollTop).toBeCloseTo(1173.6);
  await view.goToFraction(1);
  expect(panel.scrollTop).toBe(1519);
  geometry.content = 2500;
  win.dispatchEvent(new Event('resize'));
  expect(panel.scrollTop).toBe(1796);
  expect(root.scrollTop).toBe(0);
  const restored = nested(anchor);
  restored.geometry.passage = 701;
  const second = await restored.mount();
  expect(second.doc.querySelector('main')?.scrollTop).toBe(701);
  expect(restored.view.readingAnchor).toBeNull();
});

it('retains the dominant panel on zoom out and bypasses smooth publisher scrolling for jumps', async () => {
  const { view, mount, geometry } = nested();
  const { doc } = await mount();
  const panel = doc.querySelector('main');
  if (panel === null) throw new Error();
  panel.scrollTop = 400;
  panel.dispatchEvent(new Event('scroll'));
  const anchor = view.readingAnchor;
  geometry.scale = 0.8;
  geometry.passage = 350;
  view.setScale(0.8);
  expect(panel.scrollTop).toBeCloseTo(350);
  expect(view.readingAnchor).toBe(anchor);
  const scroll = vi.fn(({ top }: { top: number }) => {
    panel.scrollTop = top;
  });
  Object.defineProperty(panel, 'scrollTo', { value: scroll });
  await view.goToFraction(1);
  expect(scroll).toHaveBeenCalledWith({ top: 1519, behavior: 'instant' });
});

it('reveals nested disclosures for a search hit without reopening them on a later layout', async () => {
  const { view, mount, events, source } = setup();
  const outer = source.createElement('details');
  const inner = source.createElement('details');
  const para = source.querySelector('p');
  if (para === null) throw new Error();
  para.replaceWith(outer);
  outer.append(inner);
  inner.append(para);
  const { doc, root, win } = await mount();
  view.search('text');
  await vi.waitFor(() => {
    expect(win.CSS.highlights.get('book-search')?.size).toBe(1);
  });
  const result = events.mock.calls.flatMap(([e]) =>
    e.type === 'search-results' ? e.results.hits : [],
  )[0];
  if (result === undefined) throw new Error();
  await view.selectSearchHit(result, 'text');
  expect(doc.querySelectorAll('details[open]')).toHaveLength(2);
  expect(root.scrollTop).toBe(400);
  const disclosure = doc.querySelector('details');
  if (disclosure === null) throw new Error();
  disclosure.open = false;
  win.dispatchEvent(new Event('resize'));
  expect(disclosure.open).toBe(false);
});

it.each(['display', 'visibility'])(
  'preserves the current location when %s hides a fragment',
  async (property) => {
    const { view, mount } = setup();
    const { doc, root } = await mount();
    const target = doc.querySelector('p');
    if (target === null) throw new Error();
    if (property === 'display') {
      target.style.display = 'none';
      Object.defineProperty(target, 'getBoundingClientRect', { value: () => new DOMRect() });
    } else target.style.visibility = 'hidden';
    await view.goToFraction(0.7);
    const anchor = view.readingAnchor;
    await expect(view.goTo(point('#here'))).rejects.toThrow();
    expect(root.scrollTop).toBe(700);
    expect(view.readingAnchor).toBe(anchor);
  },
);

it.each(['sticky', 'fixed'])(
  'keeps a jump and a restored passage below a %s header',
  async (position) => {
    const { view, mount, layout, source } = setup();
    layout.clientHeight = 500;
    const header = source.createElement('header');
    header.style.position = position;
    header.append(source.createElement('span'));
    source.body.prepend(header);
    const { doc, root } = await mount();
    const bar = doc.querySelector('header');
    if (bar === null) throw new Error();
    Object.defineProperty(bar, 'getBoundingClientRect', {
      value: () => new DOMRect(0, 0, 500, 64),
    });
    Object.defineProperty(doc, 'elementFromPoint', {
      value: (_x: number, y: number) =>
        y < 64 && root.scrollTop > 100 ? bar.firstChild : doc.body,
    });
    await view.goTo(point('#here'));
    expect(root.scrollTop).toBe(336);
    const anchor = view.readingAnchor;
    if (anchor === null) throw new Error();
    await view.goToFraction(0);
    await view.goTo(anchor, { passive: true });
    expect(root.scrollTop).toBe(336);
  },
);

it('does not expand a disclosure when its summary is the destination', async () => {
  const { view, mount } = setup();
  const { doc } = await mount();
  const details = doc.createElement('details');
  const summary = doc.createElement('summary');
  const target = doc.querySelector('p');
  if (target === null) throw new Error();
  target.replaceWith(details);
  details.append(summary);
  summary.append(target);
  await view.goTo(point('#here'));
  expect(details.open).toBe(false);
});
