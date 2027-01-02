import { Platform } from 'obsidian';
import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { asAnnotationId, type DocumentAnnotation } from '../../document-core/annotations.js';
import type { DocumentLocation, ViewportEvent } from '../../document-core/document.js';
import {
  beginPluginActivation,
  endPluginActivation,
  readerPerformanceSnapshot,
} from '../../reader-performance.js';
import type { PdfAnnotationCapabilities } from './pdf-annotation-capabilities.js';
import { extractAnnotations } from './pdf-annotations.js';
import type { PdfCommentEditor } from './pdf-comment-bridge.js';
import type { PdfRuntime } from './pdf-runtime.js';
import type { PdfSelectionObserver, PdfTextSelection } from './pdf-selection-observer.js';
import { PdfTextSearch } from './pdf-text-search.js';
import { createPdfDocumentViewport, PdfDocumentViewport } from './pdf-viewport.js';

type Listener = (event: unknown) => void;

interface FakePageView {
  pageColors?: object | null;
  readonly div: HTMLElement;
  draw: ReturnType<typeof vi.fn<() => Promise<void>>>;
  hasEditableAnnotations(): boolean;
  renderingState: 'FINISHED' | 'INITIAL' | 'RUNNING';
  reset: ReturnType<typeof vi.fn<() => void>>;
  readonly viewport: {
    convertToPdfPoint(x: number, y: number): readonly [number, number];
    readonly rawDims: {
      readonly pageHeight: number;
      readonly pageWidth: number;
      readonly pageX: number;
      readonly pageY: number;
    };
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      resolve();
    });
  });
}

function openAnnotationContext(target: Element): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    button: 2,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function schedulePointerSelection(host: HTMLElement, pageNumber = 1): void {
  if (!host.isConnected) document.body.append(host);
  const root = host.querySelector<HTMLElement>('.pdfViewerContainer');
  const page = host.querySelector<HTMLElement>(`[data-page-number="${String(pageNumber)}"]`);
  if (root === null || page === null) throw new Error('Expected a mounted PDF page.');
  const layer = page.createDiv({ cls: 'textLayer' });
  const text = document.createTextNode('Pending viewport selection');
  layer.append(text);
  root.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      button: 0,
      isPrimary: true,
      pointerId: 41,
      pointerType: 'mouse',
    }),
  );
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 7);
  Object.defineProperty(range, 'getBoundingClientRect', {
    configurable: true,
    value: () => DOMRect.fromRect({ height: 12, width: 80, x: 10, y: 20 }),
  });
  Object.defineProperty(range, 'getClientRects', {
    configurable: true,
    value: () => [DOMRect.fromRect({ height: 12, width: 80, x: 10, y: 20 })],
  });
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
  text.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      button: 0,
      isPrimary: true,
      pointerId: 41,
      pointerType: 'mouse',
    }),
  );
}

class FakeEventBus {
  readonly dispatched: Array<{ name: string; data: Record<string, unknown> }> = [];
  readonly listeners = new Map<string, Set<Listener>>();

  on(name: string, listener: Listener): void {
    const listeners = this.listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  off(name: string, listener: Listener): void {
    this.listeners.get(name)?.delete(listener);
  }

  dispatch(name: string, data: Record<string, unknown>): void {
    this.dispatched.push({ name, data });
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(data);
  }
}

interface TestPdfAnnotation {
  readonly annotationType: number;
  readonly id: string;
  readonly isEditable: boolean;
  readonly it?: string | undefined;
}

function pdf(pageCount = 700, annotations: readonly TestPdfAnnotation[] = []): PDFDocumentProxy {
  return {
    annotationStorage: { onResetModified: null, onSetModified: null },
    numPages: pageCount,
    getPage: vi.fn(async () => ({
      getAnnotations: vi.fn(async () => annotations),
      getTextContent: vi.fn(async () => ({
        items: [
          {
            str: 'needle in page text',
            hasEOL: false,
            dir: 'ltr',
            transform: [1, 0, 0, 1, 0, 0],
            width: 1,
            height: 1,
            fontName: 'test',
          },
        ],
        styles: {},
        lang: null,
      })),
    })),
    saveDocument: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
  } as unknown as PDFDocumentProxy;
}

type NativeTestEditor = {
  readonly color?: string | undefined;
  readonly editorType?: string | undefined;
  getData?(): {
    readonly color?: readonly number[] | undefined;
    readonly id?: string | undefined;
  };
  getNonHCMColor?(): ArrayLike<number> | null;
  readonly mode?: number | undefined;
  readonly uid?: string | undefined;
};

function annotationManager(
  selected: NativeTestEditor | null = null,
  nativeEditors: ReadonlyArray<readonly [string, NativeTestEditor]> = [],
) {
  const layers = Array.from({ length: 3 }, () => ({
    disableClick: vi.fn(),
    disableTextSelection: vi.fn(),
  }));
  const editors = new Map(nativeEditors);
  return {
    addCommands: vi.fn(),
    commentSelection: vi.fn(),
    delete: vi.fn(),
    disableUserSelect: vi.fn(),
    endCurrentEditing: vi.fn(),
    editors,
    firstSelectedEditor: selected ?? undefined,
    hasSelection: selected !== null,
    getEditor: vi.fn((id: string) => editors.get(id)),
    getLayer: vi.fn((pageIndex: number) => layers[pageIndex]),
    highlightSelection: vi.fn(),
    layers,
    redo: vi.fn(),
    setSelected: vi.fn(),
    unselectAll: vi.fn(),
    undo: vi.fn(),
    updateParams: vi.fn(),
  };
}

function nativeHighlight(uid: string, comment = ''): PdfCommentEditor {
  return {
    comment,
    editorType: 'highlight',
    getData: () => ({ color: [255, 212, 0], contentsObj: { str: comment } }),
    mode: 9,
    propertiesToUpdate: [],
    select: vi.fn(),
    uid,
  };
}

function writableHighlight(id: string): DocumentAnnotation {
  const available = { available: true } as const;
  return {
    anchor: {
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'point', point: { x: 10, y: 20 } },
      kind: 'fixed-page',
      pageIndex: 0,
    },
    author: '',
    capabilities: {
      color: available,
      comment: available,
      conversions: { highlight: available, underline: available },
      deletion: available,
      geometry: available,
      metadata: available,
    },
    color: '#ffd400',
    comment: '',
    createdAt: null,
    identity: { id: asAnnotationId(id), kind: 'stable' },
    links: [],
    modifiedAt: null,
    selectedText: null,
    tags: [],
    type: 'highlight',
  };
}

interface ViewerRuntimeOptions {
  readonly annotations?: readonly TestPdfAnnotation[];
  readonly findDelay?: number;
  readonly findState?: number;
  readonly layoutScaleChange?: { readonly presetValue?: string; readonly scale: number };
  readonly suppressFindState?: boolean;
}

function viewerRuntime(findOptions: ViewerRuntimeOptions = {}) {
  const state: {
    eventBus?: FakeEventBus;
    findController?: InstanceType<typeof FakeFindController>;
    linkService?: InstanceType<typeof FakeLinkService>;
    viewer?: InstanceType<typeof FakeViewer>;
  } = {};

  class EventBus extends FakeEventBus {
    constructor() {
      super();
      state.eventBus = this;
    }
  }

  class FakeLinkService {
    readonly documents: Array<PDFDocumentProxy | null> = [];
    readonly pages: Array<number | string> = [];
    readonly positions: Array<[number, number, number]> = [];
    viewer: FakeViewer | null = null;
    document: PDFDocumentProxy | null = null;

    constructor(readonly options: { eventBus: FakeEventBus }) {
      state.linkService = this;
    }

    setDocument(document: PDFDocumentProxy | null): void {
      this.documents.push(document);
      this.document = document;
    }

    setViewer(viewer: FakeViewer): void {
      this.viewer = viewer;
    }

    goToPage(page: number | string): void {
      this.pages.push(page);
      if (typeof page === 'number') this.page = page;
    }

    goToXY(page: number, x: number, y: number): void {
      this.positions.push([page, x, y]);
      this.page = page;
    }

    get pagesCount(): number {
      return this.document?.numPages ?? 0;
    }

    get page(): number {
      return this.viewer?.currentPageNumber ?? 1;
    }

    set page(pageNumber: number) {
      if (this.viewer !== null) this.viewer.currentPageNumber = pageNumber;
    }
  }

  class FakeFindController {
    readonly documents: Array<PDFDocumentProxy | null> = [];
    readonly selections: Array<{ matchIndex: number; pageIndex: number; query: string }> = [];
    readonly pageMatches: number[][] = [];
    selected = { pageIdx: -1, matchIdx: -1 };
    private pending: number | null = null;
    private matchIndex = -1;

    constructor(
      readonly options: { linkService: FakeLinkService; eventBus: FakeEventBus; delay?: number },
    ) {
      state.findController = this;
      options.eventBus.on('find', (event) => {
        this.onFind(event);
      });
    }

    setDocument(document: PDFDocumentProxy | null): void {
      this.documents.push(document);
    }

    private onFind(event: unknown): void {
      const data = event as Record<string, unknown>;
      const query = typeof data['query'] === 'string' ? data['query'] : '';
      if (data['type'] === '' || data['type'] === 'abyss-hit') {
        if (this.pending !== null) window.clearTimeout(this.pending);
        this.matchIndex = Number(data['matchIndex'] ?? 0);
      } else if (data['type'] === 'again')
        this.matchIndex += data['findPrevious'] === true ? -1 : 1;
      if (findOptions.suppressFindState === true) return;
      const selection = {
        matchIndex: this.matchIndex,
        pageIndex: Number(data['pageIndex'] ?? this.options.linkService.page - 1),
        query,
      };
      this.pending = window.setTimeout(() => {
        this.selected = { pageIdx: selection.pageIndex, matchIdx: selection.matchIndex };
        this.selections.push(selection);
        this.pageMatches[selection.pageIndex] ??= [0, 3, 10];
        this.options.eventBus.dispatch('updatefindcontrolstate', {
          source: this,
          state: findOptions.findState ?? 0,
          previous: false,
          entireWord: false,
          matchesCount: { current: selection.matchIndex + 1, total: 10 },
          rawQuery: query,
        });
      }, findOptions.findDelay ?? 0);
    }
  }

  class FakeViewer {
    readonly cleanup = vi.fn();
    readonly focus = vi.fn();
    readonly destinations = vi.fn();
    scrollPageIntoView(request: { pageNumber: number; destArray: unknown[] }): void {
      this.destinations(request);
    }
    readonly update = vi.fn();
    readonly documents: Array<PDFDocumentProxy | null> = [];
    readonly findDocumentsBeforeViewerOwnership: Array<Array<PDFDocumentProxy | null>> = [];
    readonly refresh = vi.fn();
    readonly pageViews: FakePageView[] = [];
    readonly annotationEditorRequests: Array<Record<string, unknown>> = [];
    annotationEditorRequestHook:
      ((request: number | { readonly editId?: string; readonly mode: number }) => void) | null =
      null;
    currentPageNumber = 1;
    currentScale = 1;
    currentScaleValue = 'auto';
    pagesRotation = 0;
    pageColors: object | null;
    private currentAnnotationEditorMode: number;
    private currentScrollMode = 0;
    private currentSpreadMode = 0;

    constructor(
      readonly options: {
        container: HTMLDivElement;
        viewer: HTMLDivElement;
        eventBus: FakeEventBus;
        linkService: FakeLinkService;
        findController: FakeFindController;
        textLayerMode: number;
        annotationMode: number;
        annotationEditorMode: number;
        annotationEditorHighlightColors?: string;
        enablePermissions: boolean;
        supportsPinchToZoom: boolean;
        maxCanvasPixels: number;
        pageColors?: object;
        commentManager?: unknown;
      },
    ) {
      this.pageColors = options.pageColors ?? null;
      this.currentAnnotationEditorMode = options.annotationEditorMode;
      state.viewer = this;
    }

    get annotationEditorMode(): number {
      return this.currentAnnotationEditorMode;
    }

    set annotationEditorMode(
      request: number | { readonly editId?: string; readonly mode: number },
    ) {
      const mode = typeof request === 'number' ? request : request.mode;
      this.annotationEditorRequests.push(
        typeof request === 'number' ? { mode: request } : { ...request },
      );
      this.currentAnnotationEditorMode = mode;
      this.annotationEditorRequestHook?.(request);
      this.options.eventBus.dispatch('annotationeditormodechanged', { source: this, mode });
    }

    get scrollMode(): number {
      return this.currentScrollMode;
    }

    set scrollMode(mode: number) {
      if (this.currentScrollMode === mode) return;
      this.currentScrollMode = mode;
      this.dispatchLayoutScaleChange();
    }

    get spreadMode(): number {
      return this.currentSpreadMode;
    }

    set spreadMode(mode: number) {
      if (this.currentSpreadMode === mode) return;
      this.currentSpreadMode = mode;
      this.dispatchLayoutScaleChange();
    }

    setDocument(pdfDocument: PDFDocumentProxy | null): void {
      this.findDocumentsBeforeViewerOwnership.push([...this.options.findController.documents]);
      this.documents.push(pdfDocument);
      this.options.viewer.replaceChildren();
      this.pageViews.length = 0;
      if (pdfDocument === null) {
        (this.options.commentManager as { destroy?(): void } | undefined)?.destroy?.();
        this.currentPageNumber = 1;
        this.currentScale = 1;
        this.currentScaleValue = 'auto';
        this.currentScrollMode = 0;
        this.currentSpreadMode = 0;
        this.options.findController.setDocument(null);
        return;
      }
      for (let pageNumber = 1; pageNumber <= Math.min(3, pdfDocument.numPages); pageNumber += 1) {
        const page = createDiv();
        page.className = 'page';
        page.dataset['pageNumber'] = String(pageNumber);
        this.options.viewer.append(page);
        const pageView: FakePageView = {
          div: page,
          draw: vi.fn(async () => {
            pageView.renderingState = 'RUNNING';
          }),
          hasEditableAnnotations: () => true,
          renderingState: 'FINISHED',
          reset: vi.fn(() => {
            pageView.renderingState = 'INITIAL';
            page.replaceChildren();
          }),
          viewport: {
            convertToPdfPoint: (x, y) => [x / 2, 500 - y / 2],
            rawDims: { pageHeight: 500, pageWidth: 300, pageX: 0, pageY: 0 },
          },
        };
        this.pageViews.push(pageView);
      }
      this.options.findController.setDocument(pdfDocument);
    }

    getPageView(pageIndex: number) {
      return this.pageViews[pageIndex];
    }

    private dispatchLayoutScaleChange(): void {
      const event = findOptions.layoutScaleChange;
      if (event === undefined || this.documents[this.documents.length - 1] === null) return;
      this.currentScale = event.scale;
      this.currentScaleValue = event.presetValue ?? String(event.scale);
      this.options.eventBus.dispatch('scalechanging', {
        scale: event.scale,
        presetValue: event.presetValue,
      });
    }
  }

  const module = {
    EventBus,
    FindState: { FOUND: 0, NOT_FOUND: 1, PENDING: 3, WRAPPED: 2 },
    PDFLinkService: FakeLinkService,
    PDFFindController: FakeFindController,
    PDFViewer: FakeViewer,
    ScrollMode: { UNKNOWN: -1, VERTICAL: 0, HORIZONTAL: 1, WRAPPED: 2, PAGE: 3 },
    SpreadMode: { UNKNOWN: -1, NONE: 0, ODD: 1, EVEN: 2 },
  } as unknown as PdfRuntime['pdfjsViewer'];
  return { module, state };
}

async function mountedViewport(pageCount = 700, options: ViewerRuntimeOptions = {}) {
  const documentProxy = pdf(pageCount, options.annotations);
  const runtime = viewerRuntime(options);
  const search = new PdfTextSearch(documentProxy);
  const viewport = new PdfDocumentViewport(documentProxy, runtime.module, search, {
    annotationCapabilities: {
      editing: {} as never,
      readOnlyReason: null,
      types: {} as never,
    } satisfies PdfAnnotationCapabilities,
    sourcePath: 'Books/Guide.pdf',
  });
  const host = createDiv();
  host.setCssProps({ '--background-primary': '#fafafa', '--text-normal': '#202020' });
  await viewport.mount(host);
  return { documentProxy, host, runtime, search, viewport };
}

async function readingViewport() {
  const fixture = await mountedViewport(3);
  const { eventBus, viewer, linkService } = fixture.runtime.state;
  const view = viewer?.getPageView(1);
  if (
    eventBus === undefined ||
    viewer === undefined ||
    linkService === undefined ||
    view === undefined
  )
    throw new Error('Expected PDF components.');
  document.body.append(fixture.host);
  onTestFinished(async () => {
    await fixture.viewport.destroy();
    fixture.host.remove();
  });
  const root = viewer.options.container;
  vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(800);
  // PDF.js reports the content origin including the page border. The current
  // page can be the more visible third page while the second is still on top.
  const first = { id: 2, x: 0, y: 1027, view };
  Object.assign(viewer, { _getVisiblePages: () => ({ first, views: [{ id: 3 }, first] }) });
  const page: FakePageView & { pdfPage: object | null } = Object.assign(view, {
    pdfPage: {},
    setPdfPage(loaded: object) {
      page.pdfPage = loaded;
    },
  });
  const geometry = Object.assign(view.viewport, {
    scale: 2,
    height: 1200,
    rawDims: { pageHeight: 800, pageWidth: 600, pageX: 10, pageY: 20 },
    // Rotation 90, crop [10, 20, 610, 820].
    convertToPdfPoint(x: number, y: number) {
      return [10 + y / this.scale, 20 + x / this.scale] as const;
    },
  });
  return { ...fixture, eventBus, viewer, linkService, root, first, page, geometry };
}

function touch(
  target: HTMLElement,
  type: string,
  ...points: Array<[number, number, HTMLElement?]>
): Event {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    touches: points.map(([clientX, clientY, node], identifier) => ({
      identifier,
      clientX,
      clientY,
      target: node ?? target,
    })),
  });
  target.dispatchEvent(event);
  return event;
}

async function pinchViewport() {
  const fixture = await readingViewport();
  const { eventBus, viewer } = fixture;
  const updateScale = vi.fn(({ scaleFactor }: { scaleFactor: number }) => {
    viewer.currentScale = Math.round(viewer.currentScale * scaleFactor * 100) / 100;
    eventBus.dispatch('scalechanging', { scale: viewer.currentScale });
  });
  Object.assign(viewer, { updateScale });
  eventBus.dispatch('pagesinit', {});
  return { ...fixture, updateScale };
}

function mountAnnotationIds(host: HTMLElement, pageNumber: number, ids: readonly string[]): void {
  const page = host.querySelector<HTMLElement>(`[data-page-number="${String(pageNumber)}"]`);
  if (page === null) throw new Error(`Expected page ${String(pageNumber)}.`);
  page.querySelector('.annotationLayer')?.remove();
  const layer = page.createDiv({ cls: 'annotationLayer' });
  for (const id of ids) {
    const annotation = layer.createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = id;
    vi.spyOn(annotation, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(pageNumber * 10, 20, 30, 8),
    );
  }
}

function dispatchAnnotationLayer(
  runtime: ReturnType<typeof viewerRuntime>,
  pageNumber: number,
  source?: unknown,
): void {
  const eventBus = runtime.state.eventBus;
  const viewer = runtime.state.viewer;
  if (eventBus === undefined || viewer === undefined)
    throw new Error('Expected mounted PDF state.');
  eventBus.dispatch('annotationlayerrendered', {
    source: source ?? viewer.getPageView(pageNumber - 1),
    pageNumber,
  });
}

async function annotationBarrierFixture(
  pageIds: ReadonlyArray<readonly string[]>,
  deleted = new Set<string>(),
): Promise<{
  readonly eventBus: NonNullable<ReturnType<typeof viewerRuntime>['state']['eventBus']>;
  readonly events: ViewportEvent[];
  readonly host: HTMLElement;
  readonly runtime: ReturnType<typeof viewerRuntime>;
  readonly viewer: NonNullable<ReturnType<typeof viewerRuntime>['state']['viewer']>;
  readonly viewport: PdfDocumentViewport;
}> {
  const { host, runtime, viewport } = await mountedViewport(pageIds.length);
  const eventBus = runtime.state.eventBus;
  const viewer = runtime.state.viewer;
  if (eventBus === undefined || viewer === undefined)
    throw new Error('Expected mounted PDF state.');
  eventBus.dispatch('annotationeditoruimanager', {
    source: viewer,
    uiManager: {
      ...annotationManager(),
      isDeletedAnnotationElement: (id: string) => deleted.has(id),
    },
  });
  pageIds.forEach((ids, pageIndex) => {
    mountAnnotationIds(host, pageIndex + 1, ids);
    dispatchAnnotationLayer(runtime, pageIndex + 1);
  });
  const events: ViewportEvent[] = [];
  viewport.onEvent((event) => events.push(event));
  return { eventBus, events, host, runtime, viewer, viewport };
}

