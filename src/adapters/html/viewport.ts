import type { BookTarget } from 'foliate-js/epub.js';
import type {
  DocumentLocation,
  DocumentViewport,
  SearchHit,
  TextLocation,
  ViewportEvent,
} from '../../document-core/document.js';
import type { ReaderScale } from '../../document-core/reading.js';
import { type BookAnnotations, resolveMark } from '../foliate/annotations.js';
import { type FoliateBook, markSection } from '../foliate/book.js';
import type { Navigation } from '../foliate/navigation.js';
import type { BookEdits } from '../foliate/save.js';
import { BookTap, ReadingTaps } from '../foliate/tap.js';
import { headerHeight, HtmlPositions, inset, parseHtmlPosition, scrollBox } from './position.js';

async function createFrame(host: HTMLElement, signal: AbortSignal): Promise<HTMLIFrameElement> {
  const owner = host.ownerDocument;
  const frame = owner.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('data-document-viewport', '');
  frame.className = 'abyss-book-frame abyss-html-frame';
  frame.title = 'HTML document';
  const surface = owner.createElement('div');
  surface.className = 'abyss-book-surface';
  surface.append(frame);
  // Chromium uses quirks mode for about:blank. Load only a constant shell
  // so the root, rather than the body, owns scrolling and viewport metrics.
  frame.srcdoc = '<!doctype html><html></html>';
  await new Promise<void>((resolve, reject) => {
    const done = (event: Event): void => {
      frame.removeEventListener('load', done);
      frame.removeEventListener('error', done);
      signal.removeEventListener('abort', done);
      if (event.type !== 'load') surface.remove();
      if (event.type === 'error') reject(new Error('Could not load the HTML reader.'));
      else resolve();
    };
    frame.addEventListener('load', done);
    frame.addEventListener('error', done);
    signal.addEventListener('abort', done);
    host.append(surface);
  });
  return frame;
}

function install(doc: Document, source: Document): void {
  // Restrict the live, empty frame before importing even a detached image or style.
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content =
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  doc.head.append(policy);
  for (const attr of Array.from(source.documentElement.attributes))
    doc.documentElement.setAttributeNodeNS(doc.importNode(attr, true));
  const head = doc.importNode(source.head, true);
  doc.head.append(...Array.from(head.childNodes));
  doc.body.replaceWith(doc.importNode(source.body, true));
  const style = doc.createElement('style');
  style.textContent =
    ':where(html){background:white;color:#161616}[data-book-href]{cursor:pointer}::highlight(book-search){background:#efaf3780}::highlight(book-arrival){text-decoration:underline solid #9071e6 0.13em}';
  doc.head.append(style);
  const root = doc.documentElement.style;
  root.setProperty('scroll-snap-type', 'none', 'important');
  root.setProperty('scroll-behavior', 'auto', 'important');
  root.setProperty('overflow-anchor', 'none', 'important');
  root.setProperty('overflow-y', 'auto', 'important');
}

function containsUnsupportedText(range: Range): boolean {
  const node = range.commonAncestorContainer;
  const parent = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (parent === null) return true;
  const excluded = 'svg,math,select,textarea';
  if (parent.closest(excluded) !== null) return true;
  return Array.from(parent.querySelectorAll(excluded)).some(
    (element) => range.intersectsNode(element) && element.textContent.trim() !== '',
  );
}

function observeLoads(doc: Document, signal: AbortSignal, layout: () => void): void {
  const win = doc.defaultView;
  if (win === null) return;
  let pending: number | undefined;
  doc.addEventListener(
    'load',
    () => {
      pending ??= win.requestAnimationFrame(() => {
        pending = undefined;
        layout();
      });
    },
    { capture: true, signal },
  );
  signal.addEventListener(
    'abort',
    () => {
      if (pending !== undefined) win.cancelAnimationFrame(pending);
    },
    { once: true },
  );
}

function shortcut(event: KeyboardEvent, frame: HTMLIFrameElement): void {
  const { key, code, ctrlKey, metaKey, altKey, shiftKey, repeat } = event;
  const owner = frame.ownerDocument.defaultView;
  if (owner === null) return;
  const forwarded = new owner.KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey,
    metaKey,
    altKey,
    shiftKey,
    repeat,
    bubbles: true,
    cancelable: true,
  });
  if (!frame.dispatchEvent(forwarded)) event.preventDefault();
}

interface Surface {
  frame: HTMLIFrameElement;
  doc: Document;
  root: HTMLElement;
  positions: HtmlPositions;
  abort: AbortController;
}

interface Destination {
  element: Range | Element | null;
  fraction: number;
  gap: number;
}

