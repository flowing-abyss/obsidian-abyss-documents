import type { BookTarget } from 'foliate-js/epub.js';
import type { BookRenderer } from 'foliate-js/paginator.js';
import type {
  DocumentLocation,
  DocumentViewport,
  SearchHit,
  TextLocation,
  ViewportEvent,
} from '../../document-core/document.js';
import {
  DEFAULT_TEXT_PREFERENCES,
  pageSide,
  type ReaderLayout,
  type ReaderScale,
  type ReadingAppearance,
} from '../../document-core/reading.js';
import { type BookAnnotations, resolveMark } from './annotations.js';
import { type FoliateBook, markSection } from './book.js';
import { loadChapterFrame } from './chapter-frame.js';
import { followReference, noteStyles } from './footnotes.js';
import { Illustrations, illustrationStyles } from './illustration.js';
import { type Navigation, typography } from './navigation.js';
import { point } from './publication.js';
import type { BookEdits } from './save.js';
import { BookTap, ReadingTaps, viewportX } from './tap.js';

type NavigationMode = 'passive' | 'mark' | 'jump';

// In WebView, a caret in the margin of a block inside an inline span can
// resolve to the span's first column, pages away from the touched line.
const bookDefaults =
  ':where(html){font-family:serif}' +
  ':where(span:not([hidden]):has(p,div,section,blockquote,h1,h2,h3,h4,h5,h6)){display:block}';

// A wrapping space can have zero-width boxes in both columns. Foliate expands
// a caret by just one code unit and falls back to the first box. Include the
// next character so it can pick the first box with width on the new page.
function readingTarget(target: BookTarget): BookTarget {
  const { anchor } = target;
  if (typeof anchor !== 'function') return target;
  return {
    ...target,
    anchor(doc) {
      const range = anchor(doc);
      if (range != null && typeof range !== 'number' && 'collapsed' in range && range.collapsed) {
        const { startContainer, startOffset } = range;
        const text = startContainer.nodeValue;
        if (text !== null) {
          const prefix = /^[\s\u200b]*.?/u.exec(text.slice(startOffset))?.[0] ?? '';
          range.setEnd(startContainer, startOffset + prefix.length);
        }
      }
      return range;
    },
  };
}

interface Relocation {
  index: number;
  fraction: number;
  range?: Range;
  reason?: string;
}
interface Chapter {
  index: number;
  doc: Document;
}

function isPageGesture(reason: string | undefined): boolean {
  return reason === 'scroll' || reason === 'page' || reason === 'snap';
}