describe('PdfDocumentViewport', () => {
  it('lends only the live PDF to search previews without loading any page', async () => {
    const { host, viewport, documentProxy } = await mountedViewport(2);
    const root = host.querySelector('[data-document-viewport]');
    if (root === null) throw new Error('Expected the PDF viewport.');
    const getPage = vi.spyOn(documentProxy, 'getPage');
    const receive = vi.fn();
    const borrow = () =>
      root.dispatchEvent(new CustomEvent('hybrid-search:borrow-pdf-v1', { detail: receive }));
    borrow();
    expect(receive).toHaveBeenCalledExactlyOnceWith(documentProxy);
    expect(getPage).not.toHaveBeenCalled();
    const closing = viewport.destroy();
    borrow();
    await closing;
    borrow();
    expect(receive).toHaveBeenCalledOnce();
  });

  it('zooms around the previous pinch midpoint inside an offset pane and follows both fingers', async () => {
    const { viewport, root, page, viewer, updateScale } = await pinchViewport();
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 120, 800, 600));
    vi.spyOn(root, 'offsetLeft', 'get').mockReturnValue(5);
    vi.spyOn(root, 'offsetTop', 'get').mockReturnValue(8);
    const layer = page.div.createDiv({ cls: 'textLayer' });

    expect(touch(layer, 'touchstart', [140, 180]).defaultPrevented).toBe(false);
    expect(touch(layer, 'touchmove', [140, 190]).defaultPrevented).toBe(false);
    expect(touch(layer, 'touchstart', [140, 190], [240, 190]).defaultPrevented).toBe(true);
    expect(touch(layer, 'touchmove', [100, 210], [300, 210]).defaultPrevented).toBe(true);
    expect(updateScale).toHaveBeenCalledWith(
      expect.objectContaining({ origin: [115, 78], pan: [10, 20], scaleFactor: 2 }),
    );
    expect(events).toContainEqual({ type: 'scale-change', scale: 2 });
    touch(layer, 'touchmove', [200, 185], [200, 235]);
    expect(events).toContainEqual({ type: 'scale-change', scale: 0.5 });
    touch(layer, 'touchend', [200, 185]);
    expect(touch(layer, 'touchmove', [200, 175]).defaultPrevented).toBe(false);
    viewport.stepScale(1);
    expect(viewer.currentScale).toBeCloseTo(0.6);
  });

  it('keeps a native pinch on its original canvas while PDF.js repaints', async () => {
    const { page, viewer, updateScale } = await pinchViewport();
    const canvas = page.div.createEl('canvas');
    touch(canvas, 'touchstart', [10, 10], [210, 10]);
    touch(canvas, 'touchmove', [10, 10], [190, 10]);
    expect(updateScale).toHaveBeenCalledTimes(1);
    canvas.replaceWith(page.div.ownerDocument.createElement('canvas'));
    expect(touch(canvas, 'touchmove', [10, 10], [110, 10]).defaultPrevented).toBe(true);
    expect(viewer.currentScale).toBe(0.5);
    touch(canvas, 'touchend');
    expect(touch(canvas, 'touchmove', [10, 10], [90, 10]).defaultPrevented).toBe(false);
  });

  it('lets a pinch reverse immediately at either zoom limit', async () => {
    const { viewport, root, viewer } = await pinchViewport();
    viewport.setScale(20);
    touch(root, 'touchstart', [30, 50], [130, 50]);
    touch(root, 'touchmove', [30, 50], [230, 50]);
    expect(viewer.currentScale).toBe(25);
    touch(root, 'touchmove', [30, 50], [190, 50]);
    expect(viewer.currentScale).toBe(20);
    touch(root, 'touchend');

    viewport.setScale(0.2);
    touch(root, 'touchstart', [30, 50], [330, 50]);
    touch(root, 'touchmove', [30, 50], [130, 50]);
    expect(viewer.currentScale).toBeCloseTo(0.1);
    touch(root, 'touchmove', [30, 50], [180, 50]);
    expect(viewer.currentScale).toBeCloseTo(0.15);
  });

  it('keeps fit mode on a two-finger pan and accumulates small pinch steps at low zoom', async () => {
    const { root, viewer, updateScale } = await pinchViewport();
    const panBy = vi.fn();
    Object.assign(viewer, { panBy, currentScale: 0.2 });
    touch(root, 'touchstart', [10, 50], [210, 50]);
    touch(root, 'touchmove', [15, 60], [215, 60]);
    expect(updateScale).not.toHaveBeenCalled();
    expect(panBy).toHaveBeenCalledWith(5, 10);
    touch(root, 'touchmove', [14, 60], [216, 60]);
    expect(panBy).toHaveBeenCalledOnce();
    for (let distance = 202; distance <= 220; distance += 2)
      touch(root, 'touchmove', [15, 60], [15 + distance, 60]);
    expect(viewer.currentScale).toBeCloseTo(0.22);
  });

  it('leaves pinch gestures to native editors, drawing tools and touches outside the PDF', async () => {
    const { root, page, host, updateScale } = await pinchViewport();
    const editor = page.div.createDiv({ cls: 'annotationEditorLayer' }).createDiv({
      cls: 'inkEditor selectedEditor',
    });
    const field = page.div.createEl('input');
    for (const other of [editor, field, host]) {
      expect(touch(page.div, 'touchstart', [10, 10, other], [90, 10]).defaultPrevented).toBe(false);
      expect(touch(page.div, 'touchmove', [10, 10, other], [170, 10]).defaultPrevented).toBe(false);
      touch(page.div, 'touchend');
    }
    for (const attribute of ['data-inking', 'data-drawing-markup']) {
      root.toggleAttribute(attribute, true);
      expect(touch(root, 'touchstart', [10, 10], [90, 10]).defaultPrevented).toBe(false);
      root.removeAttribute(attribute);
    }
    expect(updateScale).not.toHaveBeenCalled();
  });

  it('does not pinch uninitialized pages or take over a cancelled touchstart', async () => {
    const { page, eventBus } = await readingViewport();
    expect(touch(page.div, 'touchstart', [10, 10], [90, 10]).defaultPrevented).toBe(false);
    eventBus.dispatch('pagesinit', {});
    page.div.addEventListener(
      'touchstart',
      (event) => {
        event.preventDefault();
      },
      { once: true },
    );
    touch(page.div, 'touchstart', [10, 10], [90, 10]);
    expect(touch(page.div, 'touchmove', [10, 10], [170, 10]).defaultPrevented).toBe(false);
    expect(touch(page.div, 'touchstart', [10, 10], [10, 10]).defaultPrevented).toBe(false);
  });

  it('ends a pinch on cancellation, an extra finger, window blur or viewport destruction', async () => {
    const { viewport, root, updateScale } = await pinchViewport();
    const start = () => touch(root, 'touchstart', [10, 10], [90, 10]).defaultPrevented;
    const move = () => touch(root, 'touchmove', [10, 10], [170, 10]).defaultPrevented;
    expect(start()).toBe(true);
    touch(root, 'touchcancel');
    expect(move()).toBe(false);
    expect(start()).toBe(true);
    touch(root, 'touchmove', [10, 10], [90, 10], [110, 10]);
    expect(move()).toBe(false);
    expect(start()).toBe(true);
    root.win.dispatchEvent(new Event('blur'));
    expect(move()).toBe(false);
    expect(start()).toBe(true);
    await viewport.destroy();
    expect(move()).toBe(false);
    expect(start()).toBe(false);
    expect(updateScale).not.toHaveBeenCalled();
  });

  it('uses the PDF.js mobile canvas budget and native text selection on phones', async () => {
    const mobile = Platform.isMobile;
    Platform.isMobile = true;
    try {
      const { runtime, viewport } = await mountedViewport();
      const options = runtime.state.viewer?.options;
      expect(options).toMatchObject({
        textLayerMode: 1,
        enableSelectionRendering: false,
        removePageBorders: true,
      });
      expect(options?.maxCanvasPixels).toBeUndefined();
      await viewport.destroy();
    } finally {
      Object.assign(Platform, { isMobile: mobile });
    }
  });

  it('does not remeasure neighbouring marks when a new page enters the render buffer', async () => {
    const { host, runtime, viewport, events } = await annotationBarrierFixture([['first'], []]);
    const old = host.querySelector<HTMLElement>('[data-annotation-id="first"]');
    if (old === null) throw new Error('Missing first mark');
    const measure = vi.spyOn(old, 'getBoundingClientRect').mockClear();
    mountAnnotationIds(host, 2, ['second']);
    dispatchAnnotationLayer(runtime, 2);
    expect(measure).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      type: 'annotation-snapshot',
      annotations: [expect.objectContaining({ nativeId: 'second' })],
    });
    await viewport.destroy();
  });

  it('shares page and node measurements within a snapshot and refreshes them on the next', async () => {
    const { host, runtime, viewport } = await annotationBarrierFixture([['first', 'second']]);
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Missing test page');
    const pageBounds = vi
      .spyOn(page, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 600, 800));
    const nodes = Array.from(page.querySelectorAll<HTMLElement>('[data-annotation-id]'));
    expect(nodes).toHaveLength(2);
    const reads = nodes.map((node) => {
      node.dataset['comment'] = 'note';
      return vi
        .spyOn(node, 'getBoundingClientRect')
        .mockClear()
        .mockReturnValue(new DOMRect(25, 70, 95, 20));
    });
    try {
      dispatchAnnotationLayer(runtime, 1);
      expect(pageBounds).toHaveBeenCalledOnce();
      for (const read of reads) expect(read).toHaveBeenCalledOnce();
      pageBounds.mockReturnValue(new DOMRect(60, 0, 600, 800));
      dispatchAnnotationLayer(runtime, 1);
      expect(pageBounds).toHaveBeenCalledTimes(2);
      const icon = page.querySelector<HTMLElement>('.abyss-pdf-comment-indicator');
      expect(icon?.style.getPropertyValue('--abyss-comment-x')).toBe('10%');
    } finally {
      await viewport.destroy();
    }
  });

  it('leaves native PDF sticky note icons free of duplicate comment badges', async () => {
    const { host, runtime, viewport } = await annotationBarrierFixture([['note']]);
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    const note = host.querySelector<HTMLElement>('[data-annotation-id="note"]');
    if (page === null || note === null) throw new Error('Missing note');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 800));
    note.className = 'textAnnotation';
    note.dataset['comment'] = 'Native note';
    dispatchAnnotationLayer(runtime, 1);
    expect(page.querySelector('.abyss-pdf-comment-indicator')).toBeNull();
    await viewport.destroy();
  });

  it('keeps the second page marker while its annotation layer awaits repaint', async () => {
    const { host, runtime, viewport } = await annotationBarrierFixture([['first'], ['note']]);
    const page = host.querySelector<HTMLElement>('[data-page-number="2"]');
    const note = host.querySelector<HTMLElement>('[data-annotation-id="note"]');
    if (page === null || note === null) throw new Error('Missing second page annotation');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 800));
    const bounds = vi.spyOn(note, 'getBoundingClientRect');
    note.dataset['comment'] = 'note';
    dispatchAnnotationLayer(runtime, 2);
    const icon = page.querySelector('.abyss-pdf-comment-indicator');
    expect(icon).not.toBeNull();
    bounds.mockReturnValue(new DOMRect());
    dispatchAnnotationLayer(runtime, 1);
    expect(page.querySelector('.abyss-pdf-comment-indicator')).toBe(icon);
    bounds.mockReturnValue(new DOMRect(20, 10, 100, 8));
    dispatchAnnotationLayer(runtime, 2);
    expect(page.querySelector('.abyss-pdf-comment-indicator')).toBe(icon);
    bounds.mockReturnValue(new DOMRect());
    note.dataset['comment'] = '';
    dispatchAnnotationLayer(runtime, 1);
    expect(page.querySelector('.abyss-pdf-comment-indicator')).toBeNull();
    await viewport.destroy();
  });

  it('prefers live comments over stale originals regardless of layer order', async () => {
    const { host, runtime, eventBus, viewer, viewport } = await annotationBarrierFixture([
      ['note'],
    ]);
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    const original = host.querySelector<HTMLElement>('[data-annotation-id="note"]');
    if (page === null || original === null) throw new Error('Missing test annotation');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 800));
    const layer = page.createDiv({ cls: 'annotationEditorLayer' });
    const editor = layer.createDiv({ cls: 'highlightEditor' });
    editor.id = 'local';
    vi.spyOn(editor, 'getBoundingClientRect').mockReturnValue(new DOMRect(25, 70, 95, 20));
    const live = { hasComment: true, mode: 9, uid: 'note', editorType: 'highlight' };
    const uiManager = annotationManager(null, [['local', live]]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const icons = () => page.querySelectorAll<HTMLElement>('.abyss-pdf-comment-indicator');
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(1);
    expect(icons()[0]?.style.getPropertyValue('--abyss-comment-x')).toBe('20%');
    page.prepend(layer);
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(1);
    live.hasComment = false;
    original.dataset['comment'] = 'old comment';
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(0);
    live.hasComment = true;
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(1);
    await viewport.destroy();
    expect(icons()).toHaveLength(0);
  });

  it('marks saved comments once, skipping labels, blank text and deleted annotations', async () => {
    const deleted = new Set<string>();
    const { host, runtime, viewer, viewport } = await annotationBarrierFixture(
      [['note', 'label', 'blank']],
      deleted,
    );
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    const original = host.querySelector<HTMLElement>('[data-annotation-id="note"]');
    if (page === null || original === null) throw new Error('Missing test annotation');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 800));
    const view = viewer.getPageView(0);
    if (view === undefined) throw new Error('Missing test page');
    Object.assign(view, {
      annotationLayer: {
        abyssAnnotations: [
          { id: 'note', annotationType: 9, contentsObj: { str: 'привет!' } },
          { id: 'label', annotationType: 3, contentsObj: { str: 'label' } },
          { id: 'blank', annotationType: 15, contentsObj: { str: '  ' } },
        ],
      },
    });
    const icons = () => page.querySelectorAll('.abyss-pdf-comment-indicator');
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(1);
    const icon = icons()[0];
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()[0]).toBe(icon);
    original.dataset['comment'] = ' ';
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(0);
    delete original.dataset['comment'];
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(1);
    deleted.add('note');
    dispatchAnnotationLayer(runtime, 1);
    expect(icons()).toHaveLength(0);
    await viewport.destroy();
  });
  it('converts every selection client rectangle through its rendered page viewport', async () => {
    const { host, viewport } = await mountedViewport(3);
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Expected a rendered page.');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 200,
      right: 700,
      bottom: 1000,
      width: 600,
      height: 800,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    const selection = {
      token: 'selection-geometry',
      text: 'Two lines',
      pageIndex: 0,
      clientRect: { left: 110, top: 220, right: 160, bottom: 280, width: 50, height: 60 },
      clientRects: [
        { left: 110, top: 220, right: 150, bottom: 240, width: 40, height: 20 },
        { left: 120, top: 250, right: 160, bottom: 280, width: 40, height: 30 },
      ],
      input: 'pointer',
    } satisfies PdfTextSelection;

    expect(viewport.projectSelectionRects(selection)).toEqual([
      { x: 5, y: 10, width: 20, height: 10 },
      { x: 10, y: 25, width: 20, height: 15 },
    ]);
    expect(viewport.projectSelectionRects({ ...selection, clientRects: [] })).toEqual([
      { x: 5, y: 10, width: 25, height: 30 },
    ]);
  });

  it('matches extracted top-left geometry across scale, rotation, crop origin, and page border', async () => {
    const { host, runtime, viewport } = await mountedViewport(3);
    const viewer = runtime.state.viewer;
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null || viewer === undefined) throw new Error('Expected a rendered page.');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 200,
      right: 1704,
      bottom: 1406,
      width: 1604,
      height: 1206,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    vi.spyOn(page, 'clientLeft', 'get').mockReturnValue(4);
    vi.spyOn(page, 'clientTop', 'get').mockReturnValue(6);
    const pageView = viewer.getPageView(0);
    if (pageView === undefined) throw new Error('Expected a rendered page view.');
    Object.assign(pageView.viewport, {
      // Inverse of PDF.js's scale=2, rotation=90 transform for [10, 20, 610, 820].
      convertToPdfPoint: (x: number, y: number) => [(y + 20) / 2, (x + 40) / 2],
      rawDims: { pageHeight: 800, pageWidth: 600, pageX: 10, pageY: 20 },
    });
    const extracted: DocumentAnnotation[] = [];
    await extractAnnotations(
      {
        numPages: 1,
        getPage: async () => ({
          getAnnotations: async () => [
            { annotationType: 3, id: 'geometry-match', rect: [30, 700, 80, 740] },
          ],
          view: [10, 20, 610, 820],
        }),
      },
      new AbortController().signal,
      (batch) => extracted.push(...batch),
    );
    const annotation = extracted[0];
    if (annotation?.anchor.kind !== 'fixed-page') throw new Error('Expected a fixed-page row.');
    const geometry = annotation.anchor.geometry;
    if (geometry.kind !== 'rectangle') throw new Error('Expected rectangle geometry.');
    const selection = {
      token: 'rotated-crop-geometry',
      text: 'Rotated crop',
      pageIndex: 0,
      clientRect: {
        left: 1464,
        top: 246,
        right: 1544,
        bottom: 346,
        width: 80,
        height: 100,
      },
      clientRects: [{ left: 1464, top: 246, right: 1544, bottom: 346, width: 80, height: 100 }],
      input: 'pointer',
    } satisfies PdfTextSelection;

    expect(viewport.projectSelectionRects(selection)).toEqual([geometry.rectangle]);
  });

  it('emits a normalized mounted-editor upsert by the next animation frame', async () => {
    const { host, runtime, viewport } = await mountedViewport(3);
    const eventBus = runtime.state.eventBus;
    const viewer = runtime.state.viewer;
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected mounted PDF state.');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 200,
      right: 700,
      bottom: 1000,
      width: 600,
      height: 800,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    const native = page
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor' });
    native.id = 'internal-created';
    native.dataset['color'] = '#ffd400';
    native.dataset['comment'] = 'Editor comment';
    native.dataset['selectedText'] = 'Editor text';
    native.dataset['tags'] = '["review"]';
    native.dataset['links'] = '["Notes/Review"]';
    vi.spyOn(native, 'getBoundingClientRect').mockReturnValue({
      left: 110,
      top: 220,
      right: 150,
      bottom: 240,
      width: 40,
      height: 20,
      x: 110,
      y: 220,
      toJSON: () => ({}),
    });
    const uiManager = annotationManager(null, [
      [
        'internal-created',
        {
          color: '#ffffff',
          editorType: 'highlight',
          getNonHCMColor: () => [255, 212, 0] as const,
          mode: 9,
          uid: 'native-created',
        },
      ],
    ]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));

    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    expect(events).toContainEqual({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'native-created',
          runtimeId: 'internal-created',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 5, y: 10, width: 20, height: 10 }],
          selectedText: 'Editor text',
          color: '#ffd400',
          comment: 'Editor comment',
          tags: ['review'],
          links: ['Notes/Review'],
          writable: true,
        },
      },
    });

    events.length = 0;
    native.remove();
    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    expect(events).toContainEqual({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'native-created' },
    });
  });

  it('uses native annotation color without DOM color in forced colors mode', async () => {
    const { host, runtime, viewport } = await mountedViewport(1);
    const eventBus = runtime.state.eventBus;
    const viewer = runtime.state.viewer;
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected mounted PDF state.');
    const nativeNode = page
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor' });
    nativeNode.id = 'internal-forced-colors';
    vi.spyOn(nativeNode, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 30, 8));
    const native = {
      color: '#ffffff',
      editorType: 'highlight',
      getData: () => ({ color: [1, 2, 3], id: '365R' }),
      getNonHCMColor: () => [255, 212, 0] as const,
      mode: 9,
      uid: 'internal-forced-colors',
    };
    const uiManager = annotationManager(null, [['internal-forced-colors', native]]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));

    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    const change = events.find(
      (event) => event.type === 'annotation-change' && event.change.operation === 'upsert',
    );
    expect(change).toMatchObject({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          color: '#ffd400',
          nativeId: '365R',
          runtimeId: 'internal-forced-colors',
          writable: true,
        },
      },
    });
  });

  it('uses DOM color only for readonly imported annotations', async () => {
    const { host, runtime, viewport } = await mountedViewport(1);
    const eventBus = runtime.state.eventBus;
    const viewer = runtime.state.viewer;
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected mounted PDF state.');
    const editorNode = page
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor' });
    editorNode.id = 'native-color-unknown';
    editorNode.dataset['color'] = '#123456';
    vi.spyOn(editorNode, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 30, 8));
    const importedNode = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    importedNode.dataset['annotationId'] = 'imported-color';
    importedNode.dataset['color'] = '#abcdef';
    vi.spyOn(importedNode, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 30, 8));
    const uiManager = annotationManager(null, [
      ['native-color-unknown', { editorType: 'highlight', mode: 9, uid: 'native-color-unknown' }],
    ]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));

    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    const annotations = events.flatMap((event) =>
      event.type === 'annotation-change' && event.change.operation === 'upsert'
        ? [event.change.annotation]
        : [],
    );
    const imported = annotations.find(({ nativeId }) => nativeId === 'imported-color');
    expect(imported).toMatchObject({ color: '#abcdef' });
    expect(imported).not.toHaveProperty('writable');
    const native = annotations.find(({ nativeId }) => nativeId === 'native-color-unknown');
    expect(native).toMatchObject({ writable: true });
    expect(native).not.toHaveProperty('color');
  });

  it('omits unknown mounted facts and structural annotation-layer objects', async () => {
    const { host, runtime, viewport } = await mountedViewport(1);
    const eventBus = runtime.state.eventBus;
    const viewer = runtime.state.viewer;
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected mounted PDF state.');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 200,
      right: 700,
      bottom: 1000,
      width: 600,
      height: 800,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    const layer = page.createDiv({ cls: 'annotationLayer' });
    const highlight = layer.createDiv({ cls: 'highlightAnnotation' });
    highlight.dataset['annotationId'] = 'imported-highlight';
    vi.spyOn(highlight, 'getBoundingClientRect').mockReturnValue({
      left: 110,
      top: 220,
      right: 150,
      bottom: 240,
      width: 40,
      height: 20,
      x: 110,
      y: 220,
      toJSON: () => ({}),
    });
    const link = layer.createDiv({ cls: 'linkAnnotation' });
    link.dataset['annotationId'] = 'structural-link';
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));

    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    expect(events).toContainEqual({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'imported-highlight',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 5, y: 10, width: 20, height: 10 }],
          tags: [],
          links: [],
        },
      },
    });
    expect(
      events.some(
        (event) =>
          event.type === 'annotation-change' &&
          event.change.operation === 'upsert' &&
          event.change.annotation.nativeId === 'structural-link',
      ),
    ).toBe(false);
  });

  it('normalizes imported read-only subtype text, inline color, and compact metadata', async () => {
    const { host, runtime, viewport } = await mountedViewport(1);
    const eventBus = runtime.state.eventBus;
    const viewer = runtime.state.viewer;
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected mounted PDF state.');
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 200,
      right: 700,
      bottom: 1000,
      width: 600,
      height: 800,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    const imported = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'underlineAnnotation', text: 'Imported underline' });
    imported.dataset['annotationId'] = 'imported-underline';
    imported.dataset['tags'] = 'review, follow-up';
    imported.dataset['links'] = 'Notes/One, Notes/Two';
    imported.setCssProps({ '--editor-highlight-color': '#123456' });
    vi.spyOn(imported, 'getBoundingClientRect').mockReturnValue({
      left: 110,
      top: 220,
      right: 150,
      bottom: 240,
      width: 40,
      height: 20,
      x: 110,
      y: 220,
      toJSON: () => ({}),
    });
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));

    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    expect(events).toContainEqual({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'imported-underline',
          pageIndex: 0,
          type: 'underline',
          rects: [{ x: 5, y: 10, width: 20, height: 10 }],
          selectedText: 'Imported underline',
          color: '#123456',
          tags: ['review', 'follow-up'],
          links: ['Notes/One', 'Notes/Two'],
        },
      },
    });
  });

  it('bounds mounted snapshot work after visiting many virtualized pages and mutating', async () => {
    const { runtime, viewport } = await mountedViewport(700);
    const eventBus = runtime.state.eventBus;
    const viewer = runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined)
      throw new Error('Expected PDF viewer state.');
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));
    for (let pageNumber = 1; pageNumber <= 64; pageNumber += 1) {
      viewer.options.viewer.replaceChildren();
      const page = viewer.options.viewer.createDiv({ cls: 'page' });
      page.dataset['pageNumber'] = String(pageNumber);
      const layer = page.createDiv({ cls: 'annotationLayer' });
      const annotation = layer.createDiv({ cls: 'highlightAnnotation' });
      annotation.dataset['annotationId'] = `visited-${String(pageNumber)}`;
      dispatchAnnotationLayer(runtime, pageNumber);
    }
    events.length = 0;

    viewport.annotationEditor?.notifyNativeMutation();
    await nextFrame();

    const snapshots = (
      viewport as unknown as {
        readonly mountedAnnotationSnapshots: ReadonlyMap<string, unknown>;
      }
    ).mountedAnnotationSnapshots;
    expect({
      removed: events.filter(
        (event) => event.type === 'annotation-change' && event.change.operation === 'remove',
      ),
      snapshotCount: snapshots.size,
    }).toEqual({ removed: [], snapshotCount: 1 });
  });

  it('marks beneath a heading split across PDF spans without drawing at the destination top', async () => {
    const { host, viewport, runtime } = await mountedViewport(1);
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Missing page');
    const layer = page.createDiv({ cls: 'textLayer' });
    viewport.indicateLocation(
      { pageIndex: 0, y: 680, coordinateSpace: 'pdf-points-bottom-left' },
      { label: '2.  Getting started' },
    );
    const marker = page.querySelector<HTMLElement>('.abyss-pdf-arrival');
    expect(marker?.hidden).toBe(true);
    const a = layer.createSpan({ text: '2.' });
    const b = layer.createSpan({ text: 'Getting' });
    const c = layer.createSpan({ text: 'started' });
    vi.spyOn(a, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 81, 12, 21));
    vi.spyOn(b, 'getBoundingClientRect').mockReturnValue(new DOMRect(46, 81, 68, 21));
    vi.spyOn(c, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 106, 65, 21));
    runtime.state.eventBus?.dispatch('textlayerrendered', { pageNumber: 1 });
    expect(marker?.hidden).toBe(false);
    expect(marker?.style.top).toBe('129px');
    expect(marker?.style.width).toBe('65px');
    await viewport.destroy();
  });

  it('indicates an outline heading, replaces it on navigation, and clears on destroy', async () => {
    const { host, viewport, runtime } = await mountedViewport(1);
    const page = host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Missing page');
    const heading = page.createDiv({ cls: 'textLayer' }).createSpan({ text: 'Chapter  2' });
    vi.spyOn(heading, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 81, 120, 21));
    viewport.indicateLocation({ pageIndex: 0 }, { label: 'Chapter 2' });
    const marker = page.querySelector<HTMLElement>('.abyss-pdf-arrival');
    expect(marker?.style.width).toBe('120px');
    marker?.remove();
    runtime.state.eventBus?.dispatch('textlayerrendered', { pageNumber: 1 });
    expect(page.contains(marker ?? null)).toBe(true);
    viewport.indicateLocation({ pageIndex: 0 }, { label: 'New chapter' });
    expect(marker?.isConnected).toBe(false);
    expect(page.querySelectorAll('.abyss-pdf-arrival')).toHaveLength(1);
    expect(page.querySelector<HTMLElement>('.abyss-pdf-arrival')?.hidden).toBe(true);
    heading.textContent = 'New chapter';
    runtime.state.eventBus?.dispatch('textlayerrendered', { pageNumber: 1 });
    expect(page.querySelector<HTMLElement>('.abyss-pdf-arrival')?.style.width).toBe('120px');
    await viewport.destroy();
    expect(page.querySelector('.abyss-pdf-arrival')).toBeNull();
  });

  it('omits deleted ink from later layer snapshots and restores it on undo', async () => {
    const deleted = new Set<string>();
    const { events, runtime, host, viewport, eventBus, viewer } = await annotationBarrierFixture(
      [['389R', 'retained']],
      deleted,
    );
    const ink = host.querySelector<HTMLElement>('[data-annotation-id="389R"]');
    if (ink === null) throw new Error('Missing ink');
    ink.className = 'inkAnnotation';
    ink.hidden = true;
    deleted.add('389R');
    viewport.annotationEditor?.notifyNativeMutation();
    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });
    dispatchAnnotationLayer(runtime, 1);
    await nextFrame();
    expect(events).toContainEqual({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: '389R' },
    });
    events.length = 0;
    dispatchAnnotationLayer(runtime, 1);
    expect(events).toContainEqual({
      type: 'annotation-snapshot',
      annotations: [expect.objectContaining({ nativeId: 'retained' })],
    });
    deleted.clear();
    ink.hidden = false;
    dispatchAnnotationLayer(runtime, 1);
    const snapshots = events.filter((event) => event.type === 'annotation-snapshot');
    expect(snapshots[snapshots.length - 1]?.annotations).toContainEqual(
      expect.objectContaining({ nativeId: '389R', type: 'ink' }),
    );
  });

  it('publishes one stable mounted snapshot after a multi-page annotation mode exit', async () => {
    const { eventBus, events, host, runtime, viewer, viewport } = await annotationBarrierFixture([
      ['delete-target', 'page-1-retained'],
      ['page-2-retained'],
      ['page-3-retained'],
    ]);

    viewport.annotationEditor?.notifyNativeMutation();
    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });
    mountAnnotationIds(host, 1, ['page-1-retained']);
    dispatchAnnotationLayer(runtime, 1);
    await nextFrame();
    mountAnnotationIds(host, 2, ['page-2-retained']);
    dispatchAnnotationLayer(runtime, 2);
    await nextFrame();
    mountAnnotationIds(host, 3, ['page-3-retained']);
    dispatchAnnotationLayer(runtime, 3);
    await nextFrame();

    expect(events.filter(({ type }) => type === 'annotation-snapshot')).toHaveLength(1);
    expect(
      events.filter(
        (event) => event.type === 'annotation-change' && event.change.operation === 'remove',
      ),
    ).toEqual([
      {
        type: 'annotation-change',
        change: { operation: 'remove', nativeId: 'delete-target' },
      },
    ]);
  });

  it('bounds a mode-exit barrier when one loaded page never renders', async () => {
    const { eventBus, events, host, runtime, viewer, viewport } = await annotationBarrierFixture([
      ['delete-target', 'page-1-retained'],
      ['page-2-retained'],
      ['page-3-retained'],
    ]);
    const retainedBefore = host.querySelector<HTMLElement>(
      '[data-page-number="1"] [data-annotation-id="page-1-retained"]',
    );
    if (retainedBefore === null) throw new Error('Expected retained annotation fixture.');
    retainedBefore.textContent = 'Before';
    dispatchAnnotationLayer(runtime, 1);
    events.length = 0;

    viewport.annotationEditor?.notifyNativeMutation();
    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });
    mountAnnotationIds(host, 1, ['page-1-retained', 'late-add']);
    const retainedAfter = host.querySelector<HTMLElement>(
      '[data-page-number="1"] [data-annotation-id="page-1-retained"]',
    );
    if (retainedAfter === null) throw new Error('Expected updated annotation fixture.');
    retainedAfter.textContent = 'After';
    dispatchAnnotationLayer(runtime, 1);
    await nextFrame();
    await nextFrame();
    await nextFrame();
    await nextFrame();
    await nextFrame();
    await nextFrame();

    expect(events.filter(({ type }) => type === 'annotation-snapshot')).toHaveLength(1);
    expect(events).toContainEqual({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'delete-target' },
    });
    expect(
      events.some(
        (event) =>
          event.type === 'annotation-change' &&
          event.change.operation === 'upsert' &&
          event.change.annotation.nativeId === 'late-add',
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === 'annotation-change' &&
          event.change.operation === 'upsert' &&
          event.change.annotation.nativeId === 'page-1-retained' &&
          event.change.annotation.selectedText === 'After',
      ),
    ).toBe(true);
  });

  it('releases a mode-exit barrier when an offscreen loaded page is unmounted', async () => {
    const { eventBus, events, host, runtime, viewer } = await annotationBarrierFixture([
      ['delete-target', 'page-1-retained'],
      ['page-2-retained'],
      ['page-3-retained'],
    ]);

    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });
    host.querySelector('[data-page-number="3"]')?.remove();
    mountAnnotationIds(host, 1, ['page-1-retained']);
    dispatchAnnotationLayer(runtime, 1);
    dispatchAnnotationLayer(runtime, 2);
    await nextFrame();
    await nextFrame();

    expect(events.filter(({ type }) => type === 'annotation-snapshot')).toHaveLength(1);
    expect(events).toContainEqual({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'delete-target' },
    });
  });

  it('flushes before repaint and keeps the existing page annotations', async () => {
    const { eventBus, events, runtime, viewer, viewport } = await annotationBarrierFixture([
      ['old-document-retained'],
      [],
      [],
    ]);
    eventBus.dispatch('pagesinit', {});
    const stalePageViews = viewer.pageViews.map((page) => ({ ...page }));

    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });
    viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    });
    for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1)
      dispatchAnnotationLayer(runtime, pageNumber, stalePageViews[pageNumber - 1]);
    await nextFrame();

    expect(events.filter((event) => event.type === 'annotation-snapshot')).toEqual([
      {
        type: 'annotation-snapshot',
        annotations: [expect.objectContaining({ nativeId: 'old-document-retained' })],
      },
    ]);
  });

  it('flushes a settled mode-exit snapshot before layout supersedes its page set', async () => {
    const { eventBus, events, runtime, viewer, viewport } = await annotationBarrierFixture([
      ['layout-retained'],
      [],
      [],
    ]);
    eventBus.dispatch('pagesinit', {});

    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });
    for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1)
      dispatchAnnotationLayer(runtime, pageNumber);
    viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    await nextFrame();

    expect(events.filter(({ type }) => type === 'annotation-snapshot')).toEqual([
      {
        type: 'annotation-snapshot',
        annotations: [expect.objectContaining({ nativeId: 'layout-retained' })],
      },
    ]);
  });

  it('cancels mode-exit fallback work on destroy and flushes on a newer mode', async () => {
    const first = await annotationBarrierFixture([['destroy-retained'], [], []]);
    first.eventBus.dispatch('annotationeditormodechanged', { source: first.viewer, mode: 0 });
    await first.viewport.destroy();
    expect(
      (first.viewport as unknown as { annotationModeExitBarrier?: unknown })
        .annotationModeExitBarrier,
    ).toBeNull();

    const second = await annotationBarrierFixture([['superseded-retained'], [], []]);
    second.eventBus.dispatch('annotationeditormodechanged', { source: second.viewer, mode: 0 });
    second.eventBus.dispatch('annotationeditormodechanged', { source: second.viewer, mode: 1 });

    expect(second.events.filter(({ type }) => type === 'annotation-snapshot')).toEqual([
      {
        type: 'annotation-snapshot',
        annotations: [expect.objectContaining({ nativeId: 'superseded-retained' })],
      },
    ]);
    await second.viewport.destroy();
  });

  it('publishes an ordinary annotation-layer snapshot immediately outside a barrier', async () => {
    const { runtime, viewport } = await mountedViewport(3);
    const events: ViewportEvent[] = [];
    viewport.onEvent((event) => events.push(event));

    dispatchAnnotationLayer(runtime, 1);

    expect(events.filter(({ type }) => type === 'annotation-snapshot')).toHaveLength(1);
  });

  it('normalizes exact-overlap native editor clicks as independently addressable annotations', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || interaction === null || editor === null)
      throw new Error('Expected mounted annotation interaction.');
    const firstNative = nativeHighlight('overlap-first');
    const secondNative = nativeHighlight('overlap-second');
    const manager = annotationManager(firstNative, [
      ['overlap-first', firstNative],
      ['overlap-second', secondNative],
    ]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const layer = root.createDiv({ cls: 'annotationEditorLayer' });
    const first = layer.createDiv({ cls: 'highlightEditor selectedEditor' });
    first.id = 'overlap-first';
    const second = layer.createDiv({ cls: 'highlightEditor' });
    second.id = 'overlap-second';
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation');
    const dirty = vi.fn();
    editor.onDirty(dirty);

    first.click();
    first.removeClass('selectedEditor');
    second.addClass('selectedEditor');
    second.click();

    expect(selectAnnotation.mock.calls).toEqual([['overlap-first'], ['overlap-second']]);
    expect(focusAnnotation.mock.calls).toEqual([
      ['overlap-first', { clientPosition: { x: 0, y: 0 }, kind: 'root-click' }],
      ['overlap-second', { clientPosition: { x: 0, y: 0 }, kind: 'root-click' }],
    ]);
    expect(dirty).not.toHaveBeenCalled();
    expect(viewer.annotationEditorRequests).toEqual([]);
  });

  it('emits normalized focus from an ordinary no-comment native highlight click without dirtying', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || interaction === null || editor === null)
      throw new Error('Expected mounted annotation interaction.');
    const native = nativeHighlight('no-comment');
    const manager = annotationManager(native, [['no-comment', native]]);
    const commentManager = viewer.options.commentManager as {
      focusFromPointer(target: EventTarget | null): void;
      setSidebarUiManager(manager: unknown): void;
    };
    const setSidebarUiManager = vi.spyOn(commentManager, 'setSidebarUiManager');
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const nativeNode = root
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor selectedEditor' });
    nativeNode.id = 'no-comment';
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation');
    const dirty = vi.fn();
    const focusFromPointer = vi.spyOn(commentManager, 'focusFromPointer');
    editor.onDirty(dirty);

    nativeNode.click();

    expect(setSidebarUiManager).toHaveBeenCalledWith(manager);
    expect(selectAnnotation).toHaveBeenCalledExactlyOnceWith('no-comment');
    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('no-comment', {
      clientPosition: { x: 0, y: 0 },
      kind: 'root-click',
    });
    expect(focusFromPointer).not.toHaveBeenCalled();
    expect(dirty).not.toHaveBeenCalled();
    expect(viewer.annotationEditorRequests).toEqual([]);
  });

  it('drags a saved annotation on first press and releases the temporary drag target', async () => {
    const { viewport, host } = await mountedViewport(3);
    const start = vi.fn(() => true);
    const prepare = vi.fn(() => start);
    viewport.setAnnotationDrag(prepare);
    const root = host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const mark = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    mark.dataset['annotationId'] = '7R';
    const press = { button: 0, pointerType: 'mouse', isPrimary: true, bubbles: true };
    mark.dispatchEvent(new PointerEvent('pointerdown', { ...press, shiftKey: true }));
    expect(prepare).not.toHaveBeenCalled();
    mark.dispatchEvent(new PointerEvent('pointerdown', press));
    expect(prepare).toHaveBeenCalledWith({ id: '7R', pageIndex: null });
    expect(mark.draggable).toBe(true);
    const dataTransfer = { setData: vi.fn() };
    mark.dispatchEvent(Object.assign(new Event('dragstart', { bubbles: true }), { dataTransfer }));
    expect(start).toHaveBeenCalledWith(dataTransfer);
    window.dispatchEvent(new Event('dragend'));
    expect(mark.hasAttribute('draggable')).toBe(false);
    mark.dispatchEvent(new PointerEvent('pointerdown', press));
    window.dispatchEvent(new PointerEvent('pointerup', press));
    expect(mark.hasAttribute('draggable')).toBe(false);
    await viewport.destroy();
  });

  it('routes root left-click through cheap selection and context-click through contextual activation', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    const viewer = fixture.runtime.state.viewer;
    if (interaction === null || viewer === undefined)
      throw new Error('Expected mounted annotation interaction.');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(true);
    const commentManager = viewer.options.commentManager as {
      focusFromPointer(target: EventTarget | null): void;
    };
    const bridgeFocus = vi.spyOn(commentManager, 'focusFromPointer');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const annotation = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'persisted-root';
    let nativeClickRelays = 0;
    let nativePointerRelays = 0;
    annotation.addEventListener('click', () => {
      nativeClickRelays += 1;
    });
    annotation.addEventListener('pointerdown', () => {
      nativePointerRelays += 1;
    });

    annotation.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    annotation.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 74, clientY: 228 }));
    const contextmenu = new MouseEvent('contextmenu', {
      bubbles: true,
      button: 2,
      cancelable: true,
    });
    annotation.dispatchEvent(contextmenu);

    expect(selectAnnotation).toHaveBeenCalledExactlyOnceWith('persisted-root');
    expect(focusAnnotation.mock.calls).toEqual([
      ['persisted-root', { clientPosition: { x: 74, y: 228 }, kind: 'root-click' }],
      ['persisted-root', { kind: 'root-context' }],
    ]);
    expect(bridgeFocus).not.toHaveBeenCalled();
    expect(nativeClickRelays).toBe(0);
    expect(nativePointerRelays).toBe(1);
    expect(contextmenu.defaultPrevented).toBe(true);

    annotation.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
    expect(nativeClickRelays).toBe(1);
    expect(focusAnnotation).toHaveBeenCalledTimes(2);
  });

  it('hit-tests a disabled highlight beneath the text layer before selecting it', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const observedSelections: Array<string | null> = [];
    const stopObserving = fixture.viewport.onEvent((event) => {
      if (event.type === 'annotation-select') observedSelections.push(event.nativeId);
    });
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(true);
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const editorLayer = page.createDiv({ cls: 'annotationEditorLayer' });
    const hiddenEditor = editorLayer.createDiv({ cls: 'highlightEditor hidden' });
    hiddenEditor.id = 'hidden-point-highlight';
    const editor = editorLayer.createDiv({ cls: 'highlightEditor disabled' });
    editor.id = 'point-highlight';
    vi.spyOn(editor, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 24, width: 120, x: 40, y: 80 }),
    );
    const text = page.createDiv({ cls: 'textLayer' }).createSpan({ text: 'Highlighted' });
    const elementsFromPoint = vi.fn(() => [text, hiddenEditor, editor, page]);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: elementsFromPoint,
    });

    text.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 64,
        clientY: 92,
        isPrimary: true,
        pointerId: 11,
      }),
    );
    expect(selectAnnotation).not.toHaveBeenCalled();
    expect(elementsFromPoint).not.toHaveBeenCalled();
    expect(fixture.viewport.annotationTargets.isInteractiveMark?.(text, 64, 92)).toBe(true);
    expect(elementsFromPoint).toHaveBeenCalledExactlyOnceWith(64, 92);
    elementsFromPoint.mockClear();
    text.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0, clientX: 64, clientY: 92 }),
    );

    expect(selectAnnotation).toHaveBeenCalledExactlyOnceWith('point-highlight');
    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('point-highlight', {
      clientPosition: { x: 64, y: 92 },
      kind: 'root-click',
    });
    expect(editor.dataset['abyssAnnotationSelected']).toBe('true');
    expect(elementsFromPoint).toHaveBeenCalledExactlyOnceWith(64, 92);
    interaction.clearAnnotationSelection?.();
    expect(editor.dataset['abyssAnnotationSelected']).toBeUndefined();
    expect(observedSelections).toEqual(['point-highlight', null]);
    stopObserving();
    Reflect.deleteProperty(document, 'elementsFromPoint');
  });

  it('preserves a completed text selection when its release click overlaps an annotation', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected interaction.');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const page = fixture.host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Expected page.');
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'existing-highlight';
    schedulePointerSelection(fixture.host);
    const layers = Array.from(page.querySelectorAll<HTMLElement>('.textLayer'));
    const layer = layers[layers.length - 1];
    if (layer === undefined) throw new Error('Expected selected text layer.');
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [layer, annotation, page],
    });
    try {
      layer.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          button: 0,
          clientX: 10,
          clientY: 20,
          detail: 1,
        }),
      );
      expect(document.getSelection()?.isCollapsed).toBe(false);
      expect(focusAnnotation).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(document, 'elementsFromPoint');
      await fixture.viewport.destroy();
      fixture.host.remove();
      document.getSelection()?.removeAllRanges();
    }
  });

  it('keeps the selection frame through a PDF.js layer rebuild and clears it on a blank click', async () => {
    const fixture = await mountedViewport(3);
    const page = fixture.host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Expected PDF page.');
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = '7R';
    vi.spyOn(annotation, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 40, 120, 56));
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 700));
    expect(fixture.viewport.indicateAnnotation('7R')).toBe(true);
    page.replaceChildren();
    expect(page.hasAttribute('data-framed')).toBe(true);
    expect(page.style.getPropertyValue('--abyss-frame-width')).toBe('24%');
    page.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true }));
    expect(page.hasAttribute('data-framed')).toBe(false);
    await fixture.viewport.destroy();
  });
  it('selects a projected static highlight when browser stack hit-testing is unavailable', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    const editor = fixture.viewport.annotationEditor;
    if (interaction === null || editor === null)
      throw new Error('Expected mounted annotation editing.');
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(true);
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('readonly');
    const page = fixture.host.querySelector<HTMLElement>('[data-page-number="1"]');
    if (page === null) throw new Error('Expected PDF page.');
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'projected-static-highlight';
    const hiddenEditor = page
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor' });
    hiddenEditor.id = 'projected-hidden-highlight';
    hiddenEditor.classList.add('hidden');
    const text = page.createDiv({ cls: 'textLayer' }).createSpan({ text: 'Highlighted' });
    editor.setAnnotationProjection([
      {
        annotation: writableHighlight('projected-static-highlight'),
        stableId: 'projected-static-highlight',
      },
      {
        annotation: writableHighlight('projected-hidden-highlight'),
        editorUid: 'projected-hidden-highlight',
        stableId: 'projected-hidden-highlight',
      },
      {
        annotation: writableHighlight('projected-missing-highlight'),
        editorUid: 'projected-missing-highlight',
        stableId: 'projected-missing-highlight',
      },
    ]);
    Reflect.deleteProperty(document, 'elementsFromPoint');
    expect(fixture.viewport.annotationTargets.isInteractiveMark?.(text, 20, 40)).toBe(true);
    text.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0, clientX: 20, clientY: 40 }),
    );

    expect(selectAnnotation).toHaveBeenCalledExactlyOnceWith('projected-static-highlight');
    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('projected-static-highlight', {
      clientPosition: { x: 20, y: 40 },
      kind: 'root-click',
    });
    expect(annotation.dataset['abyssAnnotationSelected']).toBe('true');
  });

  it('activates an ordinary annotation click even when cheap selection cannot resolve it', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(false);
    const observedSelections: Array<string | null> = [];
    fixture.viewport.onEvent((event) => {
      if (event.type === 'annotation-select') observedSelections.push(event.nativeId);
    });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const annotation = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'recoverable-root';

    annotation.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 96, clientY: 312 }));

    expect(selectAnnotation).toHaveBeenCalledExactlyOnceWith('recoverable-root');
    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('recoverable-root', {
      clientPosition: { x: 96, y: 312 },
      kind: 'root-click',
    });
    expect(annotation.dataset['abyssAnnotationSelected']).toBe('true');
    expect(observedSelections).toEqual(['recoverable-root']);
  });

  it('intercepts contextual activation before native target handlers can relay focus', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const annotation = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'freeTextAnnotation' });
    annotation.dataset['annotationId'] = 'persisted-freetext';
    let nativeContextRelays = 0;
    let nativeMouseRelays = 0;
    let nativePointerRelays = 0;
    annotation.addEventListener('pointerdown', () => {
      nativePointerRelays += 1;
    });
    annotation.addEventListener('contextmenu', () => {
      nativeContextRelays += 1;
    });
    annotation.addEventListener('mousedown', () => {
      nativeMouseRelays += 1;
    });

    annotation.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 2, pointerId: 7 }),
    );
    annotation.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
    openAnnotationContext(annotation);

    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('persisted-freetext', {
      kind: 'root-context',
    });
    expect(nativeMouseRelays).toBe(0);
    expect(nativePointerRelays).toBe(0);
    expect(nativeContextRelays).toBe(0);
  });

  it('keeps native FreeText click handling available after contextual materialization', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(true);
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const native = root
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'freeTextEditor selectedEditor' });
    native.id = 'native-freetext';
    let nativeClicks = 0;
    native.addEventListener('click', () => {
      nativeClicks += 1;
    });

    native.click();

    expect(nativeClicks).toBe(1);
  });

  it('does not steal modified primary annotation clicks from PDF.js multi-selection', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(true);
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const annotation = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'multi-native';

    annotation.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    annotation.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));

    expect(selectAnnotation).not.toHaveBeenCalled();
    expect(focusAnnotation).toHaveBeenCalledTimes(2);
    expect(focusAnnotation).toHaveBeenCalledWith('multi-native', {
      clientPosition: { x: 0, y: 0 },
      kind: 'root-click',
      preserveNativeSelection: true,
    });
  });

  it.each(['click', 'pointerdown'])(
    'clears synchronized annotation selection from an empty document %s',
    async (gesture) => {
      const fixture = await mountedViewport(3);
      const interaction = fixture.viewport.annotationInteraction;
      if (interaction === null) throw new Error('Expected mounted annotation interaction.');
      vi.spyOn(interaction, 'selectAnnotation').mockReturnValue(true);
      const events: ViewportEvent[] = [];
      fixture.viewport.onEvent((event) => events.push(event));
      const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
      if (root === null) throw new Error('Expected PDF root.');
      const layer = root.createDiv({ cls: 'annotationLayer' });
      const annotation = layer.createDiv({ cls: 'highlightAnnotation' });
      annotation.dataset['annotationId'] = 'clear-native';

      annotation.click();
      if (gesture === 'click') root.click();
      else root.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));

      expect(annotation.dataset['abyssAnnotationSelected']).toBeUndefined();
      expect(events.filter((event) => event.type === 'annotation-select')).toEqual([
        { type: 'annotation-select', nativeId: 'clear-native' },
        { type: 'annotation-select', nativeId: null },
      ]);
    },
  );

  it('cancels pending contextual activation on an empty click even without a DOM selection marker', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const clearAnnotationSelection = vi.spyOn(interaction, 'clearAnnotationSelection');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');

    root.click();

    expect(clearAnnotationSelection).toHaveBeenCalledOnce();
  });

  it('does not emit a page failure when editable activation cleanup fails', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected mounted annotation editing.');
    const id = 'native-editable-cleanup-failure';
    const cause = new Error('native editable activation cleanup failed');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const nativeNode = root
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor selectedEditor' });
    nativeNode.id = id;
    vi.spyOn(nativeNode, 'getBoundingClientRect').mockReturnValue({
      left: 110,
      top: 220,
      right: 150,
      bottom: 240,
      width: 40,
      height: 20,
      x: 110,
      y: 220,
      toJSON: () => ({}),
    });
    const native = { ...nativeHighlight(id), elementBeforePopup: nativeNode };
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(native, [[id, native]]),
    });
    editor.setAnnotationProjection([{ annotation: writableHighlight(id), stableId: id }]);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const originalFocusAnnotation = editor.focusAnnotation.bind(editor);
    let activation: Promise<'editable' | 'readonly' | 'cancelled'> | null = null;
    let cleanupInjected = false;
    vi.spyOn(editor, 'focusAnnotation').mockImplementation((stableId, source) => {
      activation = originalFocusAnnotation(stableId, source);
      const activeActivation = (
        editor as unknown as {
          readonly activeActivation: { clearDeadline: () => void } | null;
        }
      ).activeActivation;
      if (activeActivation === null) throw new Error('Expected an active annotation activation.');
      const originalClearDeadline = activeActivation.clearDeadline;
      activeActivation.clearDeadline = () => {
        originalClearDeadline();
        cleanupInjected = true;
        throw cause;
      };
      return activation;
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      openAnnotationContext(nativeNode);

      expect(activation).not.toBeNull();
      await expect(activation).resolves.toBe('editable');
      expect(cleanupInjected).toBe(true);
      expect(editor.hasContextualEdit).toBe(true);
      expect(viewer.annotationEditorRequests.filter((request) => request['mode'] === 0)).toEqual(
        [],
      );
      expect(events.filter((event) => event.type === 'annotation-mutation-error')).toEqual([]);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        '[abyss-documents] Failed to clean up the PDF annotation activation',
        { annotationId: id, cause },
      );
    } finally {
      warning.mockRestore();
      await fixture.viewport.destroy();
    }
  });

  it('reports one genuine native-page annotation activation failure', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected mounted annotation editing.');
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    const cause = new Error('annotation resolver failed');
    editor.setAnnotationResolver(async () => {
      throw cause;
    });
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'resolver-failure';

    openAnnotationContext(annotation);

    await vi.waitFor(() => {
      expect(events).toEqual([
        { type: 'annotation-mutation-error', action: 'open-annotation', cause },
      ]);
    });
  });

  it('reports one genuine internal native activation failure at the page boundary', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected mounted annotation editing.');
    const id = 'native-mode-failure';
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(nativeHighlight(id)),
    });
    editor.setAnnotationProjection([{ annotation: writableHighlight(id), stableId: id }]);
    const cause = new Error('native mode failed');
    viewer.annotationEditorRequestHook = (request) => {
      const mode = typeof request === 'number' ? request : request.mode;
      if (mode === 9) throw cause;
    };
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = id;

    openAnnotationContext(annotation);

    await vi.waitFor(() => {
      expect(events).toEqual([
        { type: 'annotation-mutation-error', action: 'open-annotation', cause },
      ]);
    });
  });

  it('reports one deferred native selection-check failure at the page boundary', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected mounted annotation editing.');
    const id = 'native-selection-failure';
    const uiManager = annotationManager();
    const cause = new Error('selected editor accessor failed');
    let failNextCheck = false;
    Object.defineProperty(uiManager, 'firstSelectedEditor', {
      configurable: true,
      get: () => {
        if (failNextCheck) {
          failNextCheck = false;
          throw cause;
        }
        return undefined;
      },
    });
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    editor.setAnnotationProjection([{ annotation: writableHighlight(id), stableId: id }]);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = id;

    openAnnotationContext(annotation);
    await vi.waitFor(() => {
      expect(eventBus.listeners.get('editorsrendered')).toHaveLength(1);
    });
    failNextCheck = true;
    expect(() => {
      eventBus.dispatch('editorsrendered', { pageNumber: 1, source: {} });
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(events).toEqual([
        { type: 'annotation-mutation-error', action: 'open-annotation', cause },
      ]);
    });
  });

  it('reports one pre-waiter editing-state selection failure at the page boundary', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected mounted annotation editing.');
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let activation: Promise<'editable' | 'readonly' | 'cancelled'> | null = null;
    try {
      const id = 'native-pre-waiter-selection-failure';
      const cause = new Error('pre-waiter selected editor accessor failed');
      const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
      if (root === null) throw new Error('Expected PDF root.');
      const nativeNode = root
        .createDiv({ cls: 'annotationEditorLayer' })
        .createDiv({ cls: 'highlightEditor selectedEditor' });
      nativeNode.id = id;
      vi.spyOn(nativeNode, 'getBoundingClientRect').mockReturnValue({
        left: 110,
        top: 220,
        right: 150,
        bottom: 240,
        width: 40,
        height: 20,
        x: 110,
        y: 220,
        toJSON: () => ({}),
      });
      const native = {
        ...nativeHighlight(id),
        elementBeforePopup: nativeNode,
      };
      const uiManager = annotationManager(undefined, [[id, native]]);
      let failDuringModeChange = false;
      let failed = false;
      Object.defineProperty(uiManager, 'firstSelectedEditor', {
        configurable: true,
        get: () => {
          if (failDuringModeChange && !failed) {
            failed = true;
            throw cause;
          }
          return failed ? native : undefined;
        },
      });
      eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
      editor.setAnnotationProjection([{ annotation: writableHighlight(id), stableId: id }]);
      const events: ViewportEvent[] = [];
      fixture.viewport.onEvent((event) => events.push(event));
      viewer.annotationEditorRequestHook = (request) => {
        const mode = typeof request === 'number' ? request : request.mode;
        if (mode !== 9) return;
        failDuringModeChange = true;
        eventBus.dispatch('editingstateschanged', {
          source: uiManager,
          details: { hasSelectedEditor: true },
        });
      };
      const focusAnnotation = editor.focusAnnotation.bind(editor);
      vi.spyOn(editor, 'focusAnnotation').mockImplementation((stableId, source) => {
        activation = focusAnnotation(stableId, source);
        return activation;
      });

      openAnnotationContext(nativeNode);

      expect(activation).not.toBeNull();
      await expect(activation).rejects.toBe(cause);
      expect(events).toEqual([
        { type: 'annotation-mutation-error', action: 'open-annotation', cause },
      ]);
      expect(diagnostic).not.toHaveBeenCalled();
      expect(eventBus.listeners.get('editingstateschanged')).toHaveLength(1);
      expect(eventBus.listeners.get('editorsrendered')).toHaveLength(0);
    } finally {
      diagnostic.mockRestore();
      await fixture.viewport.destroy();
    }
  });

  it('reports one manager-sourced editing-state selection failure at the page boundary', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected mounted annotation editing.');
    const id = 'native-editing-state-selection-failure';
    const uiManager = annotationManager();
    const cause = new Error('editing-state selected editor accessor failed');
    let failSelectionChecks = false;
    const selectedAccessor = vi.fn(() => {
      if (failSelectionChecks) throw cause;
      return undefined;
    });
    Object.defineProperty(uiManager, 'firstSelectedEditor', {
      configurable: true,
      get: selectedAccessor,
    });
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    editor.setAnnotationProjection([{ annotation: writableHighlight(id), stableId: id }]);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = id;

    openAnnotationContext(annotation);
    await vi.waitFor(() => {
      expect(eventBus.listeners.get('editingstateschanged')).toHaveLength(2);
      expect(eventBus.listeners.get('editorsrendered')).toHaveLength(1);
    });
    failSelectionChecks = true;
    expect(() => {
      eventBus.dispatch('editingstateschanged', {
        source: uiManager,
        details: { hasSelectedEditor: true },
      });
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(events).toEqual([
        { type: 'annotation-mutation-error', action: 'open-annotation', cause },
      ]);
    });
    expect(eventBus.listeners.get('editingstateschanged')).toHaveLength(1);
    expect(eventBus.listeners.get('editorsrendered')).toHaveLength(0);
    const checksAfterSettlement = selectedAccessor.mock.calls.length;
    eventBus.dispatch('editingstateschanged', {
      source: uiManager,
      details: { hasSelectedEditor: true },
    });
    await Promise.resolve();
    expect(selectedAccessor).toHaveBeenCalledTimes(checksAfterSettlement);
    expect(events).toEqual([
      { type: 'annotation-mutation-error', action: 'open-annotation', cause },
    ]);
  });

  it.each([
    ['underlineAnnotation', 'underline', 'imported-underline'],
    ['textAnnotation', 'text-note', 'imported-text-note'],
  ] as const)(
    'emits read-only focus from an ordinary imported %s click',
    async (className, type, id) => {
      const fixture = await mountedViewport(3);
      const eventBus = fixture.runtime.state.eventBus;
      const viewer = fixture.runtime.state.viewer;
      const interaction = fixture.viewport.annotationInteraction;
      const editor = fixture.viewport.annotationEditor;
      if (eventBus === undefined || viewer === undefined || interaction === null || editor === null)
        throw new Error('Expected mounted annotation interaction.');
      const manager = annotationManager();
      eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
      const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
      if (root === null) throw new Error('Expected PDF root.');
      const page = root.createDiv();
      page.dataset['pageNumber'] = '1';
      const imported = page
        .createDiv({ cls: 'annotationLayer' })
        .createEl('section', { cls: className });
      imported.dataset['annotationId'] = id;
      const focusAnnotation = vi
        .spyOn(interaction, 'focusAnnotation')
        .mockResolvedValue('readonly');
      const dirty = vi.fn();
      editor.onDirty(dirty);

      openAnnotationContext(imported);

      expect(manager.getEditor).toHaveBeenCalledWith(id);
      expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith(id, { kind: 'root-context' });
      expect(type).toMatch(/underline|text-note/);
      expect(dirty).not.toHaveBeenCalled();
      expect(viewer.annotationEditorRequests).toEqual([]);
    },
  );

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
    ['Shift', { shiftKey: true }],
  ] as const)(
    'normalizes a native %s-click after PDF.js selects multiple editors without intercepting it',
    async (_label, keys) => {
      const fixture = await mountedViewport(3);
      const eventBus = fixture.runtime.state.eventBus;
      const viewer = fixture.runtime.state.viewer;
      const interaction = fixture.viewport.annotationInteraction;
      const editor = fixture.viewport.annotationEditor;
      if (eventBus === undefined || viewer === undefined || interaction === null || editor === null)
        throw new Error('Expected mounted annotation interaction.');
      const firstNative = nativeHighlight('multi-first');
      const secondNative = nativeHighlight('multi-second');
      const manager = annotationManager(firstNative, [
        ['multi-first', firstNative],
        ['multi-second', secondNative],
      ]);
      eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
      const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
      if (root === null) throw new Error('Expected PDF root.');
      const layer = root.createDiv({ cls: 'annotationEditorLayer' });
      const first = layer.createDiv({ cls: 'highlightEditor selectedEditor' });
      first.id = 'multi-first';
      const second = layer.createDiv({ cls: 'highlightEditor selectedEditor' });
      second.id = 'multi-second';
      const activationOrder: string[] = [];
      second.addEventListener('click', () => {
        activationOrder.push('pdfjs-target');
      });
      const focusAnnotation = vi
        .spyOn(interaction, 'focusAnnotation')
        .mockImplementation(async () => {
          activationOrder.push('abyss-capture');
          return 'editable';
        });
      const dirty = vi.fn();
      editor.onDirty(dirty);
      const gesture = new MouseEvent('click', { bubbles: true, cancelable: true, ...keys });

      second.dispatchEvent(gesture);

      expect(gesture.defaultPrevented).toBe(false);
      expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('multi-second', {
        clientPosition: { x: 0, y: 0 },
        kind: 'root-click',
        preserveNativeSelection: true,
      });
      expect(activationOrder).toEqual(['abyss-capture', 'pdfjs-target']);
      expect(dirty).not.toHaveBeenCalled();
      expect(viewer.annotationEditorRequests).toEqual([]);
    },
  );

  it('leaves an active persisted FreeText editor entirely to PDF.js', async () => {
    const fixture = await mountedViewport(3);
    fixture.host.dataset['abyssDocument'] = '';
    document.body.append(fixture.host);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || interaction === null || editor === null)
      throw new Error('Expected mounted annotation interaction.');
    const native = nativeHighlight('persisted-freetext-editor');
    Object.assign(native, { editorType: 'freetext', mode: 3 });
    const manager = annotationManager(native, [['persisted-freetext-editor', native]]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.querySelector<HTMLElement>('.page[data-page-number="1"]');
    if (page === null) throw new Error('Expected the native FreeText page.');
    const nativeNode = page
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'freeTextEditor selectedEditor' });
    nativeNode.id = 'persisted-freetext-editor';
    const editable = nativeNode.createDiv({ cls: 'internal' });
    editable.tabIndex = 0;
    const popover = fixture.host.createDiv();
    popover.dataset['annotationEditorPopover'] = '';
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');
    const dirty = vi.fn();
    editor.onDirty(dirty);
    const nativeClick = vi.fn(() => {
      editable.focus();
    });
    const clearSelection = vi.spyOn(interaction, 'clearAnnotationSelection');
    editable.addEventListener('click', nativeClick);
    let nativePresses = 0;
    editable.addEventListener('mousedown', () => {
      nativePresses += 1;
    });
    vi.spyOn(editor, 'hitTestProjectedAnnotations').mockReturnValue([
      { stableId: 'persisted-freetext-editor' },
    ]);

    editable.click();
    editable.setAttribute('contenteditable', 'true');
    editable.click();
    editable.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 2 }));

    expect(nativeClick).toHaveBeenCalledTimes(2);
    expect(nativePresses).toBe(1);
    expect(clearSelection).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editable);
    expect(focusAnnotation).not.toHaveBeenCalled();
    expect(dirty).not.toHaveBeenCalled();
    expect(viewer.annotationEditorRequests).toEqual([]);
    fixture.host.remove();
  });

  it('opens persisted FreeText from PDF.js neutral mode', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    if (eventBus === undefined || viewer === undefined || interaction === null)
      throw new Error('Expected mounted annotation interaction.');
    const native = nativeHighlight('neutral-freetext-editor');
    Object.assign(native, { editorType: 'freetext', mode: 3 });
    const manager = annotationManager(native, [['neutral-freetext-editor', native]]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const layer = root.createDiv({ cls: 'annotationEditorLayer disabled nonEditing' });
    const nativeNode = layer.createDiv({ cls: 'freeTextEditor selectedEditor' });
    nativeNode.id = 'neutral-freetext-editor';
    const control = nativeNode.createDiv({ cls: 'internal' });
    control.setAttribute('contenteditable', 'false');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');

    openAnnotationContext(control);

    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('neutral-freetext-editor', {
      kind: 'root-context',
    });
  });

  it('still activates an imported FreeText contenteditable surface', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const imported = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'freeTextAnnotation' });
    imported.dataset['annotationId'] = 'imported-freetext';
    const content = imported.createDiv({ cls: 'internal' });
    content.setAttribute('contenteditable', 'true');
    const focusAnnotation = vi.spyOn(interaction, 'focusAnnotation').mockResolvedValue('editable');

    openAnnotationContext(content);

    expect(focusAnnotation).toHaveBeenCalledExactlyOnceWith('imported-freetext', {
      kind: 'root-context',
    });
  });

  it('keeps the first FreeText activation through a second pointerdown on the rebuilding canvas', async () => {
    const fixture = await mountedViewport(3);
    const editor = fixture.viewport.annotationEditor;
    const { eventBus, viewer } = fixture.runtime.state;
    const page = fixture.host.querySelector<HTMLElement>('.page[data-page-number="1"]');
    if (editor === null || eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected the native FreeText viewport.');
    const layer = page.createDiv({ cls: 'annotationLayer' });
    const annotation = layer.createDiv({ cls: 'freeTextAnnotation' });
    annotation.dataset['annotationId'] = '30R';
    const canvas = page.createDiv({ cls: 'canvasWrapper' }).createEl('canvas');
    const native = {
      ...nativeHighlight('30R'),
      editorType: 'freetext',
      mode: 3,
      enterInEditMode: vi.fn(),
    };
    const uiManager = annotationManager(native, [['30R', native]]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    editor.setAnnotationProjection([
      { annotation: { ...writableHighlight('30R'), type: 'free-text' }, stableId: '30R' },
    ]);
    const clearSelection = vi.spyOn(editor, 'clearAnnotationSelection');
    const focus = vi.spyOn(editor, 'focusAnnotation');
    const point = { bubbles: true, button: 0, clientX: 20, clientY: 40 };
    document.body.append(fixture.host);
    try {
      annotation.dispatchEvent(new PointerEvent('pointerdown', point));
      annotation.dispatchEvent(new MouseEvent('click', { ...point, detail: 1 }));
      layer.hidden = true;
      canvas.dispatchEvent(new PointerEvent('pointerdown', point));
      canvas.dispatchEvent(new MouseEvent('mousedown', { ...point, detail: 2 }));
      canvas.dispatchEvent(new MouseEvent('click', { ...point, detail: 2 }));
      expect(clearSelection).not.toHaveBeenCalled();
      expect(focus).toHaveBeenCalledOnce();
      const node = page
        .createDiv({ cls: 'annotationEditorLayer' })
        .createDiv({ cls: 'freeTextEditor selectedEditor' });
      node.id = '30R';
      await expect(focus.mock.results[0]?.value).resolves.toBe('editable');
      expect(native.enterInEditMode).toHaveBeenCalledOnce();
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...point, clientX: 120 }));
      expect(clearSelection).toHaveBeenCalledOnce();
    } finally {
      await fixture.viewport.destroy();
      fixture.host.remove();
    }
  });

  it('keeps a FreeText double-click when the layer changes between press and release', async () => {
    const fixture = await mountedViewport(3);
    const editor = fixture.viewport.annotationEditor;
    const { eventBus, viewer } = fixture.runtime.state;
    const page = fixture.host.querySelector<HTMLElement>('.page[data-page-number="1"]');
    if (editor === null || eventBus === undefined || viewer === undefined || page === null)
      throw new Error('Expected the native FreeText viewport.');
    const layer = page.createDiv({ cls: 'annotationLayer' });
    const annotation = layer.createDiv({ cls: 'freeTextAnnotation' });
    annotation.dataset['annotationId'] = '30R';
    const native = { ...nativeHighlight('30R'), editorType: 'freetext', mode: 3 };
    const uiManager = annotationManager(native, [['pdfjs_internal_editor_0', native]]);
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const request = vi.spyOn(editor, 'requestNativeTextEdit').mockResolvedValue(true);
    const clear = vi.spyOn(editor, 'clearAnnotationSelection');
    vi.spyOn(fixture.viewport, 'projectClientRects').mockReturnValue([]);
    const point = { bubbles: true, button: 0, detail: 2, clientX: 20, clientY: 40 };
    try {
      annotation.dispatchEvent(new MouseEvent('mousedown', point));
      layer.hidden = true;
      const node = page
        .createDiv({ cls: 'annotationEditorLayer' })
        .createDiv({ cls: 'freeTextEditor selectedEditor' });
      node.id = 'pdfjs_internal_editor_0';
      const content = node.createDiv({ cls: 'internal' });
      content.dispatchEvent(new MouseEvent('mouseup', point));
      page.dispatchEvent(new MouseEvent('click', point));
      expect(clear).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledExactlyOnceWith('30R');
      page.dispatchEvent(new MouseEvent('click', { ...point, clientX: 120 }));
      expect(clear).toHaveBeenCalledOnce();
    } finally {
      await fixture.viewport.destroy();
    }
  });

  it.each([
    ['accepted', 'page', 'click'],
    ['unowned', 'page', 'click'],
    ['failed', 'page', 'click'],
    ['accepted', 'canvas', 'click'],
    ['unowned', 'canvas', 'click'],
    ['failed', 'canvas', 'click'],
    ['accepted', 'page', 'mousedown'],
    ['unowned', 'page', 'mousedown'],
    ['failed', 'page', 'mousedown'],
    ['accepted', 'canvas', 'mousedown'],
    ['unowned', 'canvas', 'mousedown'],
    ['failed', 'canvas', 'mousedown'],
    ['accepted', 'static-freetext', 'mousedown'],
    ['accepted', 'native-freetext', 'mousedown'],
    ['accepted', 'native-editable-freetext', 'mousedown'],
    ['refused', 'native-editable-freetext', 'mousedown'],
    ['unowned', 'native-editable-freetext', 'mousedown'],
  ] as const)(
    'preserves a double-click retargeted to a rebuilding FreeText surface (%s, %s, %s)',
    async (outcome, surface, eventType) => {
      const fixture = await mountedViewport(3);
      const editor = fixture.viewport.annotationEditor;
      const page = fixture.host.querySelector<HTMLElement>('[data-page-number="1"]');
      if (editor === null || page === null)
        throw new Error('Expected mounted PDF editor and page.');
      const cause = new Error('Native text entry failed');
      vi.spyOn(editor, 'hitTestProjectedAnnotations').mockReturnValue([
        { stableId: 'overlapping-highlight' },
        { stableId: '30R' },
      ]);
      const request = vi.spyOn(editor, 'requestNativeTextEdit').mockImplementation((id) => {
        if (id !== '30R' || outcome === 'unowned') return null;
        return outcome === 'failed'
          ? Promise.reject(cause)
          : Promise.resolve(outcome !== 'refused');
      });
      const clearSelection = vi.spyOn(editor, 'clearAnnotationSelection');
      const events: ViewportEvent[] = [];
      fixture.viewport.onEvent((event) => events.push(event));

      let target: HTMLElement = page;
      if (surface === 'canvas')
        target = page.createDiv({ cls: 'canvasWrapper' }).createEl('canvas');
      else if (surface === 'static-freetext')
        target = page
          .createDiv({ cls: 'annotationLayer' })
          .createDiv({ cls: 'freeTextAnnotation' });
      else if (surface === 'native-freetext')
        target = page
          .createDiv({ cls: 'annotationEditorLayer' })
          .createDiv({ cls: 'freeTextEditor selectedEditor' });
      else if (surface === 'native-editable-freetext') {
        const native = page
          .createDiv({ cls: 'annotationEditorLayer' })
          .createDiv({ cls: 'freeTextEditor selectedEditor' });
        const content = native.createDiv({ cls: 'internal' });
        content.setAttribute('contenteditable', 'true');
        target = content.createDiv();
      }
      let nativeDeliveries = 0;
      target.addEventListener(eventType, () => {
        nativeDeliveries += 1;
      });
      target.dispatchEvent(
        new MouseEvent(eventType, {
          bubbles: true,
          button: 0,
          detail: 2,
          clientX: 50,
          clientY: 80,
        }),
      );
      await Promise.resolve();

      expect(request.mock.calls.map(([id]) => id)).toEqual(['overlapping-highlight', '30R']);
      expect(nativeDeliveries).toBe(outcome === 'unowned' ? 1 : 0);
      expect(clearSelection).toHaveBeenCalledTimes(
        outcome === 'unowned' && eventType === 'click' ? 1 : 0,
      );
      expect(events.filter((event) => event.type === 'annotation-mutation-error')).toEqual(
        outcome === 'failed'
          ? [{ type: 'annotation-mutation-error', action: 'open-annotation', cause }]
          : [],
      );
      await fixture.viewport.destroy();
    },
  );

  it.each([
    ['accepted', 'empty'],
    ['accepted', 'overlap'],
    ['accepted', 'unavailable'],
    ['refused', 'overlap'],
    ['unowned', 'overlap'],
  ] as const)(
    'routes a native FreeText child by its live identity (%s, %s)',
    async (outcome, geometry) => {
      const fixture = await mountedViewport(3);
      document.body.append(fixture.host);
      const editor = fixture.viewport.annotationEditor;
      const eventBus = fixture.runtime.state.eventBus;
      const viewer = fixture.runtime.state.viewer;
      const page = fixture.host.querySelector<HTMLElement>('[data-page-number="1"]');
      if (editor === null || eventBus === undefined || viewer === undefined || page === null)
        throw new Error('Expected the native FreeText viewport.');
      const node = page
        .createDiv({ cls: 'annotationEditorLayer' })
        .createDiv({ cls: 'freeTextEditor draggable selectedEditor' });
      node.id = 'pdfjs_internal_editor_0';
      const content = node.createDiv({ cls: 'internal' });
      content.setAttribute('contenteditable', outcome === 'unowned' ? 'true' : 'false');
      content.tabIndex = 0;
      const target = content.createDiv();
      const popover = fixture.host.createDiv();
      popover.dataset['annotationEditorPopover'] = '';
      popover.hidden = outcome === 'unowned';
      let nativeEntries = 0;
      const native = {
        ...nativeHighlight('30R'),
        editorType: 'freetext',
        mode: 3,
        enterInEditMode: () => {
          nativeEntries += 1;
          content.setAttribute('contenteditable', 'true');
          content.focus();
        },
      };
      const uiManager = annotationManager(native, [[node.id, native]]);
      eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
      if (outcome === 'unowned') {
        await editor.setTool('freetext');
        content.focus();
      } else await editor.editAnnotation({ editComment: false, id: '30R', kind: 'freetext' });
      let handoffs = 0;
      editor.onNativeTextEdit(() => {
        handoffs += 1;
        if (outcome === 'refused') return false;
        popover.hidden = true;
        return true;
      });
      const project = vi.spyOn(fixture.viewport, 'projectClientRects');
      if (geometry === 'unavailable') project.mockReturnValue([]);
      const hitTest = vi
        .spyOn(editor, 'hitTestProjectedAnnotations')
        .mockReturnValue(
          geometry === 'overlap' ? [{ stableId: 'overlapping-other-annotation' }] : [],
        );
      const request = vi.spyOn(editor, 'requestNativeTextEdit');
      const focus = vi.spyOn(editor, 'focusAnnotation');
      const modesBefore = [...viewer.annotationEditorRequests];
      let nativeDeliveries = 0;
      target.addEventListener('mousedown', () => {
        nativeDeliveries += 1;
      });
      try {
        target.dispatchEvent(
          new MouseEvent('mousedown', {
            bubbles: true,
            button: 0,
            detail: 2,
            clientX: 50,
            clientY: 80,
          }),
        );
        for (let index = 0; index < 12; index += 1) await Promise.resolve();

        expect(nativeDeliveries).toBe(outcome === 'unowned' ? 1 : 0);
        expect(request.mock.calls.map(([id]) => id)).toEqual(['30R']);
        expect(project).not.toHaveBeenCalled();
        expect(hitTest).not.toHaveBeenCalled();
        expect(handoffs).toBe(outcome === 'unowned' ? 0 : 1);
        expect(nativeEntries).toBe(outcome === 'accepted' ? 1 : 0);
        expect(popover.hidden).toBe(outcome !== 'refused');
        expect(editor.hasContextualEdit).toBe(outcome === 'refused');
        expect(focus).not.toHaveBeenCalled();
        expect(viewer.annotationEditorRequests).toEqual(modesBefore);
        if (outcome !== 'refused') expect(document.activeElement).toBe(content);
      } finally {
        fixture.host.remove();
        await fixture.viewport.destroy();
      }
    },
  );

  it('owns a persisted FreeText pointer gesture before PDF.js and coalesces its click', async () => {
    const fixture = await mountedViewport(3);
    const interaction = fixture.viewport.annotationInteraction;
    if (interaction === null) throw new Error('Expected mounted annotation interaction.');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const imported = root
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'freeTextAnnotation' });
    imported.dataset['annotationId'] = 'pointer-freetext';
    const order: string[] = [];
    const selectAnnotation = vi.spyOn(interaction, 'selectAnnotation').mockImplementation(() => {
      order.push('abyss-capture');
      return true;
    });
    imported.addEventListener('pointerdown', () => {
      order.push('pdfjs-target');
    });

    imported.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7 }),
    );
    imported.click();

    expect(order).toEqual(['abyss-capture', 'pdfjs-target']);
    expect(selectAnnotation).toHaveBeenCalledExactlyOnceWith('pointer-freetext');

    imported.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 8 }),
    );
    await new Promise((resolve) => imported.win.setTimeout(resolve, 0));
    imported.click();
    expect(selectAnnotation).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
    ['Shift', { shiftKey: true }],
  ] as const)('passes %s annotation selection gestures through to PDF.js', async (_label, keys) => {
    const fixture = await mountedViewport(3);
    const viewer = fixture.runtime.state.viewer;
    if (viewer === undefined) throw new Error('Expected viewer state.');
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const editor = root
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'selectedEditor highlightEditor' });
    const nativeGesture = vi.fn();
    editor.addEventListener('pointerdown', nativeGesture);
    const gesture = new PointerEvent('pointerdown', {
      bubbles: true,
      button: 0,
      cancelable: true,
      pointerId: 17,
      pointerType: 'mouse',
      ...keys,
    });

    editor.dispatchEvent(gesture);

    expect(gesture.defaultPrevented).toBe(false);
    expect(nativeGesture).toHaveBeenCalledOnce();
    expect(viewer.annotationEditorRequests).toEqual([]);
  });

  it('ignores links and unsupported annotations', async () => {
    const fixture = await mountedViewport(3, {
      annotations: [{ annotationType: 9, id: 'highlight-1', isEditable: true }],
    });
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const layer = page.createDiv({ cls: 'annotationLayer' });
    const highlight = layer.createEl('section', { cls: 'highlightAnnotation' });
    highlight.dataset['annotationId'] = 'highlight-1';
    highlight.createEl('a', { text: 'Linked text' }).click();
    highlight.createEl('button', { text: 'Comment' }).click();
    for (const className of ['underlineAnnotation', 'textAnnotation', 'stampAnnotation']) {
      const annotation = layer.createEl('section', { cls: className });
      annotation.dataset['annotationId'] = className;
      const contextmenu = new MouseEvent('contextmenu', {
        bubbles: true,
        button: 2,
        cancelable: true,
      });
      annotation.dispatchEvent(contextmenu);
      expect(contextmenu.defaultPrevented).toBe(className !== 'stampAnnotation');
      annotation.click();
    }
    await Promise.resolve();

    expect(viewer.annotationEditorRequests).toEqual([]);
  });

  it('keeps locked class-only annotations passive', async () => {
    const fixture = await mountedViewport(3, {
      annotations: [{ annotationType: 9, id: 'locked-highlight', isEditable: false }],
    });
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const page = root.createDiv();
    page.dataset['pageNumber'] = '1';
    const annotation = page
      .createDiv({ cls: 'annotationLayer' })
      .createEl('section', { cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'locked-highlight';

    const contextmenu = new MouseEvent('contextmenu', {
      bubbles: true,
      button: 2,
      cancelable: true,
    });
    annotation.dispatchEvent(contextmenu);
    annotation.click();
    await Promise.resolve();

    expect(contextmenu.defaultPrevented).toBe(true);
    expect(viewer.annotationEditorRequests).toEqual([]);
  });

  it('dismisses stale tokens without a failure Notice', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected a mounted PDF annotation runtime.');
    }
    const uiManager = annotationManager();
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const interaction = (
      fixture.viewport as PdfDocumentViewport & {
        readonly annotationInteraction: {
          commitSelection(
            token: string,
            action: { readonly kind: 'highlight'; readonly color: string },
          ): Promise<'created' | 'dismissed'>;
        } | null;
      }
    ).annotationInteraction;
    if (interaction === null) throw new Error('Expected writable PDF annotation interaction.');

    await expect(
      interaction.commitSelection('stale-token', { kind: 'highlight', color: '#ffd400' }),
    ).resolves.toBe('dismissed');

    expect(uiManager.updateParams).not.toHaveBeenCalled();
    expect(uiManager.highlightSelection).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'annotation-mutation-error')).toEqual([]);
  });

  it('aborts a one-shot annotation interaction before navigation', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    if (eventBus === undefined || viewer === undefined || interaction === null) {
      throw new Error('Expected a mounted PDF annotation runtime.');
    }
    const uiManager = annotationManager();
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    stubCurrentSelection(fixture.viewport.selectionObserver);
    let outcome: unknown = 'pending';
    void interaction
      .commitSelection('current', { kind: 'highlight', color: '#ffd400' })
      .catch((cause: unknown) => {
        outcome = cause;
      });
    await vi.waitFor(() => {
      expect(uiManager.highlightSelection).toHaveBeenCalledOnce();
    });

    await fixture.viewport.goTo({ pageIndex: 1 });

    await vi.waitFor(() => {
      expect(outcome).not.toBe('pending');
    });
    expect(outcome).toMatchObject({ name: 'AbortError' });
    expect(viewer.annotationEditorMode).toBe(0);
  });

  it('does not navigate before source-confirmed native NONE', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    if (eventBus === undefined || viewer === undefined || interaction === null) {
      throw new Error('Expected a mounted PDF annotation runtime.');
    }
    const uiManager = annotationManager();
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    stubCurrentSelection(fixture.viewport.selectionObserver);
    const committing = interaction
      .commitSelection('current', { kind: 'highlight', color: '#ffd400' })
      .catch((cause: unknown) => cause);
    await vi.waitFor(() => {
      expect(uiManager.highlightSelection).toHaveBeenCalledOnce();
    });
    let currentMode = viewer.annotationEditorMode;
    Object.defineProperty(viewer, 'annotationEditorMode', {
      configurable: true,
      get: () => currentMode,
      set: (request: number | { readonly mode: number }) => {
        currentMode = typeof request === 'number' ? request : request.mode;
      },
    });
    const invalidate = vi.spyOn(fixture.viewport.selectionObserver, 'invalidate');
    let navigated = false;

    const navigating = fixture.viewport.goTo({ pageIndex: 1 }).finally(() => {
      navigated = true;
    });
    await Promise.resolve();

    expect(currentMode).toBe(0);
    expect(navigated).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
    eventBus.dispatch('annotationeditormodechanged', { source: {}, mode: 0 });
    await Promise.resolve();
    expect(navigated).toBe(false);

    eventBus.dispatch('annotationeditormodechanged', { source: viewer, mode: 0 });

    await navigating;
    await expect(committing).resolves.toMatchObject({ name: 'AbortError' });
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('stops navigation when neutral mode restoration fails', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const interaction = fixture.viewport.annotationInteraction;
    if (eventBus === undefined || viewer === undefined || interaction === null) {
      throw new Error('Expected a mounted PDF annotation runtime.');
    }
    const uiManager = annotationManager();
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    stubCurrentSelection(fixture.viewport.selectionObserver);
    const committing = interaction
      .commitSelection('current', { kind: 'highlight', color: '#ffd400' })
      .catch((cause: unknown) => cause);
    await vi.waitFor(() => {
      expect(uiManager.highlightSelection).toHaveBeenCalledOnce();
    });
    const failure = new Error('neutral mode setter failed before navigation');
    Object.defineProperty(viewer, 'annotationEditorMode', {
      configurable: true,
      get: () => 9,
      set: () => {
        throw failure;
      },
    });
    const invalidate = vi.spyOn(fixture.viewport.selectionObserver, 'invalidate');

    await expect(fixture.viewport.goTo({ pageIndex: 1 })).rejects.toBe(failure);
    await expect(committing).resolves.toBe(failure);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('preserves selection on page paint and routes only text-layer identity events', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    if (eventBus === undefined) throw new Error('Expected a fake event bus.');
    const observer = (
      fixture.viewport as unknown as {
        readonly selectionObserver: {
          handleTextLayerRendered(pageIndex: number): void;
          invalidate(): void;
        };
      }
    ).selectionObserver;
    const invalidate = vi.spyOn(observer, 'invalidate');
    const handleTextLayerRendered = vi.spyOn(observer, 'handleTextLayerRendered');

    eventBus.dispatch('pagerendered', { pageNumber: 1 });
    eventBus.dispatch('pagerendered', { pageNumber: 2 });
    eventBus.dispatch('textlayerrendered', { pageNumber: 1 });
    eventBus.dispatch('textlayerrendered', { pageNumber: 3 });
    eventBus.dispatch('textlayerrendered', { pageNumber: 'invalid' });

    expect(invalidate).not.toHaveBeenCalled();
    expect(handleTextLayerRendered.mock.calls).toEqual([[0], [2]]);
  });

  it('invalidates selection on zoom layout navigation color change and session change', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    if (eventBus === undefined) throw new Error('Expected a fake event bus.');
    const observer = (
      fixture.viewport as unknown as { readonly selectionObserver: { invalidate(): void } }
    ).selectionObserver;
    const invalidate = vi.spyOn(observer, 'invalidate');

    eventBus.dispatch('pagesinit', {});
    let previousCalls = invalidate.mock.calls.length;
    fixture.viewport.setScale(1.5);
    expect(invalidate.mock.calls.length).toBeGreaterThan(previousCalls);
    previousCalls = invalidate.mock.calls.length;
    fixture.viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    expect(invalidate.mock.calls.length).toBeGreaterThan(previousCalls);
    previousCalls = invalidate.mock.calls.length;
    await fixture.viewport.goTo({ pageIndex: 1 });
    expect(invalidate.mock.calls.length).toBeGreaterThan(previousCalls);
    previousCalls = invalidate.mock.calls.length;
    fixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#5b4636',
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });
    eventBus.dispatch('pagesinit', {});
    expect(invalidate.mock.calls.length).toBeGreaterThan(previousCalls);
    previousCalls = invalidate.mock.calls.length;
    observer.invalidate(); // session change

    expect(invalidate.mock.calls).toHaveLength(previousCalls + 1);
  });

  it('clears pending and finalized selection across a color change', async () => {
    const pendingFixture = await mountedViewport(3);
    const pendingBus = pendingFixture.runtime.state.eventBus;
    if (pendingBus === undefined) throw new Error('Expected a fake event bus.');
    const pendingEvents: Array<PdfTextSelection | null> = [];
    pendingFixture.viewport.selectionObserver.onSelection((selection) => {
      pendingEvents.push(selection);
    });
    pendingBus.dispatch('pagesinit', {});
    schedulePointerSelection(pendingFixture.host);

    pendingFixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#5b4636',
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });
    pendingBus.dispatch('pagesinit', {});
    const pendingEventCount = pendingEvents.length;
    await nextFrame();

    expect(pendingEventCount).toBeGreaterThan(0);
    expect(pendingEvents).toHaveLength(pendingEventCount);
    expect(pendingEvents.every((selection) => selection === null)).toBe(true);
    await pendingFixture.viewport.destroy();
    pendingFixture.host.remove();

    const finalizedFixture = await mountedViewport(3);
    const finalizedBus = finalizedFixture.runtime.state.eventBus;
    if (finalizedBus === undefined) throw new Error('Expected a fake event bus.');
    const finalizedEvents: Array<PdfTextSelection | null> = [];
    finalizedFixture.viewport.selectionObserver.onSelection((selection) => {
      finalizedEvents.push(selection);
    });
    finalizedBus.dispatch('pagesinit', {});
    schedulePointerSelection(finalizedFixture.host);
    await nextFrame();
    const finalizedIndex = finalizedEvents.findIndex((selection) => selection !== null);
    const finalized = finalizedEvents[finalizedIndex];
    if (finalized === null || finalized === undefined)
      throw new Error('Expected a finalized viewport selection.');

    finalizedFixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#5b4636',
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });
    finalizedBus.dispatch('pagesinit', {});
    const finalizedEventCount = finalizedEvents.length;
    await nextFrame();

    expect(finalizedEventCount).toBeGreaterThan(finalizedIndex + 1);
    expect(finalizedEvents).toHaveLength(finalizedEventCount);
    expect(finalizedEvents[finalizedIndex]).toBe(finalized);
    expect(finalizedEvents.slice(finalizedIndex + 1).every((selection) => selection === null)).toBe(
      true,
    );
    expect(finalizedFixture.viewport.selectionObserver.validate(finalized.token)).toBe('stale');
    await finalizedFixture.viewport.destroy();
    finalizedFixture.host.remove();
  });

  it('destroys the selection observer with the viewport lifecycle', async () => {
    const fixture = await mountedViewport(3);
    const observer = (
      fixture.viewport as unknown as { readonly selectionObserver: { destroy(): void } }
    ).selectionObserver;
    const destroy = vi.spyOn(observer, 'destroy');
    const listener = vi.fn<(selection: PdfTextSelection | null) => void>();
    fixture.viewport.selectionObserver.onSelection(listener);
    schedulePointerSelection(fixture.host);

    await fixture.viewport.destroy();
    await nextFrame();

    expect(destroy).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
    fixture.host.remove();
  });

  it('marks only the successfully rendered page canvas as usable', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const first = fixture.host.querySelector<HTMLElement>('[data-page-number="1"]');
    const second = fixture.host.querySelector<HTMLElement>('[data-page-number="2"]');
    if (eventBus === undefined || first === null || second === null)
      throw new Error('Expected mounted PDF pages and event bus.');
    const firstCanvas = first.createEl('canvas');
    const secondCanvas = second.createEl('canvas');

    eventBus.dispatch('pagerendered', { pageNumber: 1 });
    eventBus.dispatch('pagerendered', { pageNumber: 2 });
    eventBus.dispatch('pagerendered', { pageNumber: 2, error: new Error('render failed') });

    expect(firstCanvas.dataset['abyssPageRendered']).toBe('true');
    expect(secondCanvas.dataset['abyssPageRendered']).toBeUndefined();
  });

  it('does not expose an annotation editor for a read-only qualified document', async () => {
    const documentProxy = pdf(3);
    const runtime = viewerRuntime();
    const viewport = new PdfDocumentViewport(
      documentProxy,
      runtime.module,
      new PdfTextSearch(documentProxy),
      {
        annotationCapabilities: {
          editing: {} as never,
          readOnlyReason: {
            code: 'signed-document',
            message: 'Signed PDF documents are opened read-only to preserve signatures.',
          },
          types: {} as never,
        },
        sourcePath: 'Books/Signed.pdf',
      },
    );
    const host = createDiv();
    host.setCssProps({ '--background-primary': '#fafafa', '--text-normal': '#202020' });

    await viewport.mount(host);

    expect(viewport.annotationEditor).toBeNull();
    expect(viewport.annotationCapabilities.readOnlyReason?.code).toBe('signed-document');
    const viewer = runtime.state.viewer;
    const root = host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (viewer === undefined || root === null)
      throw new Error('Expected mounted read-only viewer.');
    const annotation = root
      .createDiv({ cls: 'annotationLayer' })
      .createEl('section', { cls: 'highlightAnnotation' });
    annotation.dataset['annotationId'] = 'signed-highlight';
    annotation.click();
    await Promise.resolve();
    expect(viewer.annotationEditorRequests).toEqual([]);

    await viewport.destroy();
    host.remove();
  });

  it('constructs the public PDF.js viewer stack with text, annotations, and bounded canvases', async () => {
    beginPluginActivation();
    endPluginActivation();
    const fixture = await mountedViewport();
    const viewer = fixture.runtime.state.viewer;
    if (viewer === undefined) throw new Error('Expected a fake viewer.');

    expect(viewer.pageColors).toBeNull();
    expect(viewer.options).toMatchObject({
      textLayerMode: 1,
      annotationMode: 2,
      annotationEditorMode: 0,
      annotationEditorHighlightColors:
        'yellow=#ffd400,red=#ff6666,green=#5fb236,blue=#2ea8e5,purple=#a28ae5,magenta=#e56eee,orange=#f19837,gray=#aaaaaa',
      enablePermissions: true,
      supportsPinchToZoom: true,
      maxCanvasPixels: 16_777_216,
    });
    const commentManager = viewer.options.commentManager;
    expect(commentManager).toBeTypeOf('object');
    expect((commentManager as { dialogElement?: unknown }).dialogElement).toBeInstanceOf(
      HTMLElement,
    );
    expect((commentManager as { showDialog?: unknown }).showDialog).toBeTypeOf('function');
    expect(fixture.runtime.state.linkService?.viewer).toBe(viewer);
    expect(viewer.documents).toEqual([fixture.documentProxy]);
    expect(viewer.findDocumentsBeforeViewerOwnership).toEqual([[]]);
    expect(fixture.host.querySelectorAll('.page')).toHaveLength(3);
    expect(
      fixture.host.querySelector('.pdfViewerContainer')?.getAttribute('data-pinch-capable'),
    ).toBe('true');
    fixture.runtime.state.eventBus?.dispatch('textlayerrendered', { pageNumber: 1 });
    fixture.runtime.state.eventBus?.dispatch('pagerendered', { pageNumber: 1 });
    fixture.runtime.state.eventBus?.dispatch('textlayerrendered', { pageNumber: 2 });
    fixture.runtime.state.eventBus?.dispatch('pagerendered', { pageNumber: 2 });
    const annotationImage = createEl('img');
    annotationImage.src = 'annotation-comment.svg';
    fixture.host.querySelector<HTMLElement>('.page[data-page-number="1"]')?.append(annotationImage);
    const annotationLayerEvents: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => annotationLayerEvents.push(event));
    fixture.runtime.state.eventBus?.dispatch('annotationlayerrendered', { pageNumber: 1 });
    expect(annotationImage.src).toBe('data:image/svg+xml;base64,Y29tbWVudA==');
    expect(annotationLayerEvents).toContainEqual({
      type: 'annotation-layer-rendered',
      pageIndex: 0,
    });
    const marks = readerPerformanceSnapshot().marks.map(({ name }) => name);
    expect(marks).toEqual(expect.arrayContaining(['first-text-layer', 'first-usable-page']));
    expect(marks.filter((name) => name === 'text-layer')).toHaveLength(2);
    expect(marks.filter((name) => name === 'usable-page')).toHaveLength(2);
  });

  it('routes successful native comment mutation to dirty autosave and failures to a viewport event', async () => {
    const fixture = await mountedViewport(3);
    const viewer = fixture.runtime.state.viewer;
    const eventBus = fixture.runtime.state.eventBus;
    const annotationEditor = fixture.viewport.annotationEditor;
    if (viewer === undefined || eventBus === undefined || annotationEditor === null)
      throw new Error('Expected mounted native annotation runtime.');
    const dirty = vi.fn();
    annotationEditor.onDirty(dirty);
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    if (root === null) throw new Error('Expected PDF root.');
    const nativeNode = root
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor selectedEditor' });
    nativeNode.id = 'native-highlight';
    vi.spyOn(nativeNode, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 20, width: 100, x: 10, y: 20 }),
    );
    const native = {
      comment: 'Original',
      elementBeforePopup: nativeNode,
      editorType: 'highlight',
      getData: () => ({ color: [255, 212, 0], contentsObj: { str: 'Original' } }),
      mode: 9,
      propertiesToUpdate: [],
      select: vi.fn(),
      uid: 'native-highlight',
    };
    const uiManager = {
      ...annotationManager(),
      deleteComment: vi.fn(),
      firstSelectedEditor: native,
      getEditor: vi.fn((id: string) => (id === 'native-highlight' ? native : undefined)),
      setSelected: vi.fn(),
    };
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager });
    const focused: Array<readonly DocumentAnnotation[]> = [];
    fixture.viewport.annotationInteraction?.onAnnotationFocus((focus) => {
      if (focus !== null) focused.push(focus.annotations);
    });

    (
      viewer.options.commentManager as { focusFromPointer(target: EventTarget | null): void }
    ).focusFromPointer(nativeNode);
    await vi.waitFor(() => {
      expect(focused).toHaveLength(1);
    });
    const annotations = focused[0];
    if (annotations === undefined) throw new Error('Expected normalized native focus.');
    expect(
      fixture.viewport.annotationInteraction?.updateAnnotations({
        annotations,
        comment: 'Updated',
      }),
    ).toBe(true);
    await vi.waitFor(() => {
      expect(dirty).toHaveBeenCalledWith(true);
    });

    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    Object.defineProperty(native, 'comment', {
      configurable: true,
      get: () => 'Original',
      set: () => {
        throw new Error('comment setter rejected');
      },
    });
    expect(
      fixture.viewport.annotationInteraction?.updateAnnotations({
        annotations,
        comment: 'Rejected',
      }),
    ).toBe(false);

    await vi.waitFor(() => {
      expect(events.some((event) => event.type === 'annotation-mutation-error')).toBe(true);
    });
    const failure = events.find((event) => event.type === 'annotation-mutation-error');
    expect(failure?.type).toBe('annotation-mutation-error');
    if (failure?.type !== 'annotation-mutation-error')
      throw new Error('Expected native annotation mutation failure.');
    expect(failure.action).toBe('save-comment');
    expect(failure.cause).toMatchObject({ message: 'comment setter rejected' });
    expect(dirty).toHaveBeenCalledTimes(1);
  });

  it('maps only the supported PDF.js viewer events into core viewport events', async () => {
    const fixture = await mountedViewport(3);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const eventBus = fixture.runtime.state.eventBus;
    if (eventBus === undefined) throw new Error('Expected a fake event bus.');

    eventBus.dispatch('pagechanging', { pageNumber: 2 });
    eventBus.dispatch('scalechanging', { scale: 1.5, presetValue: undefined });
    eventBus.dispatch('scalechanging', { scale: 1.2, presetValue: 'page-width' });
    eventBus.dispatch('scalechanging', { scale: 0.9, presetValue: 'page-height' });

    expect(events).toEqual([
      { type: 'page-change', pageIndex: 1 },
      { type: 'scale-change', scale: 1.5 },
      { type: 'geometry-change', reason: 'scale' },
      { type: 'scale-change', scale: 'page-width' },
      { type: 'geometry-change', reason: 'scale' },
      { type: 'scale-change', scale: 'page-height' },
      { type: 'geometry-change', reason: 'scale' },
    ]);
  });

  it('delegates navigation and focus while applying the latest initial scale', async () => {
    const fixture = await mountedViewport(4);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || viewer === undefined || linkService === undefined) {
      throw new Error('Expected viewer components.');
    }

    await fixture.viewport.goTo({ pageIndex: 2 });
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 1,
      x: 12,
    });
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 0,
      y: 24,
    });
    fixture.viewport.setScale(1.75);
    fixture.viewport.setScale('page-fit');
    fixture.viewport.focus();
    eventBus.dispatch('pagesinit', {});

    expect(linkService.pages).toEqual([]);
    expect(linkService.positions).toEqual([[1, 0, 56]]);
    expect(viewer.currentScale).toBe(1);
    expect(viewer.currentScaleValue).toBe('page-fit');
    expect(viewer.focus).toHaveBeenCalledOnce();
  });

  it('converts top-left coordinate space to PDF bottom-left without shifting absolute crop x', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockResolvedValue({
      rotate: 0,
      view: [10, 20, 610, 820],
    } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    eventBus.dispatch('pagesinit', {});

    await fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });

    expect(linkService.positions).toEqual([[1, 20, 803]]);
  });

  it('leaves room above bottom-left destinations', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    eventBus.dispatch('pagesinit', {});

    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });

    expect(linkService.positions).toEqual([[1, 20, 81]]);
  });

  it('clamps the navigation margin at the top of the page for both coordinate systems', async () => {
    const fixture = await mountedViewport(3);
    const { eventBus, linkService } = fixture.runtime.state;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest configures the mock.
    vi.mocked(fixture.documentProxy.getPage).mockResolvedValue({
      view: [0, 0, 600, 800],
    } as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    eventBus.dispatch('pagesinit', {});
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 0,
      y: 490,
    });
    await fixture.viewport.goTo({ coordinateSpace: 'page-points-top-left', pageIndex: 0, y: 12 });
    expect(linkService.positions).toEqual([
      [1, 0, 500],
      [1, 0, 800],
    ]);
  });

  it('reports the reading line from the first visible page as scrolling moves within a page', async () => {
    const fixture = await mountedViewport(3);
    const { eventBus } = fixture.runtime.state;
    if (eventBus === undefined) throw new Error('Expected viewer components.');
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    for (const top of [Number.NaN, 700, 700, 210]) {
      eventBus.dispatch('updateviewarea', { location: { pageNumber: 2, top } });
    }
    expect(events).toEqual(
      [666, 176].map((y) => ({
        type: 'reading-position',
        location: { coordinateSpace: 'pdf-points-bottom-left', pageIndex: 1, y },
      })),
    );
    const location = fixture.viewport.resumeLocation;
    if (location === null) throw new Error('Expected the visible location');
    eventBus.dispatch('pagesinit', {});
    await fixture.viewport.goTo(location);
    expect(fixture.runtime.state.linkService?.positions).toEqual([[2, 0, 210]]);
  });

  it('tracks the first visible page in points and signals motion even when PDF top is unchanged', async () => {
    const { viewport, root, viewer, eventBus, host } = await readingViewport();
    eventBus.dispatch('pagesinit', {});
    viewer.currentPageNumber = 3;
    const anchors: Array<DocumentLocation | null> = [];
    viewport.onEvent((event) => {
      if (event.type === 'reading-position') anchors.push(viewport.readingAnchor);
    });
    for (const top of [1396, 1396, 1416]) {
      root.scrollTop = top;
      root.dispatchEvent(new Event('scroll'));
      eventBus.dispatch('updateviewarea', { location: { pageNumber: 2, top: 20 } });
    }
    expect(anchors).toEqual([
      { coordinateSpace: 'page-points-top-left', pageIndex: 1, y: 184.5 },
      { coordinateSpace: 'page-points-top-left', pageIndex: 1, y: 194.5 },
    ]);
    host.remove();
    expect(viewport.readingAnchor).toEqual(anchors[1]);
  });

  it('reads scrollTop before the queued scroll event and keeps the last offset while hidden', async () => {
    const { viewport, root, eventBus } = await readingViewport();
    eventBus.dispatch('pagesinit', {});
    root.scrollTop = 1396;
    const expected = { coordinateSpace: 'page-points-top-left', pageIndex: 1, y: 184.5 };
    expect(viewport.readingAnchor).toEqual(expected);
    vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(0);
    root.scrollTop = 0;
    root.dispatchEvent(new Event('scroll'));
    expect(viewport.readingAnchor).toEqual(expected);
  });

  it('resumes a restored tab at its exact point despite a stale first-page view area', async () => {
    const { viewport, root, eventBus, linkService } = await readingViewport();
    const position = { coordinateSpace: 'page-points-top-left', pageIndex: 1, y: 60 } as const;
    eventBus.dispatch('pagesinit', {});
    eventBus.dispatch('updateviewarea', { location: { pageNumber: 1, top: 820 } });
    viewport.restoreReadingAnchor(position);
    vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(0);
    expect(viewport.resumeLocation).toEqual(position);
    expect(viewport.readingAnchor).toBeNull();
    vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(600);
    await viewport.goTo(position, { passive: true });
    expect(linkService.positions).toEqual([
      [2, 70, 20],
      [2, 70, 20],
    ]);
    expect(viewport.readingAnchor).toBeNull();
  });

  it('does not mark initial layout, scale changes, live refresh or hidden views as movement', async () => {
    const { viewport, eventBus, root, linkService } = await readingViewport();
    root.scrollTop = 1027;
    eventBus.dispatch('pagesinit', {});
    eventBus.dispatch('updateviewarea', { location: { pageNumber: 2, top: 700 } });
    expect(viewport.readingAnchor).toBeNull();
    root.scrollTop = 1230;
    eventBus.dispatch('scalechanging', { scale: 1.5 });
    root.dispatchEvent(new Event('scroll'));
    expect(viewport.readingAnchor).toBeNull();
    vi.spyOn(linkService, 'goToXY').mockImplementation(() => {
      root.scrollTop = 1400;
    });
    await viewport.goTo(
      { coordinateSpace: 'pdf-points-bottom-left', pageIndex: 1, y: 50 },
      { passive: true },
    );
    root.dispatchEvent(new Event('scroll'));
    expect(viewport.readingAnchor).toBeNull();
    vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(0);
    root.scrollTop = 0;
    expect(viewport.readingAnchor).toBeNull();
  });

  it('ignores a scroll clamped by a taller pane before its resize callback runs', async () => {
    const { viewport, root, eventBus } = await readingViewport();
    root.scrollTop = 1700;
    eventBus.dispatch('pagesinit', {});
    vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(800);
    root.scrollTop = 1500;
    root.dispatchEvent(new Event('scroll'));
    expect(viewport.readingAnchor).toBeNull();
    root.scrollTop = 1400;
    expect(viewport.readingAnchor?.y).toBe(186.5);
  });

  it.each([
    { settled: 120, initialTop: 1147, afterScroll: 50 },
    { settled: 40, initialTop: 1067, afterScroll: 10 },
  ])(
    'keeps a 120px restore settled at $settled px passive as earlier pages change height',
    async ({ settled, initialTop, afterScroll }) => {
      const { viewport, root, eventBus, first, linkService } = await readingViewport();
      vi.spyOn(root, 'scrollHeight', 'get').mockReturnValue(initialTop + 600);
      vi.spyOn(linkService, 'goToXY').mockImplementation((_page, x) => {
        root.scrollTop = Math.min(first.y + (x - 10) * 2, root.scrollHeight - root.clientHeight);
      });
      eventBus.dispatch('pagesinit', {});
      viewport.restoreReadingAnchor({
        coordinateSpace: 'page-points-top-left',
        pageIndex: 1,
        y: 60,
      });
      expect(root.scrollTop).toBe(initialTop);
      first.y += 400;
      vi.spyOn(root, 'scrollHeight', 'get').mockReturnValue(initialTop + 1000);
      root.scrollTop += 400;
      eventBus.dispatch('pagesloaded', {});
      expect(viewport.readingAnchor).toBeNull();
      expect(root.scrollTop - first.y).toBe(settled);
      root.scrollTop -= 20;
      expect(viewport.readingAnchor?.y).toBe(afterScroll);
    },
  );

  it.each(['dispatched', 'queued'])(
    'keeps a %s scroll when a resize follows the opening restore',
    async (delivery) => {
      let resize!: () => void;
      class Resize {
        constructor(callback: ResizeObserverCallback) {
          resize = () => {
            callback([], this as unknown as ResizeObserver);
          };
        }

        readonly observe = vi.fn();
        readonly disconnect = vi.fn();
      }
      vi.stubGlobal('ResizeObserver', Resize);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const { viewport, root, eventBus, linkService } = await readingViewport();
      vi.spyOn(root, 'scrollHeight', 'get').mockReturnValue(3000);
      vi.spyOn(linkService, 'goToXY').mockImplementation(() => {
        root.scrollTop = 1147;
      });
      eventBus.dispatch('pagesinit', {});
      viewport.restoreReadingAnchor({
        coordinateSpace: 'page-points-top-left',
        pageIndex: 1,
        y: 60,
      });
      root.scrollTop = 1347;
      if (delivery === 'dispatched') root.dispatchEvent(new Event('scroll'));
      vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(720);
      resize();
      await nextFrame();
      expect(root.scrollTop).toBe(1347);
      expect(viewport.readingAnchor?.y).toBe(160);
    },
  );

  it.each(['page-points-top-left', 'pdf-points-bottom-left'] as const)(
    'uses the real crop for a %s jump to an unloaded page',
    async (coordinateSpace) => {
      const { viewport, eventBus, documentProxy, page, geometry, linkService } =
        await readingViewport();
      const actual = { view: [0, 0, 600, 1200] } as Awaited<
        ReturnType<PDFDocumentProxy['getPage']>
      >;
      vi.spyOn(documentProxy, 'getPage').mockResolvedValue(actual);
      page.pdfPage = null;
      Object.assign(page, {
        setPdfPage(loaded: object) {
          page.pdfPage = loaded;
          geometry.rawDims.pageHeight = 1200;
        },
      });
      eventBus.dispatch('pagesinit', {});
      await viewport.goTo({ coordinateSpace, pageIndex: 1, x: 10, y: 1000 });
      expect(page.pdfPage).toBe(actual);
      expect(linkService.positions[0]?.[2]).toBe(
        coordinateSpace === 'page-points-top-left' ? 232 : 1032,
      );
    },
  );

  it.each([false, true])(
    'prepares internal PDF links before PDF.js computes XYZ (superseded=%s)',
    async (superseded) => {
      const { viewport, eventBus, documentProxy, viewer, page } = await readingViewport();
      const loading = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
      vi.spyOn(documentProxy, 'getPage').mockReturnValue(loading.promise);
      page.pdfPage = null;
      eventBus.dispatch('pagesinit', {});
      const request = { pageNumber: 2, destArray: [1, { name: 'XYZ' }, 12, 1000, null] };
      viewer.scrollPageIntoView(request);
      expect(viewer.destinations).not.toHaveBeenCalled();
      if (superseded) await viewport.goTo({ pageIndex: 0 });
      const actual = { view: [0, 0, 600, 1200] } as Awaited<
        ReturnType<PDFDocumentProxy['getPage']>
      >;
      loading.resolve(actual);
      await nextFrame();
      expect(page.pdfPage).toBe(superseded ? null : actual);
      if (superseded) expect(viewer.destinations).not.toHaveBeenCalled();
      else expect(viewer.destinations).toHaveBeenCalledExactlyOnceWith(request);
    },
  );

  it('loads the target geometry before restoring a page with a different crop from page one', async () => {
    const { viewport, eventBus, root, page, geometry, linkService } = await readingViewport();
    page.pdfPage = null;
    Object.assign(page, {
      setPdfPage(loaded: object) {
        page.pdfPage = loaded;
        Object.assign(geometry, {
          scale: 1.5,
          convertToPdfPoint: (x: number, y: number) => [10 + x / 1.5, 820 - y / 1.5],
        });
      },
    });
    eventBus.dispatch('pagesinit', {});
    viewport.restoreReadingAnchor({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      y: 180,
    });
    await vi.waitFor(() => {
      expect(linkService.positions).toEqual([[2, 10, 640]]);
    });
    root.scrollTop = 1387;
    eventBus.dispatch('pagesloaded', {});
    expect(linkService.positions).toHaveLength(1);
    expect(viewport.readingAnchor?.y).toBe(240);
  });

  it('restores a rotated crop after pagesinit at a new scale without applying the outline margin', async () => {
    const { viewport, geometry, eventBus, linkService, root } = await readingViewport();
    viewport.restoreReadingAnchor({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      y: 184.5,
    });
    expect(linkService.positions).toEqual([]);
    geometry.scale = 3;
    const navigate = linkService.goToXY.bind(linkService);
    vi.spyOn(linkService, 'goToXY').mockImplementation((number, x, y) => {
      navigate(number, x, y);
      root.scrollTop = 1581;
    });
    eventBus.dispatch('pagesinit', {});
    await vi.waitFor(() => {
      expect(linkService.positions).toEqual([[2, 194.5, 20]]);
    });
    root.dispatchEvent(new Event('scroll'));
    expect(viewport.readingAnchor).toBeNull();
    root.scrollTop = 1627;
    root.dispatchEvent(new Event('scroll'));
    eventBus.dispatch('pagesloaded', {});
    expect(linkService.positions).toHaveLength(1);
    expect(viewport.readingAnchor?.y).toBe(200);
  });

  it('keeps an explicit page turn in paged mode even if scrollTop stays zero', async () => {
    const { viewport, eventBus, first } = await readingViewport();
    first.id = 1;
    first.y = 0;
    viewport.setLayout({ pages: 'single', scrolling: 'page-by-page' });
    eventBus.dispatch('pagesinit', {});
    first.id = 2;
    await viewport.goTo({ pageIndex: 1 });
    eventBus.dispatch('updateviewarea', { location: { pageNumber: 2, top: 820 } });
    expect(viewport.readingAnchor).toEqual({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      y: 0,
    });
  });

  it('cancels a pending restore before explicit navigation awaits editor cleanup', async () => {
    const { viewport, eventBus, linkService } = await readingViewport();
    viewport.restoreReadingAnchor({ coordinateSpace: 'page-points-top-left', pageIndex: 1, y: 42 });
    const navigation = viewport.goTo({ pageIndex: 2 });
    eventBus.dispatch('pagesinit', {});
    await navigation;
    expect(linkService.positions).toEqual([]);
    expect(linkService.pages).toEqual([3]);
  });

  it('lets an explicit search step supersede a queued restore', async () => {
    const { viewport, eventBus, linkService } = await readingViewport();
    viewport.restoreReadingAnchor({ pageIndex: 1 });
    viewport.search('needle');
    viewport.searchAgain('next');
    eventBus.dispatch('pagesinit', {});
    expect(linkService.positions).toEqual([]);
  });

  it.each(['navigation', 'scroll', 'queued scroll', 'destroy'])(
    'drops late restore geometry after %s',
    async (action) => {
      const { viewport, eventBus, linkService, page, root, documentProxy } =
        await readingViewport();
      const loading = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
      const getPage = vi.spyOn(documentProxy, 'getPage').mockReturnValue(loading.promise);
      page.pdfPage = null;
      eventBus.dispatch('pagesinit', {});
      viewport.restoreReadingAnchor({
        coordinateSpace: 'page-points-top-left',
        pageIndex: 1,
        y: 42,
      });
      expect(getPage).toHaveBeenCalledWith(2);
      if (action === 'navigation') await viewport.goTo({ pageIndex: 2 });
      if (action === 'destroy') await viewport.destroy();
      if (action === 'queued scroll') root.scrollTop = 1416;
      if (action === 'scroll') {
        root.scrollTop = 1416;
        root.dispatchEvent(new Event('scroll'));
      }
      loading.resolve({} as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
      await nextFrame();
      expect(linkService.positions).toEqual([]);
    },
  );

  it('lets only the latest deferred top-left navigation reach PDF.js', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const firstPage = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    const secondPage = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockImplementation((pageNumber) =>
      pageNumber === 1 ? firstPage.promise : secondPage.promise,
    );
    eventBus.dispatch('pagesinit', {});

    const first = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledOnce();
    });
    const second = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      x: 40,
      y: 60,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledTimes(2);
    });
    secondPage.resolve({ view: [0, 0, 600, 900] } as Awaited<
      ReturnType<PDFDocumentProxy['getPage']>
    >);
    await second;
    firstPage.resolve({ view: [0, 0, 595, 842] } as Awaited<
      ReturnType<PDFDocumentProxy['getPage']>
    >);
    await first;

    expect(linkService.positions).toEqual([[2, 40, 872]]);
  });

  it('does not let deferred top-left navigation overtake a newer bottom-left destination', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockReturnValueOnce(page.promise);
    eventBus.dispatch('pagesinit', {});

    const first = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledOnce();
    });
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 2,
      x: 70,
      y: 80,
    });
    page.resolve({ view: [0, 0, 595, 842] } as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    await first;

    expect(linkService.positions).toEqual([[3, 70, 112]]);
  });

  it('settles a stale deferred page rejection quietly after a newer destination wins', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockReturnValueOnce(page.promise);
    eventBus.dispatch('pagesinit', {});

    const stale = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledOnce();
    });
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 2,
      x: 70,
      y: 80,
    });
    page.reject(new Error('stale crop lookup failed'));

    await expect(stale).resolves.toBeUndefined();
    expect(linkService.positions).toEqual([[3, 70, 112]]);
  });

  it('settles a stale malformed page quietly after a newer destination wins', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockReturnValueOnce(page.promise);
    eventBus.dispatch('pagesinit', {});

    const stale = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledOnce();
    });
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 2,
      x: 70,
      y: 80,
    });
    page.resolve({ view: [0, 0, 595] } as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);

    await expect(stale).resolves.toBeUndefined();
    expect(linkService.positions).toEqual([[3, 70, 112]]);
  });

  it('rejects a current coordinate lookup failure without navigating', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const cause = new Error('current crop lookup failed');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockRejectedValueOnce(cause);
    eventBus.dispatch('pagesinit', {});

    await expect(
      fixture.viewport.goTo({
        coordinateSpace: 'page-points-top-left',
        pageIndex: 0,
        x: 20,
        y: 49,
      }),
    ).rejects.toBe(cause);
    expect(linkService.positions).toEqual([]);
  });

  it('does not navigate when a deferred coordinate lookup resolves after destroy', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockReturnValueOnce(page.promise);
    eventBus.dispatch('pagesinit', {});
    const navigation = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledOnce();
    });

    await fixture.viewport.destroy();
    page.resolve({ view: [0, 0, 595, 842] } as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    await navigation;

    expect(linkService.positions).toEqual([]);
  });

  it.each([0, 90, 180, 270])(
    'keeps the same top-left PDF destination at rotation %i without rotating twice',
    async (rotation) => {
      const fixture = await mountedViewport(3);
      const eventBus = fixture.runtime.state.eventBus;
      const linkService = fixture.runtime.state.linkService;
      if (eventBus === undefined || linkService === undefined)
        throw new Error('Expected viewer components.');
      // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
      vi.mocked(fixture.documentProxy.getPage).mockResolvedValue({
        rotate: rotation,
        view: [0, 0, 595, 842],
      } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
      eventBus.dispatch('pagesinit', {});

      await fixture.viewport.goTo({
        coordinateSpace: 'page-points-top-left',
        pageIndex: 0,
        x: 20,
        y: 49,
      });

      expect(linkService.positions).toEqual([[1, 20, 825]]);
    },
  );

  it('maps every pages and scrolling combination through public PDF.js setters', async () => {
    const fixture = await mountedViewport(8);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    eventBus.dispatch('pagesinit', {});
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    viewer.currentPageNumber = 4;

    const cases = [
      [{ pages: 'single', scrolling: 'continuous' }, 0, 0],
      [{ pages: 'facing', scrolling: 'continuous' }, 1, 0],
      [{ pages: 'single', scrolling: 'page-by-page' }, 0, 3],
      [{ pages: 'facing', scrolling: 'page-by-page' }, 1, 3],
    ] as const;
    for (const [layout, spreadMode, scrollMode] of cases) {
      fixture.viewport.setLayout(layout);
      expect(viewer.spreadMode).toBe(spreadMode);
      expect(viewer.scrollMode).toBe(scrollMode);
      expect(viewer.currentPageNumber).toBe(4);
    }
    expect(events.filter((event) => event.type === 'geometry-change')).toEqual(
      cases.map(() => ({ type: 'geometry-change', reason: 'layout' })),
    );
  });

  it('coalesces pre-pagesinit location, scale, and layout so the latest requests win', async () => {
    const fixture = await mountedViewport(8);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || viewer === undefined || linkService === undefined) {
      throw new Error('Expected viewer state.');
    }

    await fixture.viewport.goTo({ pageIndex: 2 });
    await fixture.viewport.goTo({ pageIndex: 5 });
    fixture.viewport.setScale(1.25);
    fixture.viewport.setScale(1.75);
    fixture.viewport.setLayout({ pages: 'single', scrolling: 'continuous' });
    fixture.viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });

    expect(linkService.pages).toEqual([]);
    eventBus.dispatch('pagesinit', {});

    expect(linkService.pages).toEqual([6]);
    expect(viewer.currentScale).toBe(1.75);
    expect(viewer.spreadMode).toBe(1);
    expect(viewer.scrollMode).toBe(3);
  });

  it('computes Fit height numerically from the current public page viewport and rotation', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    const getViewport = vi.fn(({ scale, rotation }: { scale: number; rotation: number }) => ({
      width: (rotation % 180 === 0 ? 600 : 800) * scale,
      height: (rotation % 180 === 0 ? 800 : 600) * scale,
    }));
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is inspected, never invoked detached
    const getPage = vi.mocked(fixture.documentProxy.getPage);
    getPage.mockResolvedValue({
      rotate: 90,
      getViewport,
    } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    Object.defineProperty(viewer.options.container, 'clientHeight', {
      configurable: true,
      value: 1_005,
    });
    viewer.currentPageNumber = 2;
    viewer.pagesRotation = 90;
    eventBus.dispatch('pagesinit', {});

    fixture.viewport.setScale('page-height');

    await vi.waitFor(() => {
      expect(viewer.currentScale).toBeCloseTo(0.9375, 5);
    });
    expect(getPage).toHaveBeenLastCalledWith(2);
    expect(getViewport).toHaveBeenLastCalledWith({ scale: 4 / 3, rotation: 180 });
  });

  it('keeps a deferred Fit-height request through synchronous layout scale events', async () => {
    const fixture = await mountedViewport(3, {
      layoutScaleChange: { scale: 0.75, presetValue: 'page-width' },
    });
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockReturnValue(page.promise);
    Object.defineProperty(viewer.options.container, 'clientHeight', {
      configurable: true,
      value: 1_005,
    });
    eventBus.dispatch('pagesinit', {});

    fixture.viewport.setScale('page-height');
    fixture.viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    page.resolve({
      rotate: 0,
      getViewport: vi.fn(() => ({ width: 800, height: 800 })),
    } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);

    await vi.waitFor(() => {
      expect(viewer.currentScale).toBeCloseTo(1.25, 5);
    });
  });

  it('steps fit and numeric scales with PDF.js rounding and clamps at public bounds', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    eventBus.dispatch('pagesinit', {});

    viewer.currentScale = 1;
    fixture.viewport.stepScale(1);
    expect(viewer.currentScale).toBeCloseTo(1.1, 5);
    fixture.viewport.stepScale(-1);
    expect(viewer.currentScale).toBe(1);

    fixture.viewport.setScale(25);
    fixture.viewport.stepScale(1);
    expect(viewer.currentScale).toBe(25);
    fixture.viewport.setScale(0.1);
    fixture.viewport.stepScale(-1);
    expect(viewer.currentScale).toBeCloseTo(0.1, 5);
  });

  it.each([
    { pageIndex: 1 },
    { pageIndex: 1, coordinateSpace: 'page-points-top-left' as const, x: 30, y: 100 },
  ])(
    'keeps the link destination when the sidebar changes the fit scale before the next scroll frame (%o)',
    async (location) => {
      const { viewport, eventBus, viewer, documentProxy } = await readingViewport();
      vi.spyOn(documentProxy, 'getPage').mockResolvedValue({ view: [0, 0, 600, 800] } as Awaited<
        ReturnType<PDFDocumentProxy['getPage']>
      >);
      eventBus.dispatch('pagesinit', {});
      // PDF.js refits around the location from its last viewer update.
      let lastPage = viewer.currentPageNumber;
      viewer.update.mockImplementation(() => {
        lastPage = viewer.currentPageNumber;
      });
      Object.defineProperty(viewer, 'currentScaleValue', {
        configurable: true,
        get: () => 'page-width',
        set: () => {
          viewer.currentPageNumber = lastPage;
        },
      });
      await viewport.goTo(location);
      viewport.setScale('page-width');
      expect(viewer.currentPageNumber).toBe(2);
    },
  );

  it('waits for a hidden peer tab to become measurable before fitting and restoring', async () => {
    let resize!: (width: number) => void;
    class Resize {
      constructor(callback: ResizeObserverCallback) {
        this.observe = (target: Element) => {
          resize = (width) => {
            callback(
              [{ target, contentRect: { width, height: 600 } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          };
        };
      }
      readonly observe: (target: Element) => void;
      readonly disconnect = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', Resize);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { viewport, root, eventBus, viewer, linkService } = await readingViewport();
    const width = vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(0);
    viewport.restoreReadingAnchor({ pageIndex: 1, coordinateSpace: 'page-points-top-left', y: 60 });
    eventBus.dispatch('pagesinit', {});
    expect(viewer.currentScaleValue).toBe('auto');
    expect(linkService.positions).toEqual([]);
    resize(0);
    width.mockReturnValue(800);
    resize(800);
    await nextFrame();
    expect(viewer.currentScaleValue).toBe('page-width');
    expect(linkService.positions).toEqual([[2, 70, 20]]);
    expect(viewport.readingAnchor).toBeNull();
  });

  it('recomputes fit presets only while the host has area and disconnects on destroy', async () => {
    let resize: ((width?: number, height?: number) => void) | undefined;
    let observedTarget: Element | undefined;
    const observe = vi.fn((target: Element) => {
      observedTarget = target;
    });
    const disconnect = vi.fn();
    let scheduledFrame: FrameRequestCallback | undefined;
    const requestFrame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        scheduledFrame = callback;
        return 17;
      });
    const cancelFrame = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => undefined);
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resize = (width = 900, height = 700) => {
          if (observedTarget === undefined) throw new Error('Expected an observed viewport root.');
          callback(
            [
              {
                contentRect: { height, width },
                target: observedTarget,
              } as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          );
        };
      }

      readonly observe = observe;
      readonly disconnect = disconnect;
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    try {
      const fixture = await mountedViewport(4);
      const eventBus = fixture.runtime.state.eventBus;
      const viewer = fixture.runtime.state.viewer;
      if (eventBus === undefined || viewer === undefined || resize === undefined) {
        throw new Error('Expected viewer components and a resize observer.');
      }
      let hostHidden = false;
      let hostWidth = 900;
      let hostHeight = 700;
      Object.defineProperties(viewer.options.container, {
        clientHeight: { configurable: true, get: () => hostHeight },
        clientWidth: { configurable: true, get: () => hostWidth },
      });
      let currentScaleValue = 'page-width';
      const assignScale = vi.fn((value: string) => {
        currentScaleValue = value;
        if (hostHidden) console.error('offsetParent is not set -- cannot scroll');
      });
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      Object.defineProperty(viewer, 'currentScaleValue', {
        configurable: true,
        get: () => currentScaleValue,
        set: assignScale,
      });
      eventBus.dispatch('pagesinit', {});
      assignScale.mockClear();
      const events: ViewportEvent[] = [];
      fixture.viewport.onEvent((event) => events.push(event));

      resize();
      resize();

      expect(observe).toHaveBeenCalledWith(viewer.options.container, { box: 'border-box' });
      expect(requestFrame).toHaveBeenCalledOnce();
      expect(assignScale).not.toHaveBeenCalled();
      scheduledFrame?.(0);
      expect(assignScale).not.toHaveBeenCalled();
      // A soft keyboard changes height without changing the page-width scale.
      hostHeight = 350;
      resize(hostWidth, hostHeight);
      scheduledFrame?.(1);
      expect(assignScale).not.toHaveBeenCalled();
      expect(events).not.toContainEqual({ type: 'geometry-change', reason: 'refit' });
      hostWidth = 720;
      resize(hostWidth, hostHeight);
      scheduledFrame?.(2);
      expect(assignScale).toHaveBeenCalledWith('page-width');
      expect(events).toContainEqual({ type: 'geometry-change', reason: 'refit' });
      currentScaleValue = 'page-fit';
      assignScale.mockClear();
      resize();
      scheduledFrame?.(1);
      expect(assignScale).toHaveBeenCalledWith('page-fit');
      assignScale.mockClear();
      error.mockClear();

      resize();
      const staleFrame = scheduledFrame;
      hostHidden = true;
      hostWidth = 0;
      hostHeight = 0;
      staleFrame?.(2);
      expect(assignScale).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      resize(0, 0);

      hostHidden = false;
      hostWidth = 900;
      hostHeight = 700;
      viewer.update.mockClear();
      resize(900, 700);
      scheduledFrame?.(3);
      expect(viewer.update).toHaveBeenCalledOnce();
      expect(assignScale).toHaveBeenCalledExactlyOnceWith('page-fit');
      expect(error).not.toHaveBeenCalled();
      resize();
      await fixture.viewport.destroy();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(cancelFrame).toHaveBeenCalledWith(17);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('drops the extra canvas filter pass when the reading profile returns to neutral', async () => {
    const { host, viewport } = await mountedViewport();
    const root = host.querySelector<HTMLElement>('.pdfViewerContainer');
    const profile = { background: '#ffffff', foreground: '#222222', imageDim: 0, contrast: 1 };
    viewport.setReadingColors({ ...profile, brightness: 0.9 });
    expect(root?.hasAttribute('data-filter-canvas')).toBe(true);
    viewport.setReadingColors({ ...profile, brightness: 1 });
    expect(root?.hasAttribute('data-filter-canvas')).toBe(false);
    await viewport.destroy();
  });

  it('applies reading colors and turns a synchronous redraw failure into a page error', async () => {
    const fixture = await mountedViewport(3);
    const viewer = fixture.runtime.state.viewer;
    if (viewer === undefined) throw new Error('Expected a fake viewer.');
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const colors = {
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    };

    fixture.runtime.state.eventBus?.dispatch('pagesinit', {});
    fixture.viewport.setReadingColors(colors);

    expect(viewer.pageColors).toEqual({ background: '#f4ecd8', foreground: '#2d281f' });
    expect(viewer.pageViews[0]?.pageColors).toEqual({
      background: '#f4ecd8',
      foreground: '#2d281f',
    });
    fixture.runtime.state.eventBus?.dispatch('pagesinit', {});
    const root = fixture.host.querySelector<HTMLElement>('.pdfViewerContainer');
    expect(root?.style.getPropertyValue('--abyss-reader-brightness')).toBe('0.95');
    const redrawFailure = new Error('redraw failed');
    vi.spyOn(viewer, 'refresh').mockImplementationOnce(() => {
      throw redrawFailure;
    });

    expect(() => {
      fixture.viewport.setReadingColors({ ...colors, foreground: '#222222' });
    }).not.toThrow();
    expect(events[events.length - 1]).toEqual({
      type: 'render-error',
      pageIndex: 0,
      cause: redrawFailure,
    });
  });

  it('keeps a deferred coordinate lookup valid across a color refresh', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || linkService === undefined)
      throw new Error('Expected viewer components.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockReturnValueOnce(page.promise);
    eventBus.dispatch('pagesinit', {});

    const navigation = fixture.viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 20,
      y: 49,
    });
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Vitest inspects the method; it is not invoked detached
      expect(fixture.documentProxy.getPage).toHaveBeenCalledOnce();
    });
    fixture.viewport.setReadingColors({
      background: '#202020',
      foreground: '#e6e1d8',
      brightness: 0.86,
      contrast: 0.95,
      imageDim: 0.18,
    });
    page.resolve({ view: [0, 0, 595, 842] } as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);

    await expect(navigation).resolves.toBeUndefined();
    expect(linkService.positions).toEqual([[1, 20, 825]]);
  });

  it('keeps authored PDF page colors when the Default profile supplies null pageColors', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined)
      throw new Error('Expected viewer components.');
    eventBus.dispatch('pagesinit', {});

    fixture.viewport.setReadingColors({
      pageColors: null,
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });

    expect(viewer.pageColors).toBeNull();
    expect(viewer.documents).toEqual([fixture.documentProxy]);
  });

  it('refreshes public page views with new colors while preserving page and preset scale', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    eventBus.dispatch('pagesinit', {});
    viewer.currentPageNumber = 3;
    viewer.currentScaleValue = 'page-fit';
    const colors = {
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    };

    fixture.viewport.setReadingColors(colors);

    expect(viewer.documents).toEqual([fixture.documentProxy]);
    expect(viewer.pageViews[0]?.pageColors).toEqual({
      background: '#f4ecd8',
      foreground: '#2d281f',
    });
    expect(fixture.runtime.state.findController?.documents).toEqual([fixture.documentProxy]);
    expect(fixture.runtime.state.linkService?.documents).toEqual([fixture.documentProxy]);
    expect(viewer.currentPageNumber).toBe(3);
    expect(viewer.currentScaleValue).toBe('page-fit');
  });

  it('keeps the owned comment bridge usable after a profile change', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined)
      throw new Error('Expected viewer components.');
    const commentManager = viewer.options.commentManager as {
      reserveNextDialog(seed: string): unknown;
    };
    eventBus.dispatch('pagesinit', {});

    fixture.viewport.setReadingColors({
      pageColors: null,
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });

    expect(() => commentManager.reserveNextDialog('After profile rebind')).not.toThrow();
    await fixture.viewport.destroy();
  });

  it('accounts for the final PDF.js dark-paper filter to avoid a second inversion', async () => {
    const { viewport, runtime } = await mountedViewport(1);
    const { eventBus, viewer } = runtime.state;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected PDF viewer');
    class FilteredCanvasContext {
      get filter(): string {
        return 'none';
      }
    }
    vi.stubGlobal('CanvasRenderingContext2D', FilteredCanvasContext);
    try {
      eventBus.dispatch('pagesinit', {});
      const colors = { background: '#202020', foreground: '#e6e1d8' };
      viewport.setReadingColors({ ...colors, brightness: 1, contrast: 1, imageDim: 0 });
      expect(viewport.imagesInverted).toBe(true);
      viewport.imagesInverted = false;
      expect(viewer.pageViews[0]?.pageColors).toEqual({ ...colors, invertImages: true });
      viewport.resetImageInversion();
      expect(viewport.imagesInverted).toBe(true);
      expect(viewer.pageViews[0]?.pageColors).toEqual(colors);
    } finally {
      vi.unstubAllGlobals();
      await viewport.destroy();
    }
  });

  it('inverts raster draws across every page without replacing the document or changing ink and paper', async () => {
    const { viewport, runtime, documentProxy } = await mountedViewport(3);
    const { eventBus, viewer } = runtime.state;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected PDF viewer');
    expect(viewport.imagesInverted).toBe(false);
    viewport.imagesInverted = true;
    eventBus.dispatch('pagesinit', {});
    expect(viewer.pageViews.map((page) => page.pageColors)).toEqual(
      Array(3).fill({ invertImages: true }),
    );
    expect(viewer.pageColors).toBeNull();
    viewport.imagesInverted = true;
    expect(viewer.refresh).toHaveBeenCalledOnce();
    const colors = { background: '#eeeeee', foreground: '#222222' };
    viewport.setReadingColors({ ...colors, brightness: 1, contrast: 1, imageDim: 0 });
    expect(viewer.pageViews[0]?.pageColors).toEqual({ ...colors, invertImages: true });
    viewport.imagesInverted = false;
    expect(viewer.pageViews[0]?.pageColors).toEqual(colors);
    expect(viewer.documents).toEqual([documentProxy]);
    await viewport.destroy();
  });

  it('preserves the live annotation manager and page across profile changes and CSS-only updates', async () => {
    const { viewport, runtime, documentProxy, host } = await mountedViewport(3);
    const { eventBus, viewer } = runtime.state;
    const editor = viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null)
      throw new Error('Expected writable annotation viewer state.');
    const manager = annotationManager();
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    eventBus.dispatch('pagesinit', {});
    const original = viewer.getPageView(0);
    const colors = {
      background: '#f4ecd8',
      foreground: '#433422',
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    };
    viewport.setReadingColors(colors);
    expect(viewer.documents).toEqual([documentProxy]);
    expect(viewer.getPageView(0)).toBe(original);
    await editor.setParameter('ink-thickness', 5);
    expect(manager.updateParams).toHaveBeenCalledWith(22, 5);
    viewport.setReadingColors({ ...colors, brightness: 0.8 });
    expect(
      host
        .querySelector<HTMLElement>('.pdfViewerContainer')
        ?.style.getPropertyValue('--abyss-reader-brightness'),
    ).toBe('0.8');
    expect(viewer.refresh).toHaveBeenCalledOnce();
    viewport.setReadingColors({ pageColors: null, brightness: 1, contrast: 1, imageDim: 0 });
    expect(viewer.pageViews.map((page) => page.pageColors)).toEqual([null, null, null]);
    expect(viewer.documents).toEqual([documentProxy]);
    expect(viewer.options.viewer.style.getPropertyValue('--page-bg-color')).toBe('');
  });

  it('does not accept a replacement manager after destroy wins a profile change', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const editor = fixture.viewport.annotationEditor;
    if (eventBus === undefined || viewer === undefined || editor === null) {
      throw new Error('Expected writable annotation viewer state.');
    }
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });
    eventBus.dispatch('pagesinit', {});
    fixture.viewport.setReadingColors({
      pageColors: null,
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });

    await fixture.viewport.destroy();
    eventBus.dispatch('annotationeditoruimanager', {
      source: viewer,
      uiManager: annotationManager(),
    });

    await expect(editor.setTool('highlight')).rejects.toThrow('destroyed');
    await expect(editor.save(new AbortController().signal)).rejects.toThrow('destroyed');
  });

  it('waits for initial pages before applying the profile selected during mount', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    const colors = {
      background: '#202020',
      foreground: '#e6e1d8',
      brightness: 0.86,
      contrast: 0.95,
      imageDim: 0.18,
    };

    fixture.viewport.setReadingColors(colors);

    expect(viewer.documents).toEqual([fixture.documentProxy]);
    eventBus.dispatch('pagesinit', {});
    expect(viewer.documents).toEqual([fixture.documentProxy]);
    expect(viewer.pageViews[0]?.pageColors).toEqual({
      background: '#202020',
      foreground: '#e6e1d8',
    });
    eventBus.dispatch('pagesinit', {});
    expect(viewer.currentScaleValue).toBe('page-width');
  });

  it('uses the latest Follow Obsidian theme without resetting zoom', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    eventBus.dispatch('pagesinit', {});
    viewer.currentPageNumber = 2;
    viewer.currentScale = 1.5;
    viewer.currentScaleValue = '1.5';
    const autoLight = {
      background: '#f7f7f5',
      foreground: '#202020',
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    };
    const autoDark = {
      background: '#202020',
      foreground: '#e6e1d8',
      brightness: 0.86,
      contrast: 0.95,
      imageDim: 0.18,
    };

    fixture.viewport.setReadingColors(autoLight);
    fixture.viewport.setReadingColors(autoDark);

    expect(eventBus.listeners.get('pagesinit')).toHaveLength(1);
    expect(viewer.documents).toEqual([fixture.documentProxy]);
    eventBus.dispatch('pagesinit', {});
    expect(viewer.pageViews[0]?.pageColors).toEqual({
      background: '#202020',
      foreground: '#e6e1d8',
    });
    eventBus.dispatch('pagesinit', {});
    expect(viewer.currentPageNumber).toBe(2);
    expect(viewer.currentScale).toBe(1.5);
  });

  it('applies scale immediately after a color change', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    eventBus.dispatch('pagesinit', {});
    viewer.currentPageNumber = 2;
    viewer.currentScale = 1.5;
    viewer.currentScaleValue = '1.5';

    fixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    });
    fixture.viewport.setScale(1.75);
    fixture.viewport.stepScale(1);

    eventBus.dispatch('pagesinit', {});
    expect(viewer.currentScale).toBe(2);
    expect(viewer.currentPageNumber).toBe(2);
    fixture.viewport.stepScale(1);
    expect(viewer.currentScale).toBeCloseTo(2.2, 5);
    fixture.viewport.setScale(2.5);
    fixture.viewport.stepScale(1);
    expect(viewer.currentScale).toBeCloseTo(2.8, 5);
  });

  it('accepts navigation immediately after a color change', async () => {
    const fixture = await mountedViewport(4);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    const linkService = fixture.runtime.state.linkService;
    if (eventBus === undefined || viewer === undefined || linkService === undefined) {
      throw new Error('Expected viewer components.');
    }
    eventBus.dispatch('pagesinit', {});
    viewer.currentPageNumber = 2;
    fixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    });

    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 2,
      x: 12,
      y: 34,
    });
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 3,
      x: 56,
      y: 78,
    });

    expect(linkService.positions).toEqual([
      [3, 12, 66],
      [4, 56, 110],
    ]);
    expect(linkService.pages).toEqual([]);
    expect(viewer.currentPageNumber).toBe(4);
  });

  it('does not jump back to an earlier logical location after a color change', async () => {
    const fixture = await mountedViewport(4);
    const eventBus = fixture.runtime.state.eventBus;
    const linkService = fixture.runtime.state.linkService;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || linkService === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    eventBus.dispatch('pagesinit', {});
    await fixture.viewport.goTo({
      coordinateSpace: 'pdf-points-bottom-left',
      pageIndex: 2,
      x: 12,
      y: 34,
    });
    viewer.currentPageNumber = 1;

    fixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    });
    eventBus.dispatch('pagesinit', {});

    expect(linkService.positions).toEqual([[3, 12, 66]]);
  });

  it('preserves the current layout during a color change', async () => {
    const fixture = await mountedViewport(6);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    eventBus.dispatch('pagesinit', {});
    fixture.viewport.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    viewer.currentPageNumber = 4;

    fixture.viewport.setReadingColors({
      background: '#202020',
      foreground: '#e6e1d8',
      brightness: 0.86,
      contrast: 0.95,
      imageDim: 0.18,
    });
    expect(viewer.spreadMode).toBe(1);
    expect(viewer.scrollMode).toBe(3);
    expect(viewer.currentPageNumber).toBe(4);
  });

  it('preserves a newer public scale event over an earlier requested preset during a color change', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    eventBus.dispatch('pagesinit', {});
    fixture.viewport.setScale('page-fit');
    viewer.currentScale = 1.6;
    viewer.currentScaleValue = '1.6';
    eventBus.dispatch('scalechanging', { scale: 1.6, presetValue: undefined });

    fixture.viewport.setReadingColors({
      background: '#202020',
      foreground: '#e6e1d8',
      brightness: 0.86,
      contrast: 0.95,
      imageDim: 0.18,
    });
    eventBus.dispatch('pagesinit', {});

    expect(viewer.currentScale).toBeCloseTo(1.6, 5);
  });

  it('cancels an unresolved Fit-height calculation during teardown', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    const getPage = vi.mocked(fixture.documentProxy.getPage);
    getPage.mockReturnValue(page.promise);
    eventBus.dispatch('pagesinit', {});
    let scale = viewer.currentScale;
    const assignScale = vi.fn((next: number) => {
      scale = next;
    });
    Object.defineProperty(viewer, 'currentScale', {
      configurable: true,
      get: () => scale,
      set: assignScale,
    });

    fixture.viewport.setScale('page-height');
    await fixture.viewport.destroy();
    assignScale.mockClear();
    page.resolve({
      rotate: 0,
      getViewport: vi.fn(() => ({ width: 600, height: 800 })),
    } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    await Promise.resolve();

    expect(assignScale).not.toHaveBeenCalled();
  });

  it('contains a current public-page failure while computing Fit height', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    if (eventBus === undefined) throw new Error('Expected an event bus.');
    const cause = new Error('page viewport unavailable');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage).mockRejectedValueOnce(cause);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    eventBus.dispatch('pagesinit', {});

    fixture.viewport.setScale('page-height');

    await vi.waitFor(() => {
      expect(events).toContainEqual({ type: 'render-error', pageIndex: 0, cause });
    });
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to render PDF page', {
      pageIndex: 0,
      cause,
    });
  });

  it('discards an old-page Fit-height result after navigating to a differently sized page', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) throw new Error('Expected viewer state.');
    Object.defineProperty(viewer.options.container, 'clientHeight', {
      configurable: true,
      value: 1_005,
    });
    const firstPage = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    const secondPage = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Vitest mock is configured, never invoked detached
    vi.mocked(fixture.documentProxy.getPage)
      .mockReturnValueOnce(firstPage.promise)
      .mockReturnValueOnce(secondPage.promise);
    eventBus.dispatch('pagesinit', {});

    fixture.viewport.setScale('page-height');
    await fixture.viewport.goTo({ pageIndex: 1 });
    secondPage.resolve({
      rotate: 0,
      getViewport: vi.fn(() => ({ width: 800, height: 400 })),
    } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    await vi.waitFor(() => {
      expect(viewer.currentScale).toBeCloseTo(2.5, 5);
    });
    firstPage.resolve({
      rotate: 0,
      getViewport: vi.fn(() => ({ width: 400, height: 800 })),
    } as unknown as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    await Promise.resolve();

    expect(viewer.currentPageNumber).toBe(2);
    expect(viewer.currentScale).toBeCloseTo(2.5, 5);
  });

  it('queues a scale selected before initial pages are ready', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    fixture.viewport.setReadingColors({
      background: '#f4ecd8',
      foreground: '#2d281f',
      brightness: 0.95,
      contrast: 1.05,
      imageDim: 0.1,
    });

    fixture.viewport.setScale(1.75);

    expect(viewer.currentScale).toBe(1);
    eventBus.dispatch('pagesinit', {});
    eventBus.dispatch('pagesinit', {});
    expect(viewer.currentScale).toBe(1.75);
  });

  it('emits owned search results while dispatching visible highlighting through PDF.js', async () => {
    const fixture = await mountedViewport(1);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));

    fixture.viewport.search('needle');

    await vi.waitFor(() => {
      expect(events[events.length - 1]).toMatchObject({
        type: 'search-results',
        results: { query: 'needle', complete: true },
      });
    });
    expect(
      fixture.runtime.state.eventBus?.dispatched.some(
        ({ name, data }) => name === 'find' && data['query'] === 'needle',
      ),
    ).toBe(true);
    const find = fixture.runtime.state.eventBus?.dispatched.find(
      ({ name, data }) => name === 'find' && data['query'] === 'needle',
    );
    expect(find?.data['highlightAll']).toBe(true);
  });

  it('supports find-again directions and contains asynchronous search failures', async () => {
    const fixture = await mountedViewport(1);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    fixture.viewport.searchAgain('next');
    fixture.viewport.search('needle');
    await vi.waitFor(() => {
      expect(fixture.runtime.state.eventBus?.dispatched.some(({ name }) => name === 'find')).toBe(
        true,
      );
    });
    fixture.viewport.searchAgain('next');
    fixture.viewport.searchAgain('previous');
    const findEvents = fixture.runtime.state.eventBus?.dispatched.filter(
      ({ name }) => name === 'find',
    );
    expect(findEvents?.slice(-2).map(({ data }) => data['findPrevious'])).toEqual([false, true]);

    vi.spyOn(PdfTextSearch.prototype, 'search').mockRejectedValueOnce(new Error('search failed'));
    const listener = vi.fn();
    fixture.viewport.onEvent(listener);
    fixture.viewport.search('broken');
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledWith({
        type: 'search-results',
        results: { query: 'broken', hits: [], complete: true, failed: true },
      });
    });
  });

  it('supersedes a deferred annotation jump and ignores a stale find event for the same query', async () => {
    const { viewport, runtime, documentProxy, host } = await mountedViewport(3);
    const { eventBus, linkService, findController } = runtime.state;
    const page = deferred<Awaited<ReturnType<PDFDocumentProxy['getPage']>>>();
    const getPage = vi.spyOn(documentProxy, 'getPage').mockImplementationOnce(() => page.promise);
    eventBus?.dispatch('pagesinit', {});
    const old = viewport.goTo({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 12,
      y: 14,
    });
    await vi.waitFor(() => {
      expect(getPage).toHaveBeenCalledOnce();
    });
    const invisible = host
      .querySelector<HTMLElement>('[data-page-number="2"]')
      ?.createDiv({ cls: 'textLayer' })
      .createSpan({ cls: 'highlight selected' });
    if (invisible === undefined) throw new Error('Missing page');
    invisible.scrollIntoView = vi.fn();
    const hit = {
      id: 'latest',
      pageIndex: 1,
      matchIndex: 1,
      preview: 'needle',
      previewMatches: [],
    };
    const select = viewport.selectSearchHit(hit, 'needle');
    eventBus?.dispatch('updatefindcontrolstate', {
      source: findController,
      rawQuery: 'needle',
      state: 0,
    });
    expect(eventBus?.listeners.get('updatefindcontrolstate')).toHaveLength(1);
    await select;
    page.resolve({ view: [0, 0, 500, 700] } as Awaited<ReturnType<PDFDocumentProxy['getPage']>>);
    await old;
    expect(linkService?.positions).toHaveLength(1);
    expect(linkService?.page).toBe(2);
    await viewport.selectSearchHit(hit, 'needle');
    expect(linkService?.positions).toHaveLength(2);
  });

  it('uses the rendered match without sending any page or coordinate navigation', async () => {
    const { host, viewport, runtime } = await mountedViewport(2);
    const page = host.querySelector<HTMLElement>('[data-page-number="2"]');
    if (page === null) throw new Error('Missing page');
    const selected = page.createDiv({ cls: 'textLayer' }).createSpan({ cls: 'highlight selected' });
    const scroll = vi.fn();
    selected.scrollIntoView = scroll;
    vi.spyOn(selected, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 200, 30, 12));
    await viewport.selectSearchHit(
      { id: 'hit', pageIndex: 1, matchIndex: 1, preview: 'needle', previewMatches: [] },
      'needle',
    );
    expect(runtime.state.linkService?.page).toBe(1);
    expect(runtime.state.linkService?.positions).toEqual([]);
    expect(scroll).toHaveBeenCalledExactlyOnceWith({
      block: 'center',
      inline: 'nearest',
      behavior: 'instant',
    });
  });

  it('jumps to the selected occurrence on a cold page without first visiting the page top', async () => {
    vi.useFakeTimers();
    const fixture = await mountedViewport(6, { findDelay: 25 });

    const selecting = fixture.viewport.selectSearchHit(
      {
        id: 'page-4-match-2',
        pageIndex: 4,
        matchIndex: 2,
        preview: 'Needle',
        previewMatches: [{ end: 6, start: 0 }],
      },
      '  needle  ',
    );
    expect(fixture.runtime.state.linkService?.page).toBe(1);
    await vi.runAllTimersAsync();
    await selecting;

    expect(fixture.runtime.state.linkService?.page).toBe(5);
    expect(fixture.runtime.state.linkService?.positions).toHaveLength(1);
    expect(fixture.runtime.state.findController?.selections).toEqual([
      { matchIndex: 2, pageIndex: 4, query: 'needle' },
    ]);
    const commands = fixture.runtime.state.eventBus?.dispatched.filter(
      ({ name }) => name === 'find',
    );
    expect(commands?.map(({ data }) => [data['type'], data['query']])).toEqual([
      ['abyss-hit', 'needle'],
    ]);
    expect(commands?.every(({ data }) => data['highlightAll'] === true)).toBe(true);
    vi.useRealTimers();
  });

  it('cancels a stale selection when a newer page-local hit wins', async () => {
    vi.useFakeTimers();
    const fixture = await mountedViewport(6, { findDelay: 25 });
    const first = fixture.viewport
      .selectSearchHit(
        {
          id: 'page-0-match-3',
          pageIndex: 0,
          matchIndex: 3,
          preview: 'First',
          previewMatches: [{ end: 5, start: 0 }],
        },
        'needle',
      )
      .catch((cause: unknown) => cause);

    const second = fixture.viewport.selectSearchHit(
      {
        id: 'page-5-match-1',
        pageIndex: 5,
        matchIndex: 1,
        preview: 'Second',
        previewMatches: [{ end: 6, start: 0 }],
      },
      'needle',
    );
    await vi.runAllTimersAsync();

    await expect(first).resolves.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toBeUndefined();
    expect(fixture.runtime.state.linkService?.page).toBe(6);
    expect(fixture.runtime.state.findController?.selections).toEqual([
      { matchIndex: 1, pageIndex: 5, query: 'needle' },
    ]);
    vi.useRealTimers();
  });

  it('does not send a delayed text position after the user navigates away', async () => {
    const { viewport, search, runtime } = await mountedViewport(2);
    const point = deferred<{ x: number; y: number }>();
    const pending = vi.spyOn(search, 'matchPoint').mockReturnValue(point.promise);
    const selecting = viewport.selectSearchHit(
      { id: 'hit', pageIndex: 1, matchIndex: 0, preview: 'needle', previewMatches: [] },
      'needle',
    );
    await vi.waitFor(() => {
      expect(pending).toHaveBeenCalledOnce();
    });
    await viewport.goTo({ pageIndex: 0 });
    point.resolve({ x: 20, y: 90 });
    await expect(selecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(runtime.state.linkService?.positions).toEqual([]);
  });

  it('reports an unavailable match position without jumping to the page top', async () => {
    const { viewport, runtime } = await mountedViewport(2);
    await expect(
      viewport.selectSearchHit(
        { id: 'missing', pageIndex: 1, matchIndex: 4, preview: 'needle', previewMatches: [] },
        'needle',
      ),
    ).rejects.toThrow('text position');
    expect(runtime.state.linkService?.page).toBe(1);
  });

  it('times out a selection without leaking its public event listener', async () => {
    vi.useFakeTimers();
    const fixture = await mountedViewport(3, { suppressFindState: true });
    const selecting = fixture.viewport
      .selectSearchHit(
        {
          id: 'page-1-match-0',
          pageIndex: 1,
          matchIndex: 0,
          preview: 'Missing',
          previewMatches: [{ end: 7, start: 0 }],
        },
        'needle',
      )
      .catch((cause: unknown) => cause);

    await vi.runAllTimersAsync();

    await expect(selecting).resolves.toMatchObject({ name: 'TimeoutError' });
    expect(fixture.runtime.state.eventBus?.listeners.get('updatefindcontrolstate')).toHaveLength(0);
    vi.useRealTimers();
  });

  it('contains a public not-found state and removes its listener', async () => {
    const fixture = await mountedViewport(3, { findState: 1 });

    await expect(
      fixture.viewport.selectSearchHit(
        {
          id: 'missing',
          pageIndex: 1,
          matchIndex: 0,
          preview: 'Missing',
          previewMatches: [{ end: 7, start: 0 }],
        },
        'needle',
      ),
    ).rejects.toThrow('PDF search could not find “needle”.');
    expect(fixture.runtime.state.eventBus?.listeners.get('updatefindcontrolstate')).toHaveLength(0);
  });

  it('accepts a public wrapped state as a completed find step', async () => {
    const fixture = await mountedViewport(3, { findState: 2 });

    await expect(
      fixture.viewport.selectSearchHit(
        {
          id: 'wrapped',
          pageIndex: 2,
          matchIndex: 0,
          preview: 'Wrapped',
          previewMatches: [{ end: 7, start: 0 }],
        },
        'needle',
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects hit selection when the normalized query is empty', async () => {
    const fixture = await mountedViewport(3);

    await expect(
      fixture.viewport.selectSearchHit(
        {
          id: 'empty',
          pageIndex: 0,
          matchIndex: 0,
          preview: 'Empty',
          previewMatches: [{ end: 5, start: 0 }],
        },
        '   ',
      ),
    ).rejects.toMatchObject({ name: 'InvalidStateError' });
  });

  it('normalizes one query for extraction results and visible PDF find', async () => {
    const fixture = await mountedViewport(1);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));

    fixture.viewport.search('  needle  ');

    await vi.waitFor(() => {
      expect(events[events.length - 1]).toMatchObject({
        type: 'search-results',
        results: { query: 'needle', complete: true },
      });
    });
    expect(
      fixture.runtime.state.eventBus?.dispatched.find(({ name }) => name === 'find')?.data['query'],
    ).toBe('needle');
  });

  it('aborts prior extraction and closes PDF.js find highlighting for empty input', async () => {
    const fixture = await mountedViewport(3);
    const signals: AbortSignal[] = [];
    vi.spyOn(fixture.search, 'search').mockImplementation(async (query, signal, emit) => {
      signals.push(signal);
      if (query.length === 0) {
        const empty = { query, hits: [], complete: true } as const;
        emit(empty);
        return empty;
      }
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            reject(new DOMException('Cancelled', 'AbortError'));
          },
          { once: true },
        );
      });
      return { query, hits: [], complete: true };
    });

    fixture.viewport.search('first');
    fixture.viewport.search('second');
    fixture.viewport.search('');

    expect(signals).toHaveLength(3);
    expect(signals.slice(0, 2).every((signal) => signal.aborted)).toBe(true);
    expect(signals[2]?.aborted).toBe(false);
    expect(fixture.runtime.state.eventBus?.dispatched.slice(-1)[0]).toMatchObject({
      name: 'findbarclose',
      data: { source: fixture.viewport },
    });
    await fixture.viewport.destroy();
  });

  it('keeps a render error page-local and resets the failed page before a contained redraw', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined)
      throw new Error('Expected viewer components.');
    const cause = new Error('canvas failed');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));

    expect(() => {
      eventBus.dispatch('pagerendered', { pageNumber: 2, error: cause });
      eventBus.dispatch('pagerendered', { pageNumber: 2, error: cause });
    }).not.toThrow();

    expect(events).toEqual([
      { type: 'render-error', pageIndex: 1, cause },
      { type: 'render-error', pageIndex: 1, cause },
    ]);
    expect(log).toHaveBeenCalledOnce();
    const retry = fixture.host.querySelector<HTMLButtonElement>(
      '[data-page-number="2"] [data-action="retry-page"]',
    );
    const pageView = viewer.getPageView(1);
    if (pageView === undefined) throw new Error('Expected a fake page view.');
    const redraw = deferred<void>();
    pageView.draw.mockReturnValueOnce(redraw.promise);
    expect(retry?.textContent).toBe('Retry page');
    expect(() => retry?.click()).not.toThrow();
    expect(pageView.reset).toHaveBeenCalledOnce();
    expect(pageView.renderingState).toBe('INITIAL');
    expect(pageView.draw).toHaveBeenCalledOnce();
    expect(fixture.host.querySelector('[data-page-number="2"] [data-render-error]')).not.toBeNull();

    redraw.resolve();
    await vi.waitFor(() => {
      expect(fixture.host.querySelector('[data-page-number="2"] [data-render-error]')).toBeNull();
    });
    expect(viewer.update).not.toHaveBeenCalled();
  });

  it('contains a rejected page redraw and leaves retry available', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined) {
      throw new Error('Expected viewer components.');
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    eventBus.dispatch('pagerendered', { pageNumber: 2, error: new Error('canvas failed') });
    const pageView = viewer.getPageView(1);
    const retry = fixture.host.querySelector<HTMLButtonElement>(
      '[data-page-number="2"] [data-action="retry-page"]',
    );
    if (pageView === undefined || retry === null) throw new Error('Expected page retry controls.');
    const redrawCause = new Error('redraw failed');
    pageView.draw.mockRejectedValueOnce(redrawCause);

    expect(() => {
      retry.click();
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(retry.disabled).toBe(false);
    });
    expect(fixture.host.querySelector('[data-page-number="2"] [data-render-error]')).not.toBeNull();
    expect(events[events.length - 1]).toEqual({
      type: 'render-error',
      pageIndex: 1,
      cause: redrawCause,
    });
    expect(log).toHaveBeenCalledOnce();
  });

  it('detaches listeners, cancels work, and clears viewer resources exactly once', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    const viewer = fixture.runtime.state.viewer;
    if (eventBus === undefined || viewer === undefined)
      throw new Error('Expected viewer components.');
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));
    fixture.viewport.setReadingColors({
      background: '#202020',
      foreground: '#e6e1d8',
      brightness: 0.86,
      contrast: 0.95,
      imageDim: 0.18,
    });
    expect(eventBus.listeners.get('pagesinit')).toHaveLength(1);

    await fixture.viewport.destroy();
    await fixture.viewport.destroy();
    eventBus.dispatch('pagechanging', { pageNumber: 3 });

    expect(events).toEqual([]);
    expect(viewer.cleanup).toHaveBeenCalledOnce();
    expect(viewer.documents).toEqual([fixture.documentProxy, null]);
    expect(viewer.findDocumentsBeforeViewerOwnership).toEqual([[], [fixture.documentProxy]]);
    expect(fixture.runtime.state.findController?.documents).toEqual([fixture.documentProxy, null]);
    expect(fixture.runtime.state.linkService?.documents).toEqual([fixture.documentProxy, null]);
    expect(eventBus.listeners.get('pagesinit')).toHaveLength(0);
    expect(fixture.host.children).toHaveLength(0);
  });

  it('cancels the viewer document before cleanup so in-flight pages can settle', async () => {
    const fixture = await mountedViewport(3);
    const viewer = fixture.runtime.state.viewer;
    if (viewer === undefined) throw new Error('Expected viewer components.');
    viewer.cleanup.mockImplementation(() => {
      expect(viewer.documents[viewer.documents.length - 1]).toBeNull();
    });

    await expect(fixture.viewport.destroy()).resolves.toBeUndefined();
    expect(viewer.cleanup).toHaveBeenCalledOnce();
    expect(viewer.documents).toEqual([fixture.documentProxy, null]);
  });

  it('rejects invalid mounting states and ignores malformed viewer events', async () => {
    const fixture = await mountedViewport(3);
    const eventBus = fixture.runtime.state.eventBus;
    if (eventBus === undefined) throw new Error('Expected a fake event bus.');
    const events: ViewportEvent[] = [];
    fixture.viewport.onEvent((event) => events.push(event));

    eventBus.dispatch('pagechanging', { pageNumber: 0 });
    eventBus.dispatch('scalechanging', null as unknown as Record<string, unknown>);
    eventBus.dispatch('scalechanging', { scale: 'large' });
    eventBus.dispatch('scalechanging', { scale: Number.NaN });
    eventBus.dispatch('pagerendered', { pageNumber: 'two', error: new Error('ignored') });
    eventBus.dispatch('pagerendered', { pageNumber: 2, error: null });
    eventBus.dispatch('pagerendered', { pageNumber: 99, error: new Error('not mounted') });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'render-error', pageIndex: 98 });
    await expect(fixture.viewport.mount(createDiv())).rejects.toMatchObject({
      name: 'InvalidStateError',
    });
    await fixture.viewport.destroy();
    await expect(fixture.viewport.mount(createDiv())).rejects.toMatchObject({
      name: 'InvalidStateError',
    });
    expect(fixture.viewport.onEvent(() => undefined)).toBeTypeOf('function');
    fixture.viewport.search('ignored after destroy');
  });

  it('starts the concrete session factory with the authored document colors', async () => {
    const documentProxy = pdf(1);
    const runtime = viewerRuntime();
    const search = new PdfTextSearch(documentProxy);
    const viewport = await createPdfDocumentViewport(documentProxy, runtime.module, search, {
      annotationCapabilities: {
        editing: {} as never,
        readOnlyReason: null,
        types: {} as never,
      },
      sourcePath: 'Books/Guide.pdf',
    });

    expect(viewport).toBeInstanceOf(PdfDocumentViewport);
    await viewport.mount(createDiv());
    expect(runtime.state.viewer?.pageColors).toBeNull();
    await viewport.destroy();
  });

  it('finishes teardown even when viewer cleanup fails', async () => {
    const fixture = await mountedViewport(3);
    const viewer = fixture.runtime.state.viewer;
    if (viewer === undefined) throw new Error('Expected a fake viewer.');
    const cause = new Error('cleanup failed');
    viewer.cleanup.mockImplementationOnce(() => {
      throw cause;
    });

    await expect(fixture.viewport.destroy()).rejects.toBe(cause);

    expect(viewer.documents).toEqual([fixture.documentProxy, null]);
    expect(fixture.runtime.state.findController?.documents).toEqual([fixture.documentProxy, null]);
    expect(fixture.runtime.state.linkService?.documents).toEqual([fixture.documentProxy, null]);
    expect(fixture.host.children).toHaveLength(0);
  });
});