function reveal(target: Range | Element): void {
  const start = 'startContainer' in target ? target.startContainer : target;
  for (let node: Node | null = start; node !== null; node = node.parentElement) {
    const parent: HTMLElement | null = node.parentElement;
    if (
      parent?.localName === 'details' &&
      parent.querySelector(':scope > summary')?.isSameNode(node) !== true
    )
      parent.setAttribute('open', '');
  }
}

function destinationRect(target: Range | Element): DOMRect | undefined {
  const element = 'startContainer' in target ? target.startContainer.parentElement : target;
  if (
    element !== null &&
    element.ownerDocument.defaultView?.getComputedStyle(element).visibility === 'hidden'
  )
    return undefined;
  const box = target.getBoundingClientRect();
  // Empty fragment anchors still create a box. Hidden text has no client rects.
  return box.height > 0 ? box : target.getClientRects()[0];
}

function limit(root: HTMLElement): number {
  return Math.max(0, root.scrollHeight - root.clientHeight);
}

// Grid-based snapshots often scroll a single panel beneath a fixed header.
// Preserve its clipping, background and siblings by scrolling that panel in place.
function articleScroller(doc: Document): HTMLElement {
  const root = doc.documentElement;
  const { clientWidth, clientHeight } = root;
  const win = doc.defaultView;
  if (win === null || typeof doc.elementFromPoint !== 'function') return root;
  const center = doc.elementFromPoint(clientWidth / 2, clientHeight / 2);
  for (let el = center; el !== null && el !== root; el = el.parentElement) {
    if (!(el instanceof win.HTMLElement) || limit(el) <= limit(root)) continue;
    const rect = el.getBoundingClientRect();
    if (
      Math.max(el.clientWidth, rect.width) < clientWidth * 0.6 ||
      Math.max(el.clientHeight, rect.height) < clientHeight * 0.75
    )
      continue;
    if (canScroll(el, win.getComputedStyle(el).overflowY)) return el;
  }
  return root;
}

function canScroll(el: HTMLElement, overflow: string): boolean {
  // Snapshot capture can leave a modal's scroll lock on the page body.
  // Unlock only the body, once we know there is no inner reading panel.
  if (el === el.ownerDocument.body && ['hidden', 'clip'].includes(overflow)) {
    // Must take precedence over the page's inline !important declaration.
    const body = el.style;
    body.setProperty('overflow-y', 'auto', 'important');
    return true;
  }
  return ['auto', 'scroll'].includes(overflow);
}

function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

function setScrollTop(root: HTMLElement, value: number): void {
  const top = clamp(value, limit(root));
  if (typeof root.scrollTo === 'function') root.scrollTo({ top, behavior: 'instant' });
  else root.scrollTop = top;
}

function scrollToDestination(root: HTMLElement, destination: Destination, active: boolean): void {
  const box = scrollBox(root);
  const { element, fraction, gap } = destination;
  const rect = element === null ? undefined : destinationRect(element);
  if (active && element !== null && rect === undefined && root.clientHeight > 0)
    throw new Error('This passage is hidden.');
  const top =
    rect !== undefined
      ? root.scrollTop + (rect.top - box.top - gap) / box.scale
      : fraction * limit(root);
  setScrollTop(root, top);
  if (rect !== undefined && gap === inset) {
    const height = headerHeight(root, box);
    if (height > 0) setScrollTop(root, top - height / box.scale);
  }
}

export class HtmlViewport implements DocumentViewport {
  readonly pageCount = 0;
  readonly annotationEditor: BookAnnotations | null;
  readonly annotationInteraction: BookAnnotations | null;
  readonly selectionObserver: NonNullable<DocumentViewport['selectionObserver']>;
  private readonly listeners = new Set<(event: ViewportEvent) => void>();
  private readonly taps = new ReadingTaps((count) => {
    this.emit({ type: 'reading-tap', count });
  });
  private surface: Surface | null = null;
  private anchor: TextLocation | null = null;
  private target: Destination = { element: null, fraction: 0, gap: inset };
  private lastTop = 0;
  private lastLeft = 0;
  private progress = { fraction: 0, chapter: '' };
  private scale = 1;
  private stopped = false;
  private opening: AbortController | null = null;
  private clearArrival: (() => void) | undefined;
  private latest: TextLocation | null = null;

  constructor(
    private readonly book: FoliateBook,
    private readonly nav: Navigation,
    private readonly marks: BookAnnotations,
    private readonly options: { save: BookEdits; writable: boolean; start: TextLocation | null },
  ) {
    this.annotationInteraction = this.annotationEditor = options.writable ? marks : null;
    this.selectionObserver = {
      onSelection: (fn) => marks.onSelection(fn),
      retain: (token) => marks.retainSelection(token),
      release: (token) => marks.releaseSelection(token),
      resolveAnchor: (token) => marks.resolveSelectionAnchor(token),
    };
  }