export class FoliateViewport implements DocumentViewport {
  private readonly readingTaps = new ReadingTaps((count) => {
    this.emit({ type: 'reading-tap', count });
  });
  private readonly illustrations = new Illustrations((cause) => {
    this.emit({ type: 'reader-error', message: 'Could not enlarge this illustration.', cause });
  });
  private frame: HTMLIFrameElement | null = null;
  private observer: ResizeObserver | null = null;
  private renderer: BookRenderer | null = null;
  private readonly listeners = new Set<(event: ViewportEvent) => void>();
  private layout: ReaderLayout = DEFAULT_TEXT_PREFERENCES.layout;
  private scale = 1;
  private paper = defaultPaper;
  private appliedStyles = '';
  private progress = { fraction: 0, chapter: '' };
  private navigation: NavigationMode | null = null;
  private stopped = false;
  private pending: Promise<void> = Promise.resolve();
  private readonly fixed: boolean;
  readonly pageCount: number;
  readonly annotationEditor: BookAnnotations | null;
  readonly annotationInteraction: BookAnnotations | null;
  readonly selectionObserver: NonNullable<DocumentViewport['selectionObserver']>;
  resumeLocation: TextLocation | null = null;
  private anchor: TextLocation | null = null;
  private sampledScroll = false;
  // The fixed-layout renderer only supplies the section index at load time.
  private readonly sections = new WeakMap<Document, number>();
  private clearArrival: (() => void) | undefined;
  get readingAnchor(): TextLocation | null {
    this.captureScroll();
    return this.anchor;
  }
  private loadedRange(index: number, range?: Range): boolean {
    // Foliate may emit a relocation for about:blank before the chapter's load event.
    if (range === undefined) return true;
    const doc = range.startContainer.ownerDocument;
    return doc !== null && this.sections.get(doc) === index;
  }
  private captureScroll(): void {
    if (this.navigation !== null || this.stopped) return;
    const pending = this.renderer?.pendingScroll?.();
    if (
      pending != null &&
      this.loadedRange(pending.index, pending.range) &&
      !this.isNote(pending.index)
    ) {
      const address = point(this.book, pending.index, pending.range);
      if (this.anchor?.address !== address)
        this.anchor = this.location(pending.index, pending.range, address);
      this.resumeLocation = this.anchor;
      this.sampledScroll = true;
    }
  }
  clearReadingAnchor(): void {
    this.anchor = null;
  }
  private readonly start: TextLocation | null;
  private readonly save: BookEdits;
  constructor(
    private readonly book: FoliateBook,
    private readonly nav: Navigation,
    private readonly marks: BookAnnotations,

    options: { save: BookEdits; writable: boolean; start: TextLocation | null },
  ) {
    this.save = options.save;
    this.start = options.start;
    this.fixed = book.rendition.layout === 'pre-paginated';
    this.pageCount = this.fixed ? book.sections.length : 0;
    this.annotationInteraction = this.annotationEditor = options.writable ? marks : null;
    this.selectionObserver = {
      onSelection: (fn) => marks.onSelection(fn),
      retain: (token) => marks.retainSelection(token),
      release: (token) => marks.releaseSelection(token),
      resolveAnchor: (token) => marks.resolveSelectionAnchor(token),
    };
  }
  emit(event: ViewportEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  onEvent(listener: (event: ViewportEvent) => void) {
    this.listeners.add(listener);
    queueMicrotask(() => {
      if (!this.listeners.has(listener)) return;
      this.publishProgress();
      if (this.resumeLocation !== null)
        listener({ type: 'reading-position', location: this.readingPosition(this.resumeLocation) });
    });
    return () => this.listeners.delete(listener);
  }
  private publishProgress(): void {
    if (this.fixed)
      this.emit({ type: 'page-change', pageIndex: this.resumeLocation?.section ?? 0 });
    else this.emit({ type: 'reading-progress', ...this.progress });
  }
  async mount(host: HTMLElement): Promise<void> {
    const frame = createBookFrame(host);
    this.frame = frame;
    const win = frame.contentWindow;
    if (win === null) throw new Error('Reader frame unavailable.');
    const doc = win.document;
    frameStyles(doc);
    this.bindKeys(doc);
    const module = this.fixed
      ? await import('foliate-js/fixed-layout.js')
      : await import('foliate-js/paginator.js');
    const renderer = module.createRenderer(win, (chapter, src) =>
      loadChapterFrame(chapter, src, this.fixed),
    );
    this.renderer = renderer;
    doc.body.append(renderer);
    // The paginator margins are outside the chapter iframe. Route both surfaces
    // through the same gesture policy, measured against the complete viewport.
    this.bindTaps(doc, frame);
    renderer.addEventListener('load', (event) => {
      this.chapter((event as CustomEvent<Chapter>).detail, frame);
    });
    // A hidden leaf has no measurable scroll position by the time onUnloadFile runs.
    renderer.addEventListener('scroll', () => {
      this.readingTaps.cancel();
      this.marks.positionComments();
      const before = this.anchor;
      this.captureScroll();
      if (this.anchor !== null && this.anchor !== before) {
        this.illustrations.close();
        this.emit({ type: 'reading-position', location: this.anchor });
      }
    });
    renderer.addEventListener('relocate', (event) => {
      this.relocate((event as CustomEvent<Relocation>).detail);
    });
    renderer.open(this.book);
    this.format();
    const Observer = host.ownerDocument.defaultView?.ResizeObserver;
    if (Observer !== undefined) {
      this.observer = new Observer(() => {
        this.format();
      });
      this.observer.observe(frame);
    }
    const index = Math.max(
      0,
      this.book.sections.findIndex((s) => s.linear !== 'no'),
    );
    const initial = this.start ?? {
      coordinateSpace: 'text',
      section: index,
      address: point(this.book, index),
    };
    await this.goTo(initial, { passive: true });
  }
  private location(
    section: number,
    range?: Range,
    address = point(this.book, section, range),
  ): TextLocation {
    const heading = this.nav.bookOutline.current(section, range);
    return {
      coordinateSpace: 'text',
      section,
      address,
      ...(heading === undefined ? {} : { outlineId: heading.id }),
    };
  }
  private relocate({ index, range, fraction, reason }: Relocation): void {
    if (this.stopped || this.book.sections[index] === undefined || !this.loadedRange(index, range))
      return;
    this.marks.positionComments();
    const location = this.location(index, this.fixed ? undefined : range);
    const progress = this.progressAt(location, fraction);
    const moved = this.moved(reason, index);
    if (moved) this.recordMotion(reason, location);
    if (moved && this.navigation !== 'mark') this.dismissOnMove(index, progress.fraction);
    this.progress = progress;
    this.resumeLocation = location;
    this.publishProgress();
    this.sampledScroll = false;
    this.emit({ type: 'reading-position', location: this.readingPosition(location) });
  }
  private progressAt(
    location: TextLocation,
    fraction: number,
  ): { fraction: number; chapter: string } {
    if (this.isNote(location.section)) return this.progress;
    return this.nav.progress(
      location.section,
      this.endVisible() ? 1 : fraction,
      location.outlineId,
    );
  }
  private dismissOnMove(index: number, fraction: number): void {
    if (index !== this.resumeLocation?.section || fraction !== this.progress.fraction)
      this.marks.dismissEditor();
  }
  private readingPosition(location: TextLocation): TextLocation {
    return this.isNote(location.section) ? (this.anchor ?? location) : location;
  }
  private recordMotion(reason: string | undefined, location: TextLocation): void {
    // A trailing relocation refines the visible range, but isn't another user
    // motion. Keep identity so a newer scroll in a second tab stays the owner.
    if (reason === 'scroll' && this.sampledScroll) return;
    this.readingTaps.cancel();
    this.clearArrival?.();
    if (reason !== 'scroll') this.illustrations.close();
    if (!this.isNote(location.section)) this.anchor = location;
  }
  private isNote(index: number): boolean {
    const section = this.book.sections[index];
    return section?.sourceText !== undefined && section.linear === 'no';
  }
  private rememberReference(link: Element, from: number, to: number): void {
    // A generated return button lives only in this frame. Reopen at the inline reference.
    if (!this.isNote(to) || this.isNote(from)) return;
    const range = link.ownerDocument.createRange();
    range.selectNodeContents(link);
    this.anchor = this.location(from, range);
  }
  private endVisible(): boolean {
    const r = this.renderer;
    // The paginator reports the start of the visible range. Its page-based
    // atEnd can turn true before the bottom of a scrolling chapter.
    return r?.atEnd === true && (r.scrolled !== true || r.end + 1 >= r.viewSize);
  }
  private moved(reason: string | undefined, index: number): boolean {
    // The paginator can reflow during its turn lock, after the actual page event.
    if (this.navigation === 'passive' || reason === 'anchor') return false;
    return (
      this.navigation !== null ||
      isPageGesture(reason) ||
      (reason === 'navigation' && this.anchor?.section !== index)
    );
  }
  restoreReadingAnchor(location: DocumentLocation): void {
    if (location.coordinateSpace === 'text') this.resumeLocation = location;
  }
  private enqueue(
    action: (renderer: BookRenderer) => Promise<void>,
    mode: NavigationMode = 'jump',
  ): Promise<void> {
    const next = this.pending.then(async () => {
      if (this.stopped || this.renderer === null) return;
      this.navigation = mode;
      const owner = this.frame?.ownerDocument.defaultView ?? window;
      let timer: number | undefined;
      try {
        await Promise.race([
          action(this.renderer),
          new Promise<never>((_, reject) => {
            timer = owner.setTimeout(() => {
              reject(new Error('Chapter did not load.'));
            }, 15000);
          }),
        ]);
      } finally {
        owner.clearTimeout(timer);
        this.navigation = null;
      }
    });
    this.pending = next.catch(() => {
      /* The caller receives the original rejection. */
    });
    return next;
  }
  turn(direction: 1 | -1): Promise<void> {
    return this.enqueue((renderer) => (direction === 1 ? renderer.next() : renderer.prev()));
  }
  goToFraction(fraction: number): Promise<void> {
    return this.enqueue((renderer) => renderer.goTo(this.nav.target(fraction)));
  }
  goTo(location: DocumentLocation, options?: { passive: boolean }): Promise<void> {
    let mode: NavigationMode = 'jump';
    if (options?.passive === true) mode = 'passive';
    else if (location.coordinateSpace === 'text' && location.address.startsWith('mark:'))
      mode = 'mark';
    return this.enqueue((renderer) => {
      const target = this.destination(location);
      return renderer.goTo(this.fixed ? target : readingTarget(target));
    }, mode);
  }
  private destination(location: DocumentLocation): BookTarget {
    if (location.coordinateSpace !== 'text') return { index: location.pageIndex };
    const { section: index, address } = location;
    if (address.startsWith('mark:')) return this.markTarget(index, address.slice(5));
    if (this.book.resolveCFI !== undefined && address.startsWith('epubcfi('))
      return address.includes('!') ? this.book.resolveCFI(address) : { index };
    const target = this.book.resolveHref(address);
    if (target === null || target.index < 0) throw new Error('Invalid chapter link.');
    return target;
  }
  private markTarget(index: number, id: string): BookTarget {
    const mark = this.save.marks.find((m) => m.id === id);
    if (mark === undefined || markSection(this.book, mark) !== index)
      throw new Error('Highlight no longer exists.');
    return {
      index,
      anchor: (doc) => {
        const range = resolveMark(doc, mark, this.book.point !== undefined);
        if (range === null) throw new Error('Highlight no longer matches.');
        return range;
      },
    };
  }
  private chapter({ doc, index }: Chapter, frame: HTMLIFrameElement): void {
    this.sections.set(doc, index);
    const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
    style.textContent = '::highlight(book-arrival){text-decoration:underline solid #9071e6 0.13em}';
    doc.head.append(style);
    if (!this.fixed) {
      scalePublicationText(doc);
      this.marks.attach(doc, index, frame);
    }
    this.illustrations.attach(doc);
    this.bindTaps(doc, frame, index);
    this.bindKeys(doc);
    this.paintSearch(doc, index);
  }
  private bindKeys(doc: Document): void {
    doc.addEventListener('keydown', (event) => {
      if (modified(event)) {
        this.shortcut(event);
        return;
      }
      if (this.imageKey(event, doc)) return;
      if (event.key === 'Enter' && doc.activeElement?.hasAttribute('data-book-href') === true) {
        (doc.activeElement as HTMLElement).click();
        return;
      }
      if (event.key === ' ' && doc.activeElement?.localName === 'button') return;
      if (/^(?:Escape|[1-9=-])$/u.test(event.key)) this.forwardShortcut(event);
      else this.turnWithKey(event);
    });
  }
  private imageKey(event: KeyboardEvent, doc: Document): boolean {
    if (this.illustrations.isOpen) return true;
    if (event.key !== 'Enter' && event.key !== ' ') return false;
    const outer = this.frame?.contentDocument;
    if (outer == null || !this.illustrations.open(doc.activeElement, outer)) return false;
    event.preventDefault();
    return true;
  }
  private turnWithKey(event: KeyboardEvent): void {
    const next = ['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(event.key);
    if (!next && !['PageUp', 'ArrowLeft', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const rtl =
      event.key === 'ArrowRight' || event.key === 'ArrowLeft' ? this.book.dir === 'rtl' : false;
    this.perform(this.turn(next !== rtl ? 1 : -1));
  }
  private shortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (!event.ctrlKey && !event.metaKey && !event.altKey) return;
    if (useHostKeymap(event)) {
      this.forwardShortcut(event);
      return;
    }
    const actions = new Map<string, Extract<ViewportEvent, { type: 'reader-shortcut' }>['action']>([
      ['f', 'search'],
      ['s', 'save'],
      ['z', event.shiftKey ? 'redo-annotation' : 'undo-annotation'],
    ]);
    const action = actions.get(event.key.toLowerCase());
    if (action === undefined) {
      this.forwardShortcut(event);
      return;
    }
    event.preventDefault();
    this.emit({ type: 'reader-shortcut', action });
  }
  private forwardShortcut(event: KeyboardEvent): void {
    // Key events do not bubble out of an iframe. Let the owning window's keymap
    // resolve the command, including an unbound or reassigned shortcut.
    const frame = this.frame;
    const owner = frame?.ownerDocument.defaultView;
    if (frame === null || owner == null) return;
    const { key, code, metaKey, ctrlKey, shiftKey, altKey, repeat } = event;
    const shortcut = new owner.KeyboardEvent('keydown', {
      key,
      code,
      ctrlKey,
      metaKey,
      shiftKey,
      altKey,
      repeat,
      bubbles: true,
      cancelable: true,
    });
    if (!frame.dispatchEvent(shortcut)) event.preventDefault();
  }
  private bindTaps(doc: Document, frame: HTMLIFrameElement, index?: number): void {
    const tap = new BookTap(doc, frame.ownerDocument.body.classList.contains('is-mobile'));
    doc.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const target = event.target as Element | null;
      if (index === undefined) {
        if (target !== this.renderer) return;
        if (this.marks.interacting) {
          this.marks.dismissEditor();
          return;
        }
      } else if (this.activateContent(event, doc, index, frame)) return;
      if (tap.accept(event)) this.pageTap(event, doc, frame, tap.source(event));
    });
  }
  private activateContent(
    event: MouseEvent,
    doc: Document,
    index: number,
    frame: HTMLIFrameElement,
  ): boolean {
    if (doc.getSelection()?.isCollapsed !== true) return true;
    const target = event.target as Element | null;
    const link = target?.closest('[data-book-href]');
    const href = link?.getAttribute('data-book-href');
    if (link != null && href != null) {
      event.preventDefault();
      this.perform(
        this.enqueue((renderer) => {
          const address = this.book.sections[index]?.resolveHref(href) ?? href;
          const to = this.destination({ coordinateSpace: 'text', section: index, address });
          this.rememberReference(link, index, to.index);
          const target = followReference(to, link, index, (from) => {
            this.perform(this.enqueue((view) => view.goTo(from)));
          });
          return renderer.goTo(target);
        }),
      );
      return true;
    }
    if (frame.contentDocument !== null && this.illustrations.open(target, frame.contentDocument)) {
      event.preventDefault();
      return true;
    }
    return target?.closest('a,button,input,textarea,select,[data-abyss-label]') != null;
  }
  private pageTap(
    event: MouseEvent,
    doc: Document,
    frame: HTMLIFrameElement,
    pointerType: string,
  ): void {
    const x = viewportX(event.clientX, doc, frame);
    const side =
      this.fixed || this.layout.scrolling !== 'continuous' ? pageSide(x, frame.clientWidth) : 0;
    if (side === 0 || pointerType === 'pen') {
      this.readingTaps.handle(event, frame.ownerDocument, pointerType);
      return;
    }
    this.readingTaps.cancel();
    this.perform(this.turn(this.book.dir === 'rtl' ? (-side as -1 | 1) : side));
  }
  private perform(task: Promise<void>): void {
    void task.catch((cause: unknown) => {
      this.emit({ type: 'reader-error', message: 'Could not open this passage.', cause });
    });
  }
  setScale(scale: ReaderScale): void {
    if (this.fixed) {
      this.renderer?.setAttribute('zoom', fixedZoom(scale));
      this.scale = typeof scale === 'number' ? scale : 1;
    } else {
      this.scale = typeof scale === 'number' ? Math.max(0.7, Math.min(2, scale)) : 1;
      this.format();
    }
    this.emit({ type: 'scale-change', scale: this.fixed ? scale : this.scale });
  }
  stepScale(direction: 1 | -1): void {
    this.setScale(
      Math.max(0.7, Math.min(this.fixed ? 5 : 2, Math.round(this.scale * 10 + direction) / 10)),
    );
  }
  setLayout(layout: ReaderLayout): void {
    this.layout = layout;
    this.format();
  }
  setReadingColors(appearance: ReadingAppearance): void {
    const colors = 'pageColors' in appearance ? appearance.pageColors : appearance;
    this.paper =
      colors === null
        ? defaultPaper
        : `html,body{background:${colors.background}!important;color:${colors.foreground}!important}` +
          `body :not(svg,svg *,img,picture,math,math *,button,[data-abyss-label]){color:${colors.foreground}!important;background-color:transparent!important}`;
    this.format();
  }
  private format(): void {
    const frame = this.frame,
      renderer = this.renderer;
    // Obsidian can detach the leaf while the last position is still being saved.
    // Its chapter documents are already gone when the final resize arrives.
    if (frame?.isConnected !== true || renderer === null || this.fixed) return;
    this.applyTypography(renderer, frame.clientWidth, fontBase(frame));
  }
  private applyTypography(renderer: BookRenderer, width: number, base: number): void {
    const metrics = typography(
      width,
      base,
      this.scale,
      this.layout.pages === 'facing' && this.layout.scrolling !== 'continuous',
    );
    const styles = `html,body{font-size:var(--book-size)!important;--book-size:${String(metrics.font)}px!important;line-height:1.55}${this.paper}body{overflow-wrap:anywhere} [data-book-href]{cursor:pointer;text-decoration:underline} ::highlight(book-search){background:#efaf3780}${noteStyles}`;
    if (styles !== this.appliedStyles) {
      // WebView defaults to sans-serif when the book has no usable font rule.
      renderer.setStyles?.([bookDefaults, styles]);
      this.appliedStyles = styles;
    }
    paginate(renderer, width, metrics, this.layout.scrolling === 'continuous');
  }
  search(query: string): void {
    void this.nav
      .search(query, (results) => {
        this.emit({ type: 'search-results', results });
        for (const { doc } of this.renderer?.getContents() ?? []) {
          const index = this.sections.get(doc);
          if (index !== undefined) this.paintSearch(doc, index);
        }
      })
      .catch((cause: unknown) => {
        this.emit({
          type: 'search-results',
          results: { query, complete: true, failed: true, hits: [] },
        });
        this.emit({ type: 'reader-error', message: 'Could not search this book.', cause });
      });
  }
  indicateLocation(location: DocumentLocation): void {
    this.clearArrival?.();
    if (location.coordinateSpace !== 'text') return;
    const doc = this.renderer
      ?.getContents()
      .find((entry) => this.sections.get(entry.doc) === location.section)?.doc;
    if (doc !== undefined) this.underlineHeading(location, doc);
  }
  private underlineHeading(location: TextLocation, doc: Document): void {
    const win = doc.defaultView;
    if (win === null || typeof win.Highlight !== 'function') return;
    const range = this.nav.bookOutline.arrival(location, doc);
    if (range === null) return;
    // Timers are disabled in sandboxed publication frames.
    const host = this.frame?.ownerDocument.defaultView;
    if (host == null) return;
    const registry = win.CSS.highlights;
    registry.set('book-arrival', new win.Highlight(range));
    const clear = (): void => {
      host.clearTimeout(timer);
      registry.delete('book-arrival');
      this.clearArrival = undefined;
    };
    const timer = host.setTimeout(clear, 2000);
    this.clearArrival = clear;
  }
  private paintSearch(doc: Document, index: number): void {
    const win = doc.defaultView;
    if (win !== null && typeof win.Highlight === 'function')
      win.CSS.highlights.set('book-search', new win.Highlight(...this.nav.ranges(doc, index)));
  }
  selectSearchHit(hit: SearchHit, query: string): Promise<void> {
    return this.enqueue((renderer) =>
      renderer.goTo(this.nav.match(hit, query, this.frame?.ownerDocument.defaultView)),
    );
  }
  focus(): void {
    this.frame?.focus();
  }
  async destroy(): Promise<void> {
    this.stopped = true;
    this.readingTaps.cancel();
    this.listeners.clear();
    this.nav.cancel();
    this.clearArrival?.();
    this.observer?.disconnect();
    this.illustrations.close();
    this.marks.destroy();
    this.renderer?.destroy();
    this.frame?.closest('.abyss-book-surface')?.remove();
    this.frame = null;
    this.renderer = null;
  }
}

function useHostKeymap(event: KeyboardEvent): boolean {
  return event.altKey || (event.shiftKey && event.key.toLowerCase() !== 'z');
}
function modified(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.isComposing
  );
}
function fixedZoom(scale: ReaderScale): string {
  if (typeof scale === 'number') return String(scale);
  return scale === 'page-width' ? 'fit-width' : 'fit-page';
}
const defaultPaper = 'html,body{background:#fff;color:#161616}';