async function contextualPaintSnapshotFixture() {
  const current = await annotationBarrierFixture([['paint-target', 'paint-retained']]);
  document.body.append(current.host);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const uiManager = annotationManager(nativeHighlight('paint-target'));
  current.eventBus.dispatch('annotationeditoruimanager', { source: current.viewer, uiManager });
  const editor = current.viewport.annotationEditor;
  if (editor === null) throw new Error('Expected native annotation interactions.');
  await editor.editAnnotation({ editComment: false, id: 'paint-target', kind: 'highlight' });
  current.events.splice(0);
  return {
    ...current,
    editor,
    uiManager,
    dispose: async () => {
      current.host.remove();
      await current.viewport.destroy();
      visibility.mockRestore();
    },
  };
}

describe('PdfDocumentViewport contextual close snapshot ownership', () => {
  it('publishes only the stable mode-exit snapshot when close waits for optimistic paint', async () => {
    const current = await contextualPaintSnapshotFixture();
    current.viewer.annotationEditorRequestHook = (request) => {
      if ((typeof request === 'number' ? request : request.mode) !== 0) return;
      queueMicrotask(() => {
        mountAnnotationIds(current.host, 1, ['paint-retained']);
        dispatchAnnotationLayer(current.runtime, 1);
      });
    };
    try {
      current.uiManager.firstSelectedEditor = undefined;
      current.uiManager.hasSelection = false;
      current.eventBus.dispatch('editingstateschanged', {
        source: current.uiManager,
        details: { hasSelectedEditor: false },
      });
      const closing = current.editor.abortInteraction('Finish the deleted contextual editor.');
      current.editor.notifyNativeMutation();
      await nextFrame();
      expect(current.events.filter(({ type }) => type === 'annotation-snapshot')).toEqual([]);
      await closing;
      await nextFrame();
      const snapshots = current.events.filter(({ type }) => type === 'annotation-snapshot');
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({
        annotations: [expect.objectContaining({ nativeId: 'paint-retained' })],
      });
      expect(current.viewer.annotationEditorMode).toBe(0);
    } finally {
      await current.dispose();
    }
  });

  it('publishes one waiting mutation after close failure and accepts the next mutation', async () => {
    const current = await contextualPaintSnapshotFixture();
    const failure = new Error('Native mode cleanup failed.');
    current.viewer.annotationEditorRequestHook = (request) => {
      if ((typeof request === 'number' ? request : request.mode) === 0) throw failure;
    };
    try {
      const closing = current.editor.abortInteraction('Close the contextual editor.');
      const rejected = closing.then(
        () => ({ failure: null }),
        (cause: unknown) => ({ failure: cause }),
      );
      current.editor.notifyNativeMutation();
      current.editor.notifyNativeMutation();
      await nextFrame();
      expect(current.events.filter(({ type }) => type === 'annotation-snapshot')).toEqual([]);
      expect(await rejected).toEqual({ failure });
      await nextFrame();
      expect(current.events.filter(({ type }) => type === 'annotation-snapshot')).toHaveLength(1);
      current.editor.notifyNativeMutation();
      await nextFrame();
      expect(current.events.filter(({ type }) => type === 'annotation-snapshot')).toHaveLength(2);
    } finally {
      current.viewer.annotationEditorRequestHook = null;
      await current.dispose();
    }
  });
});