  get resumeLocation(): TextLocation | null {
    this.capture();
    return this.latest;
  }
  get readingAnchor(): TextLocation | null {
    this.capture();
    return this.anchor;
  }
  clearReadingAnchor(): void {
    this.anchor = null;
  }
  restoreReadingAnchor(location: DocumentLocation): void {
    if (location.coordinateSpace === 'text') this.latest = location;
  }

  emit(event: ViewportEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  onEvent(listener: (event: ViewportEvent) => void): () => void {
    this.listeners.add(listener);
    queueMicrotask(() => {
      if (this.listeners.has(listener) && this.latest !== null) {
        listener({ type: 'reading-progress', ...this.progress });
        listener({ type: 'reading-position', location: this.latest });
      }
    });
    return () => this.listeners.delete(listener);
  }

  private beginOpening(host: HTMLElement): AbortController {
    const owner = host.ownerDocument.defaultView;
    if (owner === null) throw new Error('Missing HTML reader window.');
    this.opening = new owner.AbortController();
    return this.opening;
  }

  private async openFrame(
    host: HTMLElement,
    signal?: AbortSignal,
  ): Promise<HTMLIFrameElement | null> {
    if (signal?.aborted === true) return null;
    const opening = this.beginOpening(host);
    const cancel = (): void => {
      opening.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const frame = await createFrame(host, opening.signal).finally(() => {
      signal?.removeEventListener('abort', cancel);
      this.opening = null;
    });
    if (opening.signal.aborted) {
      frame.parentElement?.remove();
      return null;
    }
    return frame;
  }

  async mount(host: HTMLElement, signal?: AbortSignal): Promise<void> {
    const section = this.book.sections[0];
    if (section === undefined) throw new Error('Missing HTML document.');
    const source = await section.createDocument();
    if (this.stopped) return;
    const frame = await this.openFrame(host, signal);
    if (frame === null) return;
    try {
      const win = frame.contentDocument?.defaultView;
      if (win == null) throw new Error('HTML frame unavailable.');
      const doc = win.document;
      install(doc, source);
      const surface = {
        frame,
        doc,
        root: doc.documentElement,
        positions: new HtmlPositions(doc),
        abort: new win.AbortController(),
      };
      this.surface = surface;
      this.marks.attach(doc, 0, frame, (range) => this.allowHighlight(range));
      this.bind(surface);
      if (this.options.start !== null) await this.goTo(this.options.start, { passive: true });
      else this.layout();
    } catch (cause) {
      frame.parentElement?.remove();
      await this.destroy();
      throw cause;
    }
  }

  private allowHighlight(range: Range): boolean {
    if (!containsUnsupportedText(range)) return true;
    this.emit({
      type: 'reader-error',
      message: 'Select the article text without graphics, formulas or form fields.',
      cause: new Error('Unsupported HTML highlight range.'),
    });
    return false;
  }

  private guard(action: () => void): void {
    try {
      action();
    } catch (cause) {
      this.emit({ type: 'reader-error', message: 'Could not open this passage.', cause });
    }
  }
  private bind({ doc, frame, abort }: Surface): void {
    const options = { signal: abort.signal };
    const owner = frame.ownerDocument;
    const tap = new BookTap(doc, owner.body.classList.contains('is-mobile'));
    const layout = (): void => {
      this.guard(() => {
        this.layout();
      });
    };
    const scroll = (): void => {
      this.guard(() => {
        this.capture();
      });
    };
    doc.addEventListener(
      'keydown',
      (event) => {
        this.guard(() => {
          this.key(event, frame);
        });
      },
      options,
    );
    doc.addEventListener(
      'click',
      (event) => {
        this.guard(() => {
          this.click(event, tap, owner);
        });
      },
      options,
    );
    doc.addEventListener('scroll', scroll, { ...options, capture: true });
    owner.addEventListener('visibilitychange', scroll, options);
    // Obsidian may detach the iframe before the last scroll event and onUnloadFile.
    doc.defaultView?.addEventListener('pagehide', scroll, options);
    doc.defaultView?.addEventListener('resize', layout, options);
    observeLoads(doc, abort.signal, layout);
    // Cross-document observations can leave pending resize notifications
    // when the tab detaches. Each target belongs to its own window.
    for (const target of [frame, doc.body]) {
      const Observer = target.ownerDocument.defaultView?.ResizeObserver;
      if (Observer === undefined) continue;
      const observer = new Observer(layout);
      observer.observe(target);
      abort.signal.addEventListener(
        'abort',
        () => {
          observer.disconnect();
        },
        { once: true },
      );
    }
  }

  private click(event: MouseEvent, tap: BookTap, owner: Document): void {
    if (event.defaultPrevented) return;
    const link = (event.target as Element).closest('[data-book-href]');
    if (link !== null) {
      event.preventDefault();
      const address = link.getAttribute('data-book-href');
      if (address?.startsWith('#') === true) this.jump(this.book.resolveHref(address));
    } else if (tap.accept(event)) this.taps.handle(event, owner, tap.source(event));
  }

  private key(event: KeyboardEvent, frame: HTMLIFrameElement): void {
    if (event.defaultPrevented || event.isComposing) return;
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && !event.altKey && (!event.shiftKey || key === 'z')) {
      const actions = new Map<
        string,
        Extract<ViewportEvent, { type: 'reader-shortcut' }>['action']
      >([
        ['s', 'save'],
        ['f', 'search'],
        ['z', event.shiftKey ? 'redo-annotation' : 'undo-annotation'],
      ]);
      const action = actions.get(key);
      if (action !== undefined) {
        event.preventDefault();
        this.emit({ type: 'reader-shortcut', action });
        return;
      }
    }
    this.forward(event, frame);
  }
  private forward(event: KeyboardEvent, frame: HTMLIFrameElement): void {
    if (event.altKey || event.ctrlKey || event.metaKey || /^(?:Escape|[1-9=-])$/u.test(event.key)) {
      shortcut(event, frame);
      return;
    }
    const active = frame.contentDocument?.activeElement;
    if (event.key === 'Enter' && active?.hasAttribute('data-book-href') === true) {
      event.preventDefault();
      (active as HTMLElement).click();
    }
  }

  private capture(): void {
    const surface = this.surface;
    if (surface?.frame.isConnected !== true) return;
    const { root } = surface;
    if (root.clientHeight === 0) return;
    if (root.scrollTop === this.lastTop) {
      if (root.scrollLeft !== this.lastLeft) this.positionComments(root);
      return;
    }
    // A shorter page can clamp scrollTop before the resize event fires.
    if (this.lastTop > limit(root) && root.scrollTop === limit(root)) return;
    if (limit(root) === 0) return;
    this.record(surface, true);
  }

  private positionComments(root: HTMLElement): void {
    this.lastLeft = root.scrollLeft;
    this.marks.positionComments();
    this.emit({ type: 'geometry-change', reason: 'layout' });
  }

  private destination(range: Range | undefined, fraction: number, root: HTMLElement): Destination {
    return {
      element: fraction > 0 && fraction < 1 ? (range ?? null) : null,
      fraction,
      gap: range === undefined ? inset : range.getBoundingClientRect().top - scrollBox(root).top,
    };
  }
  private record(surface: Surface, active: boolean, mark = false): void {
    const { root } = surface;
    this.lastTop = root.scrollTop;
    const max = limit(root);
    const fraction = max === 0 ? 0 : clamp(this.lastTop / max, 1);
    const { address, range } = surface.positions.sample(fraction, root);
    const heading = this.nav.bookOutline.current(0, range);
    const location: TextLocation = {
      coordinateSpace: 'text',
      section: 0,
      address,
      ...(heading === undefined ? {} : { outlineId: heading.id }),
    };
    if (active) {
      this.taps.cancel();
      this.clearArrival?.();
      this.anchor = location;
      this.target = this.destination(range, fraction, root);
      if (!mark) this.marks.dismissEditor();
    }
    this.latest = location;
    this.progress = this.nav.progress(0, fraction, location.outlineId);
    this.positionComments(root);
    this.emit({ type: 'reading-progress', ...this.progress });
    this.emit({ type: 'reading-position', location });
  }

  private layout(): void {
    const surface = this.surface;
    if (surface?.frame.isConnected !== true) return;
    this.capture();
    this.move(surface, this.target, false);
  }

  private navigate(
    surface: Surface,
    destination: Destination,
    active: boolean,
    mark = false,
  ): void {
    if (destination.element !== null) reveal(destination.element);
    this.move(surface, destination, active, mark);
  }

  private move(surface: Surface, destination: Destination, active: boolean, mark = false): void {
    const root = articleScroller(surface.doc);
    if (root !== surface.root) {
      surface.root = root;
      if (!active && root.scrollTop > 0) {
        this.target = {
          element: null,
          fraction: root.scrollTop / Math.max(1, limit(root)),
          gap: inset,
        };
        this.record(surface, false);
        return;
      }
    }
    scrollToDestination(root, destination, active);
    if (!active) this.target = destination;
    this.record(surface, active, mark);
  }

  async turn(direction: 1 | -1): Promise<void> {
    const surface = this.surface;
    if (surface === null) return;
    const { root } = surface;
    setScrollTop(root, root.scrollTop + direction * root.clientHeight * 0.9);
    this.capture();
  }
  async goToFraction(fraction: number): Promise<void> {
    if (this.surface !== null)
      this.move(this.surface, { element: null, fraction, gap: inset }, true);
  }
  async goTo(location: DocumentLocation, options?: { passive: boolean }): Promise<void> {
    const surface = this.surface;
    if (surface === null) return;
    if (location.coordinateSpace !== 'text' || location.section !== 0)
      throw new Error('Invalid HTML location.');
    const { address } = location;
    const point = parseHtmlPosition(address);
    const active = options?.passive !== true;
    if (point !== null) {
      const element = surface.positions.resolve(point);
      this.navigate(surface, { element, fraction: point.fraction, gap: inset }, active);
    } else if (address.startsWith('mark:')) {
      const mark = this.options.save.marks.find((m) => m.id === address.slice(5));
      if (mark === undefined || markSection(this.book, mark) !== 0)
        throw new Error('Highlight no longer exists.');
      const element = resolveMark(surface.doc, mark, true);
      if (element === null) throw new Error('Highlight no longer matches.');
      this.navigate(surface, { element, fraction: 0, gap: inset }, active, true);
    } else this.jump(this.book.resolveHref(address), active);
  }

  private jump(target: BookTarget | null, active = true): void {
    const surface = this.surface;
    if (surface === null) return;
    const anchor = target?.anchor;
    const resolved = typeof anchor === 'function' ? anchor(surface.doc) : anchor;
    if (resolved == null) throw new Error('Invalid HTML destination.');
    const destination =
      typeof resolved === 'number'
        ? { element: null, fraction: resolved }
        : { element: resolved, fraction: 0 };
    this.navigate(surface, { ...destination, gap: inset }, active);
  }

  setScale(scale: ReaderScale): void {
    this.capture();
    this.scale = typeof scale === 'number' ? Math.max(0.5, Math.min(scale, 3)) : 1;
    this.surface?.doc.body.style.setProperty('zoom', String(this.scale), 'important');
    this.layout();
    this.emit({ type: 'scale-change', scale: this.scale });
  }
  stepScale(direction: 1 | -1): void {
    this.setScale(Math.round(this.scale * 10 + direction) / 10);
  }

  search(query: string): void {
    void this.nav
      .search(query, (results) => {
        const doc = this.surface?.doc;
        const win = doc?.defaultView;
        if (doc !== undefined && typeof win?.Highlight === 'function')
          win.CSS.highlights.set('book-search', new win.Highlight(...this.nav.ranges(doc, 0)));
        this.emit({ type: 'search-results', results });
      })
      .catch((cause: unknown) => {
        this.emit({
          type: 'search-results',
          results: { query, complete: true, failed: true, hits: [] },
        });
        this.emit({ type: 'reader-error', message: 'Could not search this document.', cause });
      });
  }
  async selectSearchHit(hit: SearchHit, query: string): Promise<void> {
    this.jump(this.nav.match(hit, query, this.surface?.frame.ownerDocument.defaultView));
  }

  indicateLocation(location: DocumentLocation): void {
    this.clearArrival?.();
    const surface = this.surface;
    if (surface === null || location.coordinateSpace !== 'text') return;
    const owner = surface.frame.ownerDocument.defaultView;
    const win = surface.doc.defaultView;
    if (owner === null || typeof win?.Highlight !== 'function') return;
    const range = this.nav.bookOutline.arrival(location, surface.doc);
    if (range === null) return;
    win.CSS.highlights.set('book-arrival', new win.Highlight(range));
    const clear = (): void => {
      owner.clearTimeout(timer);
      win.CSS.highlights.delete('book-arrival');
      this.clearArrival = undefined;
    };
    const timer = owner.setTimeout(clear, 2000);
    this.clearArrival = clear;
  }
  focus(): void {
    this.surface?.frame.focus();
  }
  async destroy(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.opening?.abort();
    this.guard(() => {
      this.capture();
    });
    this.listeners.clear();
    this.surface?.abort.abort();
    this.nav.cancel();
    this.taps.cancel();
    this.clearArrival?.();
    this.marks.destroy();
    this.surface?.frame.parentElement?.remove();
    this.target.element = null;
    this.surface = null;
  }
}