function paginate(
  renderer: BookRenderer,
  width: number,
  { font, columns }: ReturnType<typeof typography>,
  continuous: boolean,
): void {
  // Foliate renders synchronously on writes to max-inline-size and flow.
  // Apply the other attributes first so that render sees the final layout.
  const count = setLayoutAttribute(renderer, 'max-column-count', String(columns));
  const margin = setLayoutAttribute(renderer, 'margin', width < 600 ? '16px' : '28px');
  const gap = setLayoutAttribute(renderer, 'gap', width < 600 ? '5%' : '6%');
  const size = setLayoutAttribute(renderer, 'max-inline-size', `${String(font * 36)}px`);
  const flow = setLayoutAttribute(renderer, 'flow', continuous ? 'scrolled' : 'paginated');
  if (!size && !flow && (count || margin || gap)) renderer.render?.();
}

function setLayoutAttribute(renderer: BookRenderer, name: string, value: string): boolean {
  if (renderer.getAttribute(name) === value) return false;
  renderer.setAttribute(name, value);
  return true;
}

function fontBase(frame: HTMLIFrameElement): number {
  const win = frame.ownerDocument.defaultView;
  const size = parseFloat(win?.getComputedStyle(frame).getPropertyValue('--font-text-size') ?? '');
  return Number.isFinite(size) ? size : 16;
}