it('identifies the scrolling surface and native annotation targets for the shared reader', async () => {
  const { host, viewport } = await mountedViewport();
  const scroller = host.querySelector<HTMLElement>('[data-document-viewport]');
  expect(scroller).toBe(host.querySelector('.pdfViewerContainer'));
  if (scroller === null) throw new Error('No viewport');
  const layer = scroller.createDiv({ cls: 'annotationEditorLayer disabled nonEditing' });
  const editor = layer.createDiv({ cls: 'highlightEditor selectedEditor' });
  const nested = editor.createSpan();
  expect(viewport.annotationTargets.isSelectedEditor(nested)).toBe(true);
  expect(viewport.annotationTargets.isSelectedEditor(layer)).toBe(false);
  expect(viewport.annotationTargets.isInactiveLayer(layer)).toBe(true);
  expect(viewport.annotationTargets.isFocusSink(editor)).toBe(true);
  expect(viewport.annotationTargets.isFocusSink(nested)).toBe(false);
  await viewport.destroy();
});

function stubCurrentSelection(observer: PdfSelectionObserver): void {
  vi.spyOn(observer, 'validate').mockReturnValue('current');
  vi.spyOn(observer, 'current').mockReturnValue({
    token: 'current',
    pageIndex: 0,
    text: 'Text',
    input: 'pointer',
    clientRect: { left: 1, top: 2, right: 3, bottom: 4, width: 2, height: 2 },
    clientRects: [],
  });
}