function createBookFrame(host: HTMLElement): HTMLIFrameElement {
  const frame = host.ownerDocument.createElement('iframe');
  frame.setAttribute('data-document-viewport', '');
  frame.className = 'abyss-book-frame';
  frame.title = 'Book';
  const surface = host.ownerDocument.createElement('div');
  surface.className = 'abyss-book-surface';
  surface.append(frame);
  host.append(surface);
  return frame;
}
function frameStyles(doc: Document): void {
  const csp = doc.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content =
    "default-src 'none'; script-src 'none'; frame-src blob:; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; base-uri 'none'; form-action 'none'";
  doc.head.append(csp);
  const style = doc.createElement('style');
  style.textContent = `html,body{height:100%;margin:0;overflow:hidden}${illustrationStyles}`;
  doc.head.append(style);
}

const unitsPerRem = new Map([
  ['px', 16],
  ['pt', 12],
  ['pc', 1],
]);
function relativeFont(style: CSSStyleDeclaration): void {
  for (const property of ['font-size', 'line-height']) {
    const match = /^([0-9.]+)(px|pt|pc)$/iu.exec(style.getPropertyValue(property));
    if (match === null) continue;
    const base = unitsPerRem.get(match[2] ?? '') ?? 1;
    style.setProperty(
      property,
      `${String(Number(match[1]) / base)}rem`,
      style.getPropertyPriority(property),
    );
  }
}
function scaleRules(rules: CSSRuleList): void {
  for (const rule of Array.from(rules)) {
    if ('style' in rule && 'selectorText' in rule) relativeFont((rule as CSSStyleRule).style);
    else if ('cssRules' in rule) scaleRules((rule as CSSGroupingRule).cssRules);
  }
}
// Convert absolute publisher sizes once in the rendered document. Relative
// typography, the original XHTML and fixed-layout publications stay intact.
function scalePublicationText(doc: Document): void {
  for (const el of doc.body.querySelectorAll<HTMLElement>('[style]')) {
    if (el.namespaceURI === doc.body.namespaceURI) relativeFont(el.style);
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      scaleRules(sheet.cssRules);
    } catch (cause) {
      // A blocked external sheet need not prevent opening a local chapter.
      if ((cause as Error).name !== 'SecurityError') throw cause;
    }
  }
}
