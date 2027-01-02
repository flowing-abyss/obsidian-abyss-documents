import { Platform } from 'obsidian';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/build/pdf.mjs';
import annotationImageData from 'pdfjs-dist/web/images/annotation-assets?data-url-map';
import type {
  AnnotationDrag,
  AnnotationDragTarget,
  AnnotationTargets,
  PageLocation as DocumentLocation,
  DocumentViewport,
  NavigationTarget,
  PdfPageRect,
  SearchHit,
  ViewportAnnotationSnapshot,
  ViewportEvent,
} from '../../document-core/document.js';
import { TypedEventSource } from '../../document-core/events.js';
import type {
  ReaderLayout,
  ReaderScale,
  ReadingAppearance,
  ResolvedReadingProfile,
} from '../../document-core/reading.js';
import {
  incrementReaderCounter,
  markReaderPerformance,
  markReaderPerformanceOnce,
  maximizeReaderCounter,
} from '../../reader-performance.js';
import { createTextButton } from '../../ui/text-button.js';
import { replacePdfAnnotationImageSources } from './pdf-annotation-assets.js';
import type { PdfAnnotationCapabilities } from './pdf-annotation-capabilities.js';
import {
  PdfAnnotationEditor,
  type PdfAnnotationInteraction,
  type PdfEditableAnnotationKind,
  type PdfProjectedHitTarget,
} from './pdf-annotation-editor.js';
import { PdfAnnotationPaint } from './pdf-annotation-paint.js';
import { inkGeometry } from './pdf-annotations.js';
import { PdfCommentBridge, type PdfJsCommentManagerRuntime } from './pdf-comment-bridge.js';
import { PdfCommentIndicators, type AnnotationPageBox } from './pdf-comment-indicators.js';
import { clearFrame, frameAnnotation } from './pdf-frame.js';
import type { MarkupView } from './pdf-markup-geometry.js';
import { PdfMarkup } from './pdf-markup.js';
import { bindPdfPinch, clampPdfScale } from './pdf-pinch.js';
import {
  PDFJS_ANNOTATION_EDITOR_PARAMS_TYPE,
  PDFJS_ANNOTATION_EDITOR_TYPE,
  type PdfRuntime,
} from './pdf-runtime.js';
import {
  PdfDomSelectionObserver,
  type PdfSelectionObserver,
  type PdfTextSelection,
} from './pdf-selection-observer.js';
import type { PdfViewportContext, PdfViewportFactory } from './pdf-session.js';
import type { PdfTextSearch } from './pdf-text-search.js';

const TEXT_LAYER_MODE_ENABLE = 1;
const ANNOTATION_MODE_ENABLE_FORMS = 2;
const MAX_CANVAS_PIXELS = 16_777_216;
const FIND_SELECTION_TIMEOUT_MS = 15_000;
const SCALE_DELTA = 1.1;
const VERTICAL_PADDING = 5;
const NAVIGATION_MARGIN_POINTS = 32;
const SCROLL_ROUNDING_TOLERANCE_POINTS = 2;
const ANNOTATION_MODE_EXIT_FALLBACK_FRAMES = 5;
const PDF_TO_CSS_UNITS = 96 / 72;
const ANNOTATION_HIGHLIGHT_COLORS =
  'yellow=#ffd400,red=#ff6666,green=#5fb236,blue=#2ea8e5,purple=#a28ae5,magenta=#e56eee,orange=#f19837,gray=#aaaaaa';
const ANNOTATION_ACTIVATION_SELECTOR =
  '[data-abyss-markup], .annotationLayer :is(.underlineAnnotation, .textAnnotation, .highlightAnnotation, .inkAnnotation, .freeTextAnnotation)[data-annotation-id], .annotationEditorLayer :is(.highlightEditor, .inkEditor, .freeTextEditor)[id]';

type PdfEventBus = InstanceType<PdfRuntime['pdfjsViewer']['EventBus']>;
type PdfLinkService = InstanceType<PdfRuntime['pdfjsViewer']['PDFLinkService']>;
type PdfViewer = InstanceType<PdfRuntime['pdfjsViewer']['PDFViewer']>;
type PdfFindController = InstanceType<PdfRuntime['pdfjsViewer']['PDFFindController']>;
type PdfEventListener = (event: unknown) => void;
type ScaleRequest = ReaderScale;

interface RebindablePdfViewer {
  setDocument(document: PDFDocumentProxy | null): void;
}

interface PdfViewerWithCommentManagerOptions {
  new (
    options: ConstructorParameters<PdfRuntime['pdfjsViewer']['PDFViewer']>[0] & {
      readonly commentManager?: PdfJsCommentManagerRuntime | undefined;
    },
  ): PdfViewer;
}

interface ViewerCreationContext {
  readonly eventBus: PdfEventBus;
  readonly findController: PdfFindController;
  readonly linkService: PdfLinkService;
  readonly root: HTMLDivElement;
  readonly viewerElement: HTMLDivElement;
}

interface ColorablePageView {
  pageColors: ResolvedReadingProfile['pageColors'] | { readonly invertImages: true };
}

interface RetryablePdfPageView {
  reset(): void;
  draw(): Promise<void>;
}

interface PdfPageViewGeometry {
  readonly viewport: {
    convertToViewportPoint?(x: number, y: number): readonly [number, number];
    convertToPdfPoint(x: number, y: number): readonly [number, number];
    readonly rawDims: {
      readonly pageHeight: number;
      readonly pageWidth: number;
      readonly pageX: number;
      readonly pageY: number;
    };
  };
}

interface ReadingPage {
  readonly pdfPage: PDFPageProxy | null;
  setPdfPage(page: PDFPageProxy): void;
  readonly viewport: {
    readonly height: number;
    readonly scale: number;
    convertToPdfPoint(x: number, y: number): readonly [number, number];
  };
}

interface VisiblePage {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly view: ReadingPage;
}

interface OpeningAnchor {
  readonly location: DocumentLocation;
  settled: DocumentLocation | null;
  loading: boolean;
}

interface NavigationRequest {
  readonly location: DocumentLocation;
  readonly passive: boolean;
}

interface PdfPageViewAnnotationState {
  hasEditableAnnotations?(): boolean;
}

interface AnnotationModeExitBarrier {
  frame: number | null;
  readonly generation: number;
  readonly ownerWindow: Window;
  readonly pages: Map<number, PdfPageViewAnnotationState>;
  quietFrames: number;
}

interface MeasuredPage extends AnnotationPageBox {
  readonly view: PdfPageViewGeometry & AnnotationPageBox['view'];
}

interface MountedAnnotationContext {
  readonly internalId: string;
  readonly pageIndex: number;
}

interface MeasuredAnnotation extends MountedAnnotationContext {
  readonly page: MeasuredPage | null;
  readonly rect: DOMRect;
}

interface AnnotationActivationTarget {
  readonly id: string;
  readonly node: HTMLElement;
}

interface FindRequest {
  readonly query: string;
  readonly hit: SearchHit;
  readonly signal: AbortSignal;
}

function record(event: unknown): Record<string, unknown> | null {
  return typeof event === 'object' && event !== null ? (event as Record<string, unknown>) : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function isElementTarget(target: EventTarget | null): target is Element {
  return target !== null && 'closest' in target && typeof target.closest === 'function';
}

function isNativeFreeTextEditingTarget(target: Element): boolean {
  const selectedEditor = target.closest('.annotationEditorLayer .freeTextEditor.selectedEditor');
  if (selectedEditor !== null && nativeFreeTextEditorIsActive(selectedEditor)) return true;
  return (
    (target
      .closest('[contenteditable]:not([contenteditable="false"])')
      ?.closest('.annotationEditorLayer .freeTextEditor') ?? null) !== null
  );
}

function nativeFreeTextEditorIsActive(selectedEditor: Element): boolean {
  const editorLayer = selectedEditor.closest('.annotationEditorLayer');
  const editorPopover = selectedEditor
    .closest('[data-abyss-document]')
    ?.querySelector('[data-annotation-editor-popover]:not([hidden])');
  return (
    editorLayer !== null &&
    editorPopover !== null &&
    editorPopover !== undefined &&
    !editorLayer.classList.contains('disabled') &&
    !editorLayer.classList.contains('nonEditing')
  );
}

function dragElement(target: Element): HTMLElement | null | undefined {
  return target.namespaceURI === 'http://www.w3.org/2000/svg'
    ? target.closest('svg')?.parentElement
    : (target as HTMLElement);
}

function isPlainMousePress(event: PointerEvent): boolean {
  return (
    event.isPrimary &&
    event.pointerType === 'mouse' &&
    event.button === 0 &&
    !event.altKey &&
    !hasNativeSelectionModifier(event) &&
    !event.defaultPrevented
  );
}

function hasNativeSelectionModifier(event: MouseEvent | PointerEvent): boolean {
  return event.ctrlKey || event.metaKey || event.shiftKey;
}

function nodeIsInTextLayer(root: HTMLElement, node: Node | null): boolean {
  return root.contains(node?.parentElement?.closest('.textLayer') ?? null);
}

function nativeAnnotationClickShouldPropagate(event: MouseEvent, target: Element): boolean {
  return (
    hasNativeSelectionModifier(event) ||
    event.detail >= 2 ||
    target.closest('.annotationEditorLayer .freeTextEditor') !== null
  );
}

const ANNOTATION_NODE_TYPES: ReadonlyArray<
  readonly [selector: string, type: ViewportAnnotationSnapshot['type']]
> = [
  ['.highlightEditor, .highlightAnnotation, .highlight', 'highlight'],
  ['.underlineAnnotation, .underline', 'underline'],
  ['.inkEditor, .inkAnnotation, .ink', 'ink'],
  ['.freeTextEditor, .freeTextAnnotation, .freetext', 'free-text'],
  ['.textAnnotation', 'text-note'],
];

function commentCapability(
  type: ViewportAnnotationSnapshot['type'],
): Pick<ViewportAnnotationSnapshot, 'canComment'> {
  return type === 'free-text' ? { canComment: false } : {};
}

function annotationTypeForNode(
  node: Element,
  binding: ReturnType<PdfAnnotationEditor['resolveNativeEditor']>,
): ViewportAnnotationSnapshot['type'] {
  if (binding?.textStyle !== undefined) return binding.textStyle;
  const kind = binding?.kind ?? null;
  const style = node.getAttribute('data-text-style');
  if (style === 'underline' || style === 'strikeout') return style;
  const editableType = annotationTypeForEditableKind(kind);
  if (editableType !== null) return editableType;
  return (
    ANNOTATION_NODE_TYPES.find(
      ([selector]) => node.matches(selector) || node.querySelector(selector) !== null,
    )?.[1] ?? 'unsupported'
  );
}

function annotationTypeForEditableKind(
  kind: PdfEditableAnnotationKind | null,
): ViewportAnnotationSnapshot['type'] | null {
  if (kind === 'highlight') return 'highlight';
  if (kind === 'ink') return 'ink';
  if (kind === 'freetext') return 'free-text';
  return null;
}

function annotationNodeColor(node: HTMLElement): string | undefined {
  const dataColor = node.dataset['color']?.trim();
  if (dataColor !== undefined && dataColor.length > 0) return dataColor;
  const inlineColor = node.style.getPropertyValue('--editor-highlight-color').trim();
  if (inlineColor.length > 0) return inlineColor;
  return undefined;
}

function annotationNodePageIndex(node: Element): number | null {
  const pageNumber = positiveInteger(
    Number(node.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber']),
  );
  return pageNumber === null ? null : pageNumber - 1;
}

function annotationNodeInternalId(node: HTMLElement): string {
  const elementId = node.id.trim();
  return elementId.length > 0 ? elementId : (node.dataset['annotationId']?.trim() ?? '');
}

function mountedAnnotationContext(node: HTMLElement): MountedAnnotationContext | null {
  const pageIndex = annotationNodePageIndex(node);
  const internalId = annotationNodeInternalId(node);
  return pageIndex === null || internalId.length === 0 ? null : { pageIndex, internalId };
}

function annotationNodeNativeId(
  node: HTMLElement,
  bindingId: string | undefined,
  internalId: string,
): string {
  return bindingId ?? node.dataset['annotationId']?.trim() ?? internalId;
}

function annotationNodeSelectedText(
  node: HTMLElement,
  selection: PdfTextSelection | null,
): string | undefined {
  if (selection !== null) return selection.text;
  const selectedText = node.dataset['selectedText'] ?? node.textContent.trim();
  return selectedText.length === 0 ? undefined : selectedText;
}

function annotationNodeList(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed))
      return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // PDF.js DOM metadata is not required to use JSON; accept a compact comma list.
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function sameViewportAnnotation(
  left: ViewportAnnotationSnapshot,
  right: ViewportAnnotationSnapshot,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export class PdfDocumentViewport implements DocumentViewport {
  readonly annotationTargets: AnnotationTargets = {
    isDrawing: () => this.annotationEditorInstance?.isDrawing === true,
    isInteractiveMark: (element, clientX, clientY) =>
      element.closest(
        '.annotationLayer section, .annotationEditorLayer .annotationEditor, .highlightEditor, .freeTextEditor, .inkEditor',
      ) !== null || this.annotationActivationTarget(element, clientX, clientY) !== null,
    isSelectedEditor: (element) =>
      element.closest(
        '.annotationEditorLayer :is(.highlightEditor, .inkEditor, .freeTextEditor).selectedEditor',
      ) !== null,
    isInactiveLayer: (element) => element.matches('.annotationEditorLayer.disabled.nonEditing'),
    isFocusSink: (element) =>
      element.matches('.annotationEditorLayer, .annotationEditorLayer .selectedEditor'),
  };

  readonly pageCount: number;

  private readonly events = new TypedEventSource<ViewportEvent>();
  private readonly listeners = new Map<string, PdfEventListener>();
  private eventBus: PdfEventBus | null = null;
  private linkService: PdfLinkService | null = null;
  private findController: PdfFindController | null = null;
  private viewer: PdfViewer | null = null;
  private readonly annotationPaint = new PdfAnnotationPaint();
  private markup: PdfMarkup | undefined;
  private annotationEditorInstance: PdfAnnotationEditor | null = null;
  private nativeTextPressPage: number | null = null;
  private commentBridge: PdfCommentBridge | null = null;
  private selectionObserverInstance: PdfDomSelectionObserver | null = null;
  private selectionSnapshotUnsubscribe: (() => void) | null = null;
  private annotationMutationUnsubscribe: (() => void) | null = null;
  private root: HTMLDivElement | null = null;
  private pinch?: ReturnType<typeof bindPdfPinch>;
  private arrival: { page: number; refresh: () => void; clear: () => void } | null = null;
  private viewerElement: HTMLDivElement | null = null;
  private destroyPromise: Promise<void> | null = null;
  private searchAbort: AbortController | null = null;
  private selectionAbort: AbortController | null = null;
  private currentSelection: PdfTextSelection | null = null;
  private annotationSnapshotFrame: number | null = null;
  private annotationModeExitBarrier: AnnotationModeExitBarrier | null = null;
  private annotationModeExitGeneration = 0;
  private readonly commentIndicators = new PdfCommentIndicators();
  private mountedAnnotationSnapshots = new Map<string, ViewportAnnotationSnapshot>();
  private lastQuery = '';
  private readonly failedPages = new Set<number>();
  private initialLayoutPending = false;
  private pagesInitialized = false;
  private imageInversion: boolean | undefined;
  private requestedPageColors: ResolvedReadingProfile['pageColors'] = null;
  private appliedPageColors: ResolvedReadingProfile['pageColors'] | undefined = null;
  private resizeObserver: ResizeObserver | null = null;
  private resizeFrame: number | null = null;
  private resizeTargetHasArea = true;
  private lastFitWidth = 0;
  private pendingLocation: NavigationRequest | null = null;
  private lastReadingPosition: DocumentLocation | null = null;
  private movedAnchor: DocumentLocation | null = null;
  private publishedAnchor: DocumentLocation | null = null;
  private openingAnchor: OpeningAnchor | null = null;
  private passiveNavigation = false;
  private scrollBaseline = { top: 0, page: 1, height: 0, width: 0 };
  private navigationRequestRevision = 0;
  private navigationLifecycleRevision = 0;
  private requestedLayout: ReaderLayout = { pages: 'single', scrolling: 'continuous' };
  private requestedScale: ScaleRequest = 'page-width';
  private scaleRequestRevision = 0;
  private applyingScale: ScaleRequest | null = null;
  private applyingLayout = false;

  constructor(
    private readonly pdf: PDFDocumentProxy,
    private readonly pdfjsViewer: PdfRuntime['pdfjsViewer'],
    private readonly textSearch: PdfTextSearch,
    private readonly context: PdfViewportContext,
  ) {
    this.pageCount = pdf.numPages;
  }

  get annotationCapabilities(): PdfAnnotationCapabilities {
    return this.context.annotationCapabilities;
  }

  async mount(host: HTMLElement): Promise<void> {
    if (this.destroyPromise !== null) throw new DOMException('Destroyed', 'InvalidStateError');
    if (this.root !== null) throw new DOMException('Already mounted', 'InvalidStateError');

    const root = host.createDiv({ cls: 'pdfViewerContainer' });
    root.dataset['documentViewport'] = '';
    root.dataset['pinchCapable'] = 'true';
    root.tabIndex = 0;
    const viewerElement = root.createDiv({ cls: 'pdfViewer' });
    this.attachRoot(root, viewerElement);

    const eventBus = new this.pdfjsViewer.EventBus();
    this.eventBus = eventBus;
    const linkService = new this.pdfjsViewer.PDFLinkService({ eventBus });
    this.linkService = linkService;
    const findController = new this.pdfjsViewer.PDFFindController({
      eventBus,
      linkService,
    });
    this.findController = findController;
    const viewer = this.createViewer({
      eventBus,
      findController,
      linkService,
      root,
      viewerElement,
    });

    this.viewer = viewer;
    this.annotationEditorInstance = this.createAnnotationEditor(eventBus, viewer);
    this.bindAnnotationProjection(this.annotationEditorInstance);
    this.bindEvents();
    this.registerRootListeners(root);
    this.pinch = bindPdfPinch(
      root,
      viewer,
      () =>
        this.pagesInitialized &&
        this.destroyPromise === null &&
        !this.drawingInk &&
        !root.hasAttribute('data-drawing-markup') &&
        this.annotationEditorInstance?.isDrawing !== true,
    );
    const Resize = (root.win as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    if (Resize !== undefined) {
      this.resizeObserver = new Resize(this.onResize);
      // Fitting a single page can toggle a scrollbar and resize the content box.
      // Only a change to the reader's outer bounds should trigger another fit.
      this.resizeObserver.observe(root, { box: 'border-box' });
    }

    linkService.setViewer(viewer);
    linkService.setDocument(this.pdf);
    viewer.setDocument(this.pdf);
  }

  private createViewer(context: ViewerCreationContext): PdfViewer {
    const { eventBus, findController, linkService, root, viewerElement } = context;
    const commentBridge =
      this.annotationCapabilities.readOnlyReason === null
        ? new PdfCommentBridge(root, {
            onColorChange: (color) => {
              this.annotationEditorInstance?.notifyNativeColorChange(color);
            },
            onFailure: ({ action, cause }) => {
              this.events.emit({ type: 'annotation-mutation-error', action, cause });
            },
            onNativeMutation: () => {
              this.annotationEditorInstance?.notifyNativeMutation();
            },
          })
        : null;
    this.commentBridge = commentBridge;
    const Base = this.pdfjsViewer.PDFViewer as PdfViewerWithCommentManagerOptions;
    const followLink = this.followLink.bind(this);
    class Viewer extends Base {
      override scrollPageIntoView(request: Parameters<PdfViewer['scrollPageIntoView']>[0]): void {
        // Only PDF links carry a destination page reference. Zoom and goToXY
        // use null and must stay synchronous to preserve the scroll anchor.
        // https://github.com/mozilla/pdf.js/blob/v6.5.438/web/pdf_link_service.js
        if (request.destArray?.[0] == null) super.scrollPageIntoView(request);
        else
          followLink(request.pageNumber, () => {
            super.scrollPageIntoView(request);
          });
      }
    }
    return new Viewer({
      container: root,
      viewer: viewerElement,
      eventBus,
      linkService,
      findController,
      textLayerMode: TEXT_LAYER_MODE_ENABLE,
      annotationMode: ANNOTATION_MODE_ENABLE_FORMS,
      annotationEditorMode:
        this.annotationCapabilities.readOnlyReason === null
          ? PDFJS_ANNOTATION_EDITOR_TYPE.NONE
          : PDFJS_ANNOTATION_EDITOR_TYPE.DISABLE,
      annotationEditorHighlightColors: ANNOTATION_HIGHLIGHT_COLORS,
      enablePermissions: true,
      supportsPinchToZoom: true,
      // Let PDF.js enforce its mobile pixel budget. Native selection avoids
      // rebuilding the SVG selection overlay as each text layer mounts.
      ...(Platform.isMobile
        ? { enableSelectionRendering: false, removePageBorders: true }
        : { maxCanvasPixels: MAX_CANVAS_PIXELS }),
      ...(commentBridge === null ? {} : { commentManager: commentBridge }),
    });
  }

  indicateLocation(location: DocumentLocation, target: NavigationTarget): void {
    this.arrival?.clear();
    const root = this.root;
    if (root === null || this.destroyPromise !== null) return;
    const marker = root.doc.createElement('div');
    marker.className = 'abyss-pdf-arrival';
    marker.setAttribute('aria-hidden', 'true');
    const refresh = (): void => {
      const page = this.pageElement(location.pageIndex + 1);
      if (page === null) return;
      if (marker.parentElement !== page) page.append(marker);
      const rect = headingBounds(page, target.label, this.destinationY(location));
      marker.hidden = rect === null;
      if (rect === null) return;
      const bounds = page.getBoundingClientRect();
      marker.style.left = `${String(rect.left - bounds.left - page.clientLeft)}px`;
      marker.style.top = `${String(rect.bottom - bounds.top - page.clientTop + 2)}px`;
      marker.style.width = `${String(rect.width)}px`;
    };
    refresh();
    const fade = root.win.setTimeout(() => {
      marker.addClass('is-fading');
    }, 700);
    const remove = root.win.setTimeout(() => {
      this.arrival?.clear();
    }, 1100);
    this.arrival = {
      page: location.pageIndex + 1,
      refresh,
      clear: () => {
        root.win.clearTimeout(fade);
        root.win.clearTimeout(remove);
        marker.remove();
        this.arrival = null;
      },
    };
  }

  private refreshArrival(pageNumber: number): void {
    if (this.arrival?.page === pageNumber) this.arrival.refresh();
  }

  private destinationY(location: DocumentLocation): number | undefined {
    const view = this.viewer?.getPageView(location.pageIndex) as unknown as
      PdfPageViewGeometry | undefined;
    const viewport = view?.viewport;
    if (viewport === undefined || location.y === undefined) return;
    const top = viewport.rawDims.pageY + viewport.rawDims.pageHeight;
    const y = location.coordinateSpace === 'page-points-top-left' ? top - location.y : location.y;
    const point = viewport.convertToViewportPoint?.(location.x ?? viewport.rawDims.pageX, y);
    return point === undefined ? undefined : Math.max(0, point[1]);
  }

  private beginNavigation(): number {
    this.selectionAbort?.abort();
    this.openingAnchor = null;
    this.pendingLocation = null;
    return ++this.navigationRequestRevision;
  }

  async goTo(
    location: DocumentLocation,
    options: { readonly passive: boolean } = { passive: false },
  ): Promise<void> {
    this.arrival?.clear();
    const revision = this.beginNavigation();
    const lifecycleRevision = this.navigationLifecycleRevision;
    this.requireMounted(this.linkService);
    await this.annotationEditorInstance?.abortInteraction(
      'PDF navigation cancelled the annotation interaction.',
    );
    if (!this.isCurrentNavigationRequest(revision, lifecycleRevision)) return;
    this.selectionObserverInstance?.invalidate();
    if (options.passive && location.coordinateSpace === 'page-points-top-left') {
      this.restoreReadingAnchor(location);
      return;
    }
    const request = { location, passive: options.passive };
    if (!this.pagesInitialized) {
      this.pendingLocation = request;
      return;
    }
    await this.navigateTo(request, revision, lifecycleRevision);
    if (!this.isCurrentNavigationRequest(revision, lifecycleRevision)) return;
    const viewer = this.requireMounted(this.viewer);
    this.refitPageHeight(viewer);
  }

  previewRendered(pageNumber: number, pdfPage: PDFPageProxy): void {
    // PDFViewer only cleans the thumbnail's operator list when the page is outside its buffer.
    // https://github.com/mozilla/pdf.js/blob/v6.5.438/web/pdf_viewer.js
    this.eventBus?.dispatch('thumbnailrendered', { source: this, pageNumber, pdfPage });
  }

  setScale(scale: ScaleRequest): void {
    const viewer = this.requireMounted(this.viewer);
    this.selectionObserverInstance?.invalidate();
    this.requestedScale = scale;
    this.scaleRequestRevision += 1;
    if (!this.pagesInitialized) {
      return;
    }
    this.applyScale(viewer, scale, this.scaleRequestRevision);
  }

  stepScale(direction: -1 | 1): void {
    const viewer = this.requireMounted(this.viewer);
    const current =
      typeof this.requestedScale === 'number' ? this.requestedScale : viewer.currentScale;
    const delta = direction > 0 ? SCALE_DELTA : 1 / SCALE_DELTA;
    const round = direction > 0 ? Math.ceil : Math.floor;
    const stepped = round(Number((current * delta).toFixed(2)) * 10) / 10;
    this.setScale(clampPdfScale(stepped));
  }

  setLayout(layout: ReaderLayout): void {
    const viewer = this.requireMounted(this.viewer);
    this.flushAnnotationModeExitBarrier();
    this.selectionObserverInstance?.invalidate();
    this.requestedLayout = { ...layout };
    if (!this.pagesInitialized) {
      return;
    }
    this.applyLayout(viewer, layout);
  }

  get imagesInverted(): boolean {
    return this.imageInversion ?? this.themeInvertsImages();
  }

  set imagesInverted(enabled: boolean) {
    this.setImageInversion(enabled);
  }

  resetImageInversion(): void {
    this.setImageInversion(undefined);
  }

  private setImageInversion(enabled: boolean | undefined): void {
    const previous = this.imagesInverted;
    this.imageInversion = enabled;
    if (previous === this.imagesInverted) return;
    this.appliedPageColors = undefined;
    if (this.pagesInitialized) this.applyPageColors(this.requireMounted(this.viewer));
  }

  // PDF.js maps black to foreground and white to paper in its final canvas pass.
  // Compensate only when that pass would reverse the requested polarity.
  private themeInvertsImages(): boolean {
    const colors = this.requestedPageColors;
    const win = this.root?.win as
      { CanvasRenderingContext2D?: typeof CanvasRenderingContext2D } | undefined;
    if (colors === null || !('filter' in (win?.CanvasRenderingContext2D?.prototype ?? {})))
      return false;
    return paperLuma(colors.background) < paperLuma(colors.foreground);
  }

  setReadingColors(appearance: ReadingAppearance): void {
    const root = this.requireMounted(this.root);
    const profile = readingProfile(appearance);
    if (profile.pageColors === null) {
      root.style.removeProperty('--abyss-reader-background');
      root.style.removeProperty('--abyss-reader-foreground');
    } else {
      root.setCssProps({
        '--abyss-reader-background': profile.pageColors.background,
        '--abyss-reader-foreground': profile.pageColors.foreground,
      });
    }
    root.setCssProps({
      '--abyss-reader-brightness': String(profile.brightness),
      '--abyss-reader-contrast': String(profile.contrast),
      '--abyss-reader-image-dim': String(profile.imageDim),
    });
    root.toggleAttribute('data-filter-canvas', profile.brightness !== 1 || profile.contrast !== 1);
    this.requestedPageColors = profile.pageColors;
    if (this.pagesInitialized) this.applyPageColors(this.requireMounted(this.viewer));
  }

  search(query: string): void {
    if (this.eventBus === null || this.destroyPromise !== null) return;
    const normalizedQuery = query.trim();
    this.selectionAbort?.abort();
    this.selectionAbort = null;
    this.lastQuery = normalizedQuery;
    if (normalizedQuery.length === 0) this.eventBus.dispatch('findbarclose', { source: this });
    else this.dispatchFind(normalizedQuery, false, '');
    this.searchAbort?.abort();
    const abortController = new AbortController();
    this.searchAbort = abortController;
    void this.textSearch
      .search(normalizedQuery, abortController.signal, (results) => {
        if (!abortController.signal.aborted && this.destroyPromise === null) {
          this.events.emit({ type: 'search-results', results });
        }
      })
      .catch((cause: unknown) => {
        if (!abortController.signal.aborted) {
          console.error('[abyss-documents] Failed to search PDF text', { cause });
          this.events.emit({
            type: 'search-results',
            results: { query: normalizedQuery, hits: [], complete: true, failed: true },
          });
        }
      });
  }

  searchAgain(direction: 'next' | 'previous'): void {
    if (this.lastQuery.length === 0 || this.eventBus === null) return;
    this.beginNavigation();
    this.dispatchFind(this.lastQuery, direction === 'previous', 'again');
  }

  async selectSearchHit(hit: SearchHit, query: string): Promise<void> {
    const normalizedQuery = query.trim();
    if (normalizedQuery.length === 0) {
      throw new DOMException('Cannot select a search hit without a query.', 'InvalidStateError');
    }
    const eventBus = this.requireMounted(this.eventBus);
    const findController = this.requireMounted(this.findController);
    this.beginNavigation();
    const abortController = new AbortController();
    this.selectionAbort = abortController;
    try {
      this.arrival?.clear();
      const { signal } = abortController;
      await this.dispatchFindAndWait(eventBus, findController, {
        query: normalizedQuery,
        hit,
        signal,
      });
      signal.throwIfAborted();
      await this.revealSearchHit(findController, hit, signal);
    } finally {
      if (this.selectionAbort === abortController) this.selectionAbort = null;
    }
  }

  private async revealSearchHit(
    findController: PdfFindController,
    hit: SearchHit,
    signal: AbortSignal,
  ): Promise<void> {
    if (hit.pageIndex === undefined) throw new Error('Missing page number.');
    if (this.scrollToRenderedMatch(hit)) return;
    const offsets = findController.pageMatches?.[hit.pageIndex] as readonly number[] | undefined;
    const offset = offsets?.[hit.matchIndex];
    if (offset === undefined) throw new Error('The PDF match has no text position.');
    const point = await this.textSearch.matchPoint(hit.pageIndex, offset, signal);
    signal.throwIfAborted();
    const view = this.viewer?.getPageView(hit.pageIndex) as ReadingPage | undefined;
    if (view?.pdfPage === null) {
      await this.loadNavigationPage(hit.pageIndex, () => !signal.aborted);
      signal.throwIfAborted();
    }
    this.requireMounted(this.linkService).goToXY(hit.pageIndex + 1, point.x, point.y, {
      center: 'both',
    });
  }

  private scrollToRenderedMatch(hit: SearchHit): boolean {
    if (hit.pageIndex === undefined) return false;
    const selected = this.pageElement(hit.pageIndex + 1)?.querySelector<HTMLElement>(
      '.textLayer .highlight.selected',
    );
    const bounds = selected?.getBoundingClientRect();
    if (
      typeof selected?.scrollIntoView === 'function' &&
      bounds !== undefined &&
      bounds.width > 0 &&
      bounds.height > 0
    ) {
      selected.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return true;
    }
    return false;
  }

  onEvent(listener: (event: ViewportEvent) => void): () => void {
    if (this.destroyPromise !== null) return () => undefined;
    return this.events.subscribe(listener);
  }

  focus(): void {
    this.requireMounted(this.viewer).focus();
  }

  get annotationEditor(): PdfAnnotationEditor | null {
    return this.annotationEditorInstance;
  }

  indicateAnnotation(id: string): boolean {
    if (this.markup?.select(id) === true) return true;
    const node = this.root?.querySelector<HTMLElement>(
      `.annotationLayer [data-annotation-id="${CSS.escape(id)}"]`,
    );
    if (node == null) return false;
    this.markRootAnnotationSelected(node);
    return true;
  }

  get annotationInteraction(): PdfAnnotationInteraction | null {
    return this.annotationEditorInstance;
  }

  get selectionObserver(): PdfSelectionObserver {
    return this.requireMounted(this.selectionObserverInstance);
  }

  projectSelectionRects(range: PdfTextSelection): readonly PdfPageRect[] {
    const selection = range.segments?.[0] ?? range;
    const clientRects =
      selection.clientRects.length === 0 ? [selection.clientRect] : selection.clientRects;
    return selection.pageIndex === undefined
      ? []
      : this.projectClientRects(selection.pageIndex, clientRects);
  }

  private measurePage(pageIndex: number): MeasuredPage | null {
    const view = this.requireMounted(this.viewer).getPageView(pageIndex) as
      MeasuredPage['view'] | undefined;
    if (view?.viewport === undefined) return null;
    const { div } = view;
    const bounds = div.getBoundingClientRect();
    const { clientLeft, clientTop } = div;
    return {
      view,
      box: {
        left: bounds.left + clientLeft,
        top: bounds.top + clientTop,
        width: bounds.width - 2 * clientLeft,
        height: bounds.height - 2 * clientTop,
      },
    };
  }

  private projectClientRects(
    pageIndex: number,
    clientRects: ReadonlyArray<Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>>,
    page = this.measurePage(pageIndex),
  ): readonly PdfPageRect[] {
    if (page === null) return [];
    const { view: pageView, box } = page;
    const { left: contentLeft, top: contentTop } = box;
    const pageTop = pageView.viewport.rawDims.pageY + pageView.viewport.rawDims.pageHeight;
    return clientRects.map((rect) => {
      const first = pageView.viewport.convertToPdfPoint(
        rect.left - contentLeft,
        rect.top - contentTop,
      );
      const second = pageView.viewport.convertToPdfPoint(
        rect.right - contentLeft,
        rect.bottom - contentTop,
      );
      const x = Math.min(first[0], second[0]);
      const y = pageTop - Math.max(first[1], second[1]);
      return {
        x,
        y,
        width: Math.abs(second[0] - first[0]),
        height: Math.abs(second[1] - first[1]),
      };
    });
  }

  destroy(): Promise<void> {
    if (this.destroyPromise === null) {
      const pending = Promise.resolve().then(() => this.destroyOnce());
      this.destroyPromise = pending;
      void pending.catch(() => {
        if (this.destroyPromise === pending) this.destroyPromise = null;
      });
    }
    return this.destroyPromise;
  }

  private async destroyOnce(): Promise<void> {
    if (this.commentBridge?.dispose() === false) {
      throw new DOMException(
        'The PDF annotation editor still has changes that could not be persisted.',
        'InvalidStateError',
      );
    }
    let failure: Error | undefined;
    const attempt = (operation: () => void): void => {
      try {
        operation();
      } catch (cause) {
        failure ??=
          cause instanceof Error
            ? cause
            : new Error(`Unknown PDF viewport cleanup failure: ${String(cause)}`);
      }
    };
    this.abortSearches();
    this.destroyEditorBridges(attempt);
    this.annotationPaint.clear();
    const eventBus = this.eventBus;
    this.resetDestroyedInteractionState();
    attempt(() => {
      this.disconnectResizeObserver();
    });
    if (eventBus !== null) {
      for (const [name, listener] of this.listeners) {
        attempt(() => {
          eventBus.off(name, listener);
        });
      }
      attempt(() => {
        eventBus.dispatch('findbarclose', { source: this });
      });
    }
    this.arrival?.clear();
    this.listeners.clear();

    attempt(() => {
      if (this.root !== null) this.unregisterRootListeners(this.root);
    });
    if (this.viewer !== null) {
      attempt(() => {
        (this.viewer as unknown as RebindablePdfViewer).setDocument(null);
      });
    }
    attempt(() => {
      this.viewer?.cleanup();
    });
    attempt(() => {
      this.linkService?.setDocument(null);
    });
    attempt(() => {
      this.root?.remove();
    });

    this.failedPages.clear();
    this.events.clear();
    this.eventBus = null;
    this.linkService = null;
    this.clearOwnedViewerReferences();
    this.viewerElement = null;
    this.root = null;
    if (failure !== undefined) throw failure;
  }

  private destroyEditorBridges(attempt: (operation: () => void) => void): void {
    attempt(() => {
      this.selectionSnapshotUnsubscribe?.();
      this.selectionSnapshotUnsubscribe = null;
    });
    attempt(() => {
      this.annotationMutationUnsubscribe?.();
      this.annotationMutationUnsubscribe = null;
    });
    attempt(() => {
      this.markup?.destroy();
      this.markup = undefined;
      this.selectionObserverInstance?.destroy();
    });
    attempt(() => {
      this.annotationEditorInstance?.destroy();
    });
  }

  private resetDestroyedInteractionState(): void {
    this.requestedPageColors = null;
    this.clearPendingInteractions();
    this.currentSelection = null;
    this.mountedAnnotationSnapshots.clear();
    this.commentIndicators.clear();
    this.cancelAnnotationModeExitBarrier();
    this.cancelAnnotationSnapshotFrame();
  }

  private clearOwnedViewerReferences(): void {
    this.findController = null;
    this.viewer = null;
    this.annotationEditorInstance = null;
    this.commentBridge = null;
    this.selectionObserverInstance = null;
  }

  private prepareAnnotationDrag?: AnnotationDrag;
  private cancelAnnotationDrag: (() => void) | null = null;

  setAnnotationDrag(prepare: AnnotationDrag): void {
    this.prepareAnnotationDrag = prepare;
  }

  private dragTarget(mark: AnnotationActivationTarget): AnnotationDragTarget {
    const continuationOf = this.markup?.continuationOf(mark.id);
    return {
      id: mark.id,
      pageIndex: annotationNodePageIndex(mark.node),
      ...(continuationOf === undefined ? {} : { continuationOf }),
    };
  }

  private readonly armAnnotationDrag = (event: PointerEvent): void => {
    this.cancelAnnotationDrag?.();
    const target = event.target;
    if (
      this.prepareAnnotationDrag === undefined ||
      !isPlainMousePress(event) ||
      !isElementTarget(target)
    )
      return;
    if (
      target.closest('.resizer, .inkEditor.selectedEditor, .freeTextEditor.selectedEditor') !== null
    )
      return;
    const mark = this.annotationActivationTarget(target, event.clientX, event.clientY);
    if (mark === null) return;
    const start = this.prepareAnnotationDrag(this.dragTarget(mark));
    if (start === null) return;
    const source = dragElement(target);
    if (source == null) return;
    this.armDragSource(source, start, mark.node);
  };

  private armDragSource(
    source: HTMLElement,
    start: (data: DataTransfer) => boolean,
    mark: HTMLElement,
  ): void {
    const original = source.getAttribute('draggable');
    source.draggable = true;
    const owner = source.win;
    const abort = new AbortController();
    const options = { capture: true, signal: abort.signal };
    const release = (): void => {
      abort.abort();
      if (original === null) source.removeAttribute('draggable');
      else source.setAttribute('draggable', original);
      this.cancelAnnotationDrag = null;
    };
    this.cancelAnnotationDrag = release;
    source.addEventListener(
      'dragstart',
      (event) => {
        if (event.dataTransfer === null || !start(event.dataTransfer)) {
          event.preventDefault();
          release();
          return;
        }
        event.dataTransfer.effectAllowed = 'copy';
        if (source !== mark) event.dataTransfer.setDragImage(mark, 8, 8);
        event.stopPropagation();
      },
      options,
    );
    for (const name of ['pointerup', 'pointercancel', 'dragend'])
      owner.addEventListener(name, release, options);
    owner.addEventListener('blur', release, { signal: abort.signal });
  }

  private attachRoot(root: HTMLDivElement, viewerElement: HTMLDivElement): void {
    this.root = root;
    this.viewerElement = viewerElement;
    this.markup = new PdfMarkup({
      root,
      storage: this.pdf.annotationStorage,
      view: (index) => this.viewer?.getPageView(index) as MarkupView | undefined,
      command: (cmd, undo) => {
        this.requireMounted(this.annotationEditorInstance).addMarkupCommand(cmd, undo);
      },
      focus: (focus, id) => {
        this.events.emit({ type: 'annotation-select', nativeId: id });
        this.annotationEditorInstance?.focusMarkup(focus);
      },
      clear: () => {
        this.clearRootAnnotationSelection();
      },
      change: (change) => {
        this.events.emit({ type: 'annotation-change', change });
      },
      fail: (cause) => {
        this.events.emit({ type: 'annotation-mutation-error', action: 'open-annotation', cause });
      },
    });
    root.addEventListener('pointerdown', this.armAnnotationDrag, true);
    this.selectionObserverInstance = new PdfDomSelectionObserver(root);
    this.selectionSnapshotUnsubscribe = this.selectionObserverInstance.onSelection((selection) => {
      this.currentSelection = selection;
    });
  }

  // Hybrid Search may render a preview from this proxy. The session keeps ownership.
  private readonly lendPdf = (event: Event): void => {
    if (this.destroyPromise !== null || event.target !== this.root) return;
    const receive = (event as CustomEvent<((pdf: PDFDocumentProxy) => void) | undefined>).detail;
    if (typeof receive === 'function') receive(this.pdf);
  };

  private registerRootListeners(root: HTMLElement): void {
    root.addEventListener('hybrid-search:borrow-pdf-v1', this.lendPdf);
    root.addEventListener('scroll', this.onRootScroll);
    root.addEventListener('pointerdown', this.onRootPointerDown, { capture: true });
    root.addEventListener('mousedown', this.onRootMouseDown, { capture: true });
    root.addEventListener('click', this.onRootClick, { capture: true });
    root.addEventListener('contextmenu', this.onRootContextMenu, { capture: true });
  }

  private unregisterRootListeners(root: HTMLElement): void {
    root.removeEventListener('hybrid-search:borrow-pdf-v1', this.lendPdf);
    this.pinch?.unload();
    this.cancelAnnotationDrag?.();
    root.removeEventListener('pointerdown', this.armAnnotationDrag, true);
    root.removeEventListener('scroll', this.onRootScroll);
    root.removeEventListener('pointerdown', this.onRootPointerDown, { capture: true });
    root.removeEventListener('mousedown', this.onRootMouseDown, { capture: true });
    root.removeEventListener('click', this.onRootClick, { capture: true });
    root.removeEventListener('contextmenu', this.onRootContextMenu, { capture: true });
  }

  private createAnnotationEditor(
    eventBus: PdfEventBus,
    viewer: PdfViewer,
  ): PdfAnnotationEditor | null {
    if (this.annotationCapabilities.readOnlyReason !== null) return null;
    return new PdfAnnotationEditor({
      annotationRoot: this.requireMounted(this.root),
      markup: this.markup,
      annotationEditorParamsType: PDFJS_ANNOTATION_EDITOR_PARAMS_TYPE,
      annotationEditorType: PDFJS_ANNOTATION_EDITOR_TYPE,
      commentBridge: this.requireMounted(this.commentBridge),
      eventBus,
      onModeTransition: (entering) => {
        if (this.root !== null) this.annotationPaint.begin(this.root, entering);
      },
      onAnnotationSelectionClear: () => {
        this.publishRootAnnotationSelectionCleared();
      },
      pdf: this.pdf,
      selectionObserver: this.requireMounted(this.selectionObserverInstance),
      viewer,
    });
  }

  private bindAnnotationProjection(editor: PdfAnnotationEditor | null): void {
    this.annotationMutationUnsubscribe?.();
    this.annotationMutationUnsubscribe =
      editor?.onMutation(() => {
        this.scheduleAnnotationSnapshot();
      }) ?? null;
  }

  private initializePageLayout(): void {
    const viewer = this.requireMounted(this.viewer);
    this.initialLayoutPending = false;
    this.pagesInitialized = true;
    this.applyPageColors(viewer);
    this.applyLayout(viewer, this.requestedLayout);
    this.applyScale(viewer, this.requestedScale, this.scaleRequestRevision);
    this.flushPendingLocation();
    this.applyOpeningAnchor();
  }

  private bindEvents(): void {
    this.bind('pagesinit', () => {
      const root = this.requireMounted(this.root);
      // A verified save may remount a background tab with zero width. PDF.js
      // would compute a negative fit scale and try to scroll a hidden page.
      if (this.resizeObserver !== null && (root.clientWidth <= 0 || root.clientHeight <= 0)) {
        this.initialLayoutPending = true;
        return;
      }
      this.initializePageLayout();
    });
    this.bind('pagesloaded', () => {
      // Earlier pages can change size when PDF.js replaces first-page placeholders.
      this.onRootScroll();
      this.applyOpeningAnchor();
    });
    this.bind('pagechanging', (event) => {
      this.onPageChanging(event);
    });
    this.bind('updateviewarea', (event) => {
      this.onViewAreaChanged(event);
    });
    this.bind('scalechanging', (event) => {
      this.annotationPaint.clear();
      this.onScaleChanging(event);
    });
    this.bind('pagerendered', (event) => {
      this.onPageRendered(event);
    });
    this.bind('textlayerrendered', (event) => {
      const pageNumber = positiveInteger(record(event)?.['pageNumber']);
      if (pageNumber !== null)
        this.selectionObserverInstance?.handleTextLayerRendered(pageNumber - 1);
      if (pageNumber !== null) this.refreshArrival(pageNumber);
      incrementReaderCounter('firstTextLayers');
      markReaderPerformanceOnce('first-text-layer');
      markReaderPerformance('text-layer');
    });
    this.bind('annotationlayerrendered', (event) => {
      const pageNumber = positiveInteger(record(event)?.['pageNumber']);
      if (pageNumber === null) return;
      const page = this.pageElement(pageNumber);
      if (page !== null) replacePdfAnnotationImageSources(page, annotationImageData);
      this.markup?.render(pageNumber - 1);
      this.publishAnnotationLayerSnapshot(event, pageNumber - 1);
      this.events.emit({ type: 'annotation-layer-rendered', pageIndex: pageNumber - 1 });
    });
    this.bind('annotationeditormodechanged', (event) => {
      this.annotationPaint.editorsReady();
      this.beginAnnotationModeExitSnapshot(event);
    });
  }

  private scheduleAnnotationSnapshot(): void {
    const root = this.root;
    if (root === null || this.annotationModeExitBarrier !== null) return;
    const ownerWindow = root.ownerDocument.defaultView;
    if (ownerWindow === null || this.annotationSnapshotFrame !== null) return;
    const generation = this.annotationModeExitGeneration;
    const editor = this.annotationEditorInstance;
    const frame = ownerWindow.requestAnimationFrame(() => {
      const publish = (): void => {
        if (
          this.annotationSnapshotFrame !== frame ||
          this.annotationModeExitGeneration !== generation ||
          this.annotationEditorInstance !== editor ||
          this.root !== root
        )
          return;
        this.annotationSnapshotFrame = null;
        if (this.annotationModeExitBarrier !== null) return;
        this.publishMountedAnnotationSnapshot(true);
      };
      const closing = editor?.contextualClose ?? null;
      if (closing === null) publish();
      else void closing.then(publish, publish);
    });
    this.annotationSnapshotFrame = frame;
  }

  private beginAnnotationModeExitSnapshot(event: unknown): void {
    if (record(event)?.['mode'] !== PDFJS_ANNOTATION_EDITOR_TYPE.NONE) {
      this.flushAnnotationModeExitBarrier();
      return;
    }
    this.cancelAnnotationModeExitBarrier();
    this.cancelAnnotationSnapshotFrame();
    const pages = this.loadedEditableAnnotationPages();
    const ownerWindow = this.root?.ownerDocument.defaultView ?? null;
    if (pages.size === 0 || ownerWindow === null) {
      this.scheduleAnnotationSnapshot();
      return;
    }
    const barrier: AnnotationModeExitBarrier = {
      frame: null,
      generation: ++this.annotationModeExitGeneration,
      ownerWindow,
      pages,
      quietFrames: 0,
    };
    this.annotationModeExitBarrier = barrier;
    this.scheduleAnnotationModeExitSettlement(barrier);
  }

  private loadedEditableAnnotationPages(): Map<number, PdfPageViewAnnotationState> {
    const viewer = this.viewer;
    if (viewer === null) return new Map();
    return new Map(
      [...this.loadedAnnotationPages()].flatMap((pageIndex) => {
        const pageView = viewer.getPageView(pageIndex) as PdfPageViewAnnotationState | undefined;
        return pageView !== undefined && pageView.hasEditableAnnotations?.() !== false
          ? [[pageIndex, pageView] as const]
          : [];
      }),
    );
  }

  private readonly observedLayers = new WeakSet<Element>();

  // A new layer adds one page. Repaints and mutations can change existing
  // editors across multiple pages and still need a full snapshot.
  private newAnnotationPage(pageIndex: number): HTMLElement | null {
    const page = this.pageElement(pageIndex + 1);
    const layer = page?.querySelector('.annotationLayer');
    if (layer == null || this.observedLayers.has(layer)) return null;
    this.observedLayers.add(layer);
    return page;
  }

  private publishAnnotationLayerSnapshot(event: unknown, pageIndex: number): void {
    if (!this.annotationLayerEventIsCurrent(event, pageIndex)) return;
    const barrier = this.annotationModeExitBarrier;
    if (barrier === null) {
      this.publishMountedAnnotationSnapshot(false, this.newAnnotationPage(pageIndex));
      return;
    }
    const source = record(event)?.['source'];
    const expected = barrier.pages.get(pageIndex);
    if (expected !== undefined && (source === undefined || source === expected)) {
      barrier.pages.delete(pageIndex);
      barrier.quietFrames = 0;
    }
    if (barrier.pages.size > 0) return;
    this.completeAnnotationModeExitBarrier(barrier);
  }

  private annotationLayerEventIsCurrent(event: unknown, pageIndex: number): boolean {
    const source = record(event)?.['source'];
    if (source === undefined) return true;
    const current = this.viewer?.getPageView(pageIndex) as PdfPageViewAnnotationState | undefined;
    return Object.is(source, current);
  }

  private scheduleAnnotationModeExitSettlement(barrier: AnnotationModeExitBarrier): void {
    barrier.frame = barrier.ownerWindow.requestAnimationFrame(() => {
      barrier.frame = null;
      if (
        this.annotationModeExitBarrier !== barrier ||
        barrier.generation !== this.annotationModeExitGeneration
      )
        return;
      this.pruneAnnotationModeExitPages(barrier);
      barrier.quietFrames += 1;
      if (barrier.pages.size === 0 || barrier.quietFrames >= ANNOTATION_MODE_EXIT_FALLBACK_FRAMES) {
        this.completeAnnotationModeExitBarrier(barrier);
        return;
      }
      this.scheduleAnnotationModeExitSettlement(barrier);
    });
  }

  private pruneAnnotationModeExitPages(barrier: AnnotationModeExitBarrier): void {
    const viewer = this.viewer;
    for (const [pageIndex, pageView] of barrier.pages) {
      const current = viewer?.getPageView(pageIndex) as PdfPageViewAnnotationState | undefined;
      if (
        current !== pageView ||
        this.pageElement(pageIndex + 1) === null ||
        pageView.hasEditableAnnotations?.() === false
      )
        barrier.pages.delete(pageIndex);
    }
  }

  private completeAnnotationModeExitBarrier(barrier: AnnotationModeExitBarrier): void {
    if (this.annotationModeExitBarrier !== barrier) return;
    this.cancelAnnotationModeExitBarrier();
    this.scheduleAnnotationSnapshot();
  }

  private flushAnnotationModeExitBarrier(): void {
    if (this.annotationModeExitBarrier === null && this.annotationSnapshotFrame === null) return;
    this.cancelAnnotationSnapshotFrame();
    this.cancelAnnotationModeExitBarrier();
    this.publishMountedAnnotationSnapshot(true);
  }

  private cancelAnnotationModeExitBarrier(): void {
    const barrier = this.annotationModeExitBarrier;
    this.annotationModeExitBarrier = null;
    this.annotationModeExitGeneration += 1;
    if (barrier !== null && barrier.frame !== null)
      barrier.ownerWindow.cancelAnimationFrame(barrier.frame);
  }

  private cancelAnnotationSnapshotFrame(): void {
    if (this.annotationSnapshotFrame === null) return;
    this.root?.ownerDocument.defaultView?.cancelAnimationFrame(this.annotationSnapshotFrame);
    this.annotationSnapshotFrame = null;
  }

  private publishMountedAnnotationSnapshot(
    detectRemovals = false,
    page: HTMLElement | null = null,
  ): void {
    if (this.destroyPromise !== null || this.root === null || this.viewer === null) return;
    const annotations = this.collectMountedAnnotationSnapshots(page);
    const loadedPages = this.loadedAnnotationPages();
    const next = new Map(
      [...this.mountedAnnotationSnapshots].filter(([, annotation]) =>
        loadedPages.has(annotation.pageIndex),
      ),
    );
    for (const annotation of annotations) next.set(annotation.nativeId, annotation);
    this.emitMountedAnnotationUpserts(annotations);
    if (detectRemovals) this.removeMissingMountedAnnotations(annotations, next, loadedPages);
    this.mountedAnnotationSnapshots = next;
    this.events.emit({ type: 'annotation-snapshot', annotations });
  }

  private emitMountedAnnotationUpserts(annotations: readonly ViewportAnnotationSnapshot[]): void {
    for (const annotation of annotations) {
      const previous = this.mountedAnnotationSnapshots.get(annotation.nativeId);
      if (previous !== undefined && sameViewportAnnotation(previous, annotation)) continue;
      this.events.emit({
        type: 'annotation-change',
        change: { operation: 'upsert', annotation },
      });
    }
  }

  private removeMissingMountedAnnotations(
    annotations: readonly ViewportAnnotationSnapshot[],
    next: Map<string, ViewportAnnotationSnapshot>,
    loadedPages: ReadonlySet<number>,
  ): void {
    const currentIds = new Set(annotations.map((annotation) => annotation.nativeId));
    for (const previous of this.mountedAnnotationSnapshots.values()) {
      if (!loadedPages.has(previous.pageIndex) || currentIds.has(previous.nativeId)) continue;
      next.delete(previous.nativeId);
      this.emitMountedAnnotationRemoval(previous);
    }
  }

  private emitMountedAnnotationRemoval(previous: ViewportAnnotationSnapshot): void {
    this.events.emit({
      type: 'annotation-change',
      change: {
        operation: 'remove',
        nativeId: previous.nativeId,
        ...(previous.provisionalId === undefined ? {} : { provisionalId: previous.provisionalId }),
      },
    });
  }

  private loadedAnnotationPages(): ReadonlySet<number> {
    const root = this.requireMounted(this.root);
    const pages = new Set<number>();
    const layers = Array.from(
      root.querySelectorAll<HTMLElement>('.annotationLayer, .annotationEditorLayer'),
    );
    for (const layer of layers) {
      const pageNumber = positiveInteger(
        Number(layer.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber']),
      );
      if (pageNumber !== null) pages.add(pageNumber - 1);
    }
    return pages;
  }

  private collectMountedAnnotationSnapshots(
    page: HTMLElement | null,
  ): readonly ViewportAnnotationSnapshot[] {
    const root = page ?? this.requireMounted(this.root);
    const nodes = Array.from(
      root.querySelectorAll<HTMLElement>(
        '.annotationLayer :is(.highlightAnnotation, .underlineAnnotation, .inkAnnotation, .freeTextAnnotation, .textAnnotation)[data-annotation-id], .annotationEditorLayer :is(.highlightEditor, .inkEditor, .freeTextEditor)[id]',
      ),
    );
    const snapshots = new Map<string, ViewportAnnotationSnapshot>();
    // Snapshot geometry is valid only for this synchronous read pass. Zoom,
    // scroll and page recycling must see fresh bounds on the next pass.
    const pages = new Map<number, MeasuredPage | null>();
    for (const node of nodes) {
      const snapshot = this.snapshotForMountedAnnotation(node, pages);
      if (snapshot !== null) snapshots.set(snapshot.nativeId, snapshot);
    }
    this.commentIndicators.flush(page);
    // Only the exact native undo command can revive an explicitly deleted row.
    // Wait until passive and live layers have been merged so the flag isn't lost.
    return [...snapshots.values()].map((snapshot) =>
      this.annotationEditorInstance?.takeRestoredAnnotation(
        snapshot.nativeId,
        snapshot.runtimeId,
      ) === true
        ? { ...snapshot, authoritative: true }
        : snapshot,
    );
  }

  private snapshotForMountedAnnotation(
    node: HTMLElement,
    pages: Map<number, MeasuredPage | null>,
  ): ViewportAnnotationSnapshot | null {
    const context = mountedAnnotationContext(node);
    if (context === null) return null;
    const binding = this.annotationEditorInstance?.resolveNativeEditor(context.internalId) ?? null;
    const nativeId = annotationNodeNativeId(node, binding?.id, context.internalId);
    if (nativeId.length === 0) return null;
    // PDF.js keeps deleted originals mounted so undo can show them again.
    if (
      node.hasAttribute('data-annotation-id') &&
      this.annotationEditorInstance?.isDeletedAnnotationElement(nativeId) === true
    )
      return null;
    const measured = this.measureAnnotation(node, context, pages);
    this.commentIndicators.observe(node, nativeId, measured, binding?.hasComment);
    return this.createMountedAnnotationSnapshot(node, measured, nativeId, binding);
  }

  private measureAnnotation(
    node: HTMLElement,
    context: MountedAnnotationContext,
    pages: Map<number, MeasuredPage | null>,
  ): MeasuredAnnotation {
    const { pageIndex } = context;
    let page = pages.get(pageIndex);
    if (page === undefined) {
      page = this.measurePage(pageIndex);
      pages.set(pageIndex, page);
    }
    return { ...context, page, rect: node.getBoundingClientRect() };
  }

  private liveInk(
    page: MeasuredPage | null,
    id: string,
    binding: ReturnType<PdfAnnotationEditor['resolveNativeEditor']>,
  ): ViewportAnnotationSnapshot['ink'] {
    if (page === null || binding?.kind !== 'ink') return undefined;
    const dims = page.view.viewport.rawDims;
    return inkGeometry(this.annotationEditorInstance?.inkSamples(id), dims.pageY + dims.pageHeight);
  }

  private createMountedAnnotationSnapshot(
    node: HTMLElement,
    context: MeasuredAnnotation,
    nativeId: string,
    binding: ReturnType<PdfAnnotationEditor['resolveNativeEditor']>,
  ): ViewportAnnotationSnapshot {
    const { internalId: runtimeId, pageIndex, page } = context;
    const selected = this.annotationSelectionFor(node, pageIndex);
    const selectedText = annotationNodeSelectedText(node, selected);
    const color = binding === null ? annotationNodeColor(node) : (binding.color ?? undefined);
    const comment = node.dataset['comment'];
    const type = annotationTypeForNode(node, binding);
    return {
      nativeId,
      ...(selected === null ? {} : { provisionalId: selected.token }),
      pageIndex,
      type,
      ...commentCapability(type),
      rects: this.annotationNodeRects(context, selected),
      ink: this.liveInk(page, runtimeId, binding),
      ...(selectedText === undefined ? {} : { selectedText }),
      ...(color === undefined ? {} : { color }),
      ...(comment === undefined ? {} : { comment }),
      tags: annotationNodeList(node.dataset['tags']),
      links: annotationNodeList(node.dataset['links']),
      ...(binding === null ? {} : { runtimeId, writable: true }),
    };
  }

  private annotationNodeRects(
    context: MeasuredAnnotation,
    selected: PdfTextSelection | null,
  ): readonly PdfPageRect[] {
    return selected === null
      ? this.projectClientRects(context.pageIndex, [context.rect], context.page)
      : this.projectSelectionRects(selected);
  }

  private annotationSelectionFor(node: HTMLElement, pageIndex: number): PdfTextSelection | null {
    const selection = this.currentSelection;
    return selection?.pageIndex === pageIndex && node.matches('.selectedEditor') ? selection : null;
  }

  private bind(name: string, listener: PdfEventListener): void {
    const guarded: PdfEventListener = (event) => {
      try {
        listener(event);
      } catch (cause) {
        console.error('[abyss-documents] Failed to handle a PDF viewer event', {
          event: name,
          cause,
        });
      }
    };
    this.listeners.set(name, guarded);
    this.requireMounted(this.eventBus).on(name, guarded);
  }

  get resumeLocation(): DocumentLocation | null {
    // A hidden tab may still have the initial page-one updateviewarea event.
    // Prefer the exact scroll or opening target over that rounded reading line.
    const anchor = this.readingAnchor ?? this.openingAnchor?.location;
    if (anchor !== undefined) return anchor;
    const location = this.lastReadingPosition;
    if (location?.y === undefined) return null;
    return { ...location, y: location.y + SCROLL_ROUNDING_TOLERANCE_POINTS };
  }

  get readingAnchor(): DocumentLocation | null {
    // Closing a leaf can run before the browser delivers its next scroll event.
    this.captureMotion();
    return this.movedAnchor;
  }

  private visibleRoot(): HTMLElement | null {
    const root = this.root;
    if (
      !this.pagesInitialized ||
      root?.isConnected !== true ||
      root.clientWidth <= 0 ||
      root.clientHeight <= 0
    )
      return null;
    return root;
  }

  private resetScrollBaseline(): void {
    const root = this.root;
    if (root === null) return;
    this.scrollBaseline = {
      top: root.scrollTop,
      page: this.viewer?.currentPageNumber ?? 1,
      height: root.clientHeight,
      width: root.clientWidth,
    };
  }

  private movedSinceLayout(root: HTMLElement, viewer: PdfViewer): boolean {
    const previous = this.scrollBaseline;
    if (root.clientHeight !== previous.height || root.clientWidth !== previous.width) {
      this.resetScrollBaseline();
      // A resize may clamp the bottom of the document or race an undelivered scroll.
      const clamped =
        root.scrollTop < previous.top &&
        root.scrollTop + root.clientHeight >= root.scrollHeight - 1;
      return root.scrollTop !== previous.top && !clamped;
    }
    return (
      root.scrollTop !== previous.top ||
      (this.requestedLayout.scrolling === 'page-by-page' &&
        viewer.currentPageNumber !== previous.page)
    );
  }

  private visiblePosition(
    root: HTMLElement,
    viewer: PdfViewer,
  ): { first: VisiblePage; location: DocumentLocation } | null {
    // Match PDF.js _updateLocation: first in document order, before sorting by visibility.
    const { first } = viewer._getVisiblePages() as { first?: VisiblePage };
    if (first === undefined) return null;
    return {
      first,
      location: {
        coordinateSpace: 'page-points-top-left',
        pageIndex: first.id - 1,
        y: Math.max(0, root.scrollTop - first.y) / first.view.viewport.scale,
      },
    };
  }

  private atOpeningAnchor(location: DocumentLocation, scale: number): boolean {
    const opening = this.openingAnchor;
    if (opening === null) return false;
    // A tall pane can clamp the destination before browser scroll anchoring
    // moves the same passage with the page as earlier crops load.
    const matches = (anchor: DocumentLocation | null): boolean =>
      anchor?.pageIndex === location.pageIndex &&
      Math.abs((anchor.y ?? 0) - (location.y ?? 0)) * scale < 1;
    return matches(opening.location) || matches(opening.settled);
  }

  private captureMotion(): VisiblePage | null {
    if (this.applyingLayout || this.applyingScale !== null || this.passiveNavigation) return null;
    const root = this.visibleRoot();
    const viewer = this.viewer;
    if (root === null || viewer === null) return null;
    if (!this.movedSinceLayout(root, viewer)) return null;
    const position = this.visiblePosition(root, viewer);
    if (position === null) return null;
    this.resetScrollBaseline();
    if (this.atOpeningAnchor(position.location, position.first.view.viewport.scale)) return null;
    this.openingAnchor = null;
    this.movedAnchor = position.location;
    return position.first;
  }

  private readonly onRootScroll = (): void => {
    const first = this.captureMotion();
    if (first === null) return;
    const root = this.requireMounted(this.root);
    const [, top] = first.view.viewport.convertToPdfPoint(
      root.scrollLeft - first.x,
      root.scrollTop - first.y,
    );
    this.publishReadingPosition(first.id - 1, top);
  };

  private onViewAreaChanged(event: unknown): void {
    const location = record(record(event)?.['location']);
    const pageNumber = positiveInteger(location?.['pageNumber']);
    const top = location?.['top'];
    if (pageNumber === null || typeof top !== 'number' || !Number.isFinite(top)) return;
    this.captureMotion();
    this.publishReadingPosition(pageNumber - 1, top);
  }

  private publishReadingPosition(pageIndex: number, top: number): void {
    // PDF.js reports the top of the first visible page in bottom-left PDF coordinates.
    const y = top - this.navigationMargin() - SCROLL_ROUNDING_TOLERANCE_POINTS;
    if (
      this.lastReadingPosition?.pageIndex === pageIndex &&
      this.lastReadingPosition.y === y &&
      this.publishedAnchor === this.movedAnchor
    )
      return;
    this.publishedAnchor = this.movedAnchor;
    this.lastReadingPosition = { pageIndex, coordinateSpace: 'pdf-points-bottom-left', y };
    this.events.emit({ type: 'reading-position', location: this.lastReadingPosition });
  }

  private navigationMargin(): number {
    const height = this.requireMounted(this.root).clientHeight;
    if (height === 0) return NAVIGATION_MARGIN_POINTS;
    const scale = this.requireMounted(this.viewer).currentScale * PDF_TO_CSS_UNITS;
    return Math.min(NAVIGATION_MARGIN_POINTS, height / (4 * scale));
  }

  private onPageChanging(event: unknown): void {
    const pageNumber = positiveInteger(record(event)?.['pageNumber']);
    if (pageNumber === null) return;
    const pageIndex = pageNumber - 1;
    this.selectionObserverInstance?.handlePageChange(pageIndex);
    this.events.emit({ type: 'page-change', pageIndex });
    if (this.viewer !== null) this.refitPageHeight(this.viewer);
  }

  private onScaleChanging(event: unknown): void {
    if (this.applyingLayout) return;
    this.resetScrollBaseline();
    const data = record(event);
    if (data === null) return;
    const eventScale = this.scaleFromEvent(data);
    if (eventScale === null) return;
    this.selectionObserverInstance?.invalidate();
    this.requestedScale = eventScale;
    this.scaleRequestRevision += 1;
    this.events.emit({ type: 'scale-change', scale: eventScale });
    this.events.emit({ type: 'geometry-change', reason: 'scale' });
  }

  private scaleFromEvent(data: Record<string, unknown>): ReaderScale | null {
    let result: ReaderScale | null = this.applyingScale;
    const preset = data['presetValue'];
    if (
      result === null &&
      (preset === 'page-width' || preset === 'page-fit' || preset === 'page-height')
    ) {
      result = preset;
    }
    const scale = data['scale'];
    if (result === null && typeof scale === 'number' && Number.isFinite(scale)) result = scale;
    return result;
  }

  private releasePaint(event: unknown, pageNumber: number): void {
    const data = record(event);
    if (
      data?.['isDetailView'] !== true &&
      data?.['cssTransform'] !== true &&
      this.annotationLayerEventIsCurrent(event, pageNumber - 1)
    )
      this.annotationPaint.rendered(pageNumber);
  }

  private onPageRendered(event: unknown): void {
    const data = record(event);
    const pageNumber = positiveInteger(data?.['pageNumber']);
    if (pageNumber === null) return;
    this.refreshArrival(pageNumber);
    this.releasePaint(event, pageNumber);
    const error = data?.['error'];
    if (error !== undefined && error !== null) {
      this.handleRenderError(pageNumber, error);
      return;
    }
    this.failedPages.delete(pageNumber);
    const page = this.pageElement(pageNumber);
    page?.querySelector('[data-render-error]')?.remove();
    this.setRenderedCanvas(page, true);

    incrementReaderCounter('firstUsablePages');
    markReaderPerformanceOnce('first-usable-page');
    markReaderPerformance('usable-page');
    maximizeReaderCounter(
      'maxRenderedPagesDuringLongNavigation',
      this.viewerElement?.querySelectorAll('canvas').length ?? 0,
    );
  }

  private handleRenderError(pageNumber: number, cause: unknown): void {
    const pageIndex = pageNumber - 1;
    this.events.emit({ type: 'render-error', pageIndex, cause });
    if (!this.failedPages.has(pageNumber)) {
      this.failedPages.add(pageNumber);
      console.error('[abyss-documents] Failed to render PDF page', { pageIndex, cause });
    }

    const page = this.pageElement(pageNumber);
    if (page === null) return;
    this.setRenderedCanvas(page, false);
    if (page.querySelector('[data-render-error]') !== null) return;
    const surface = page.createDiv();
    surface.dataset['renderError'] = '';
    surface.setAttribute('role', 'alert');
    surface.createSpan({ text: 'Could not render this page.' });
    surface.append(createTextButton(surface, 'retry-page', 'Retry page'));
  }

  private setRenderedCanvas(page: HTMLElement | null, rendered: boolean): void {
    const canvas =
      page?.querySelector<HTMLCanvasElement>('canvas:not(.detailView)') ??
      page?.querySelector<HTMLCanvasElement>('canvas') ??
      null;
    if (canvas === null) return;
    if (rendered) canvas.dataset['abyssPageRendered'] = 'true';
    else delete canvas.dataset['abyssPageRendered'];
  }

  private applyPageColors(viewer: PdfViewer): void {
    const next = this.requestedPageColors;
    if (this.hasPageColors(next)) return;
    this.flushAnnotationModeExitBarrier();
    this.selectionObserverInstance?.invalidate();
    // setDocument would reset PDF.js editor IDs while retaining annotationStorage.
    // PDFPageView reads its own colors on redraw. Keep its manager and layers alive.
    const element = this.requireMounted(this.viewerElement);
    if (next === null) element.style.removeProperty('--page-bg-color');
    else element.style.setProperty('--page-bg-color', next.background);
    viewer.pageColors = next;
    try {
      const invert = this.imagesInverted !== this.themeInvertsImages();
      this.updatePageViewColors(viewer, invert ? { ...next, invertImages: true } : next);
      viewer.refresh();
      this.appliedPageColors = next;
    } catch (cause) {
      this.appliedPageColors = undefined;
      this.handleRenderError(viewer.currentPageNumber, cause);
    }
  }

  private hasPageColors(next: ResolvedReadingProfile['pageColors']): boolean {
    const previous = this.appliedPageColors;
    return (
      previous !== undefined &&
      next?.background === previous?.background &&
      next?.foreground === previous?.foreground
    );
  }

  private updatePageViewColors(viewer: PdfViewer, next: ColorablePageView['pageColors']): void {
    for (let index = 0; index < this.pageCount; index += 1) {
      const page = viewer.getPageView(index) as ColorablePageView | undefined;
      if (page !== undefined) page.pageColors = next;
    }
  }

  private applyScale(viewer: PdfViewer, scale: ScaleRequest, revision: number): void {
    this.lastFitWidth = scale === 'page-width' ? (this.root?.clientWidth ?? 0) : 0;
    if (scale === 'page-height') {
      this.applyPageHeight(viewer, revision).catch((cause: unknown) => {
        this.handlePageHeightFailure(viewer, revision, cause);
      });
      return;
    }
    this.applyingScale = scale;
    try {
      if (typeof scale === 'number') viewer.currentScale = scale;
      else viewer.currentScaleValue = scale;
    } finally {
      this.applyingScale = null;
      this.resetScrollBaseline();
    }
  }

  private async applyPageHeight(viewer: PdfViewer, revision: number): Promise<void> {
    const pageNumber =
      this.pendingLocation?.location.pageIndex ??
      this.openingAnchor?.location.pageIndex ??
      viewer.currentPageNumber - 1;
    const page = await this.pdf.getPage(pageNumber + 1);
    if (!this.isCurrentScaleRequest(viewer, revision)) return;
    const rotation = (page.rotate + viewer.pagesRotation) % 360;
    const viewport = page.getViewport({
      scale: PDF_TO_CSS_UNITS,
      rotation,
    });
    const availableHeight = Math.max(
      1,
      this.requireMounted(this.root).clientHeight - VERTICAL_PADDING,
    );
    this.applyingScale = 'page-height';
    try {
      viewer.currentScale = availableHeight / viewport.height;
    } finally {
      this.applyingScale = null;
      this.resetScrollBaseline();
    }
    this.applyOpeningAnchor();
  }

  private isCurrentScaleRequest(viewer: PdfViewer, revision: number): boolean {
    return (
      revision === this.scaleRequestRevision &&
      this.viewer === viewer &&
      this.pagesInitialized &&
      this.destroyPromise === null
    );
  }

  private handlePageHeightFailure(viewer: PdfViewer, revision: number, cause: unknown): void {
    if (!this.isCurrentScaleRequest(viewer, revision)) return;
    this.handleRenderError(viewer.currentPageNumber, cause);
  }

  private applyLayout(viewer: PdfViewer, layout: ReaderLayout): void {
    const pageNumber = viewer.currentPageNumber;
    this.applyingLayout = true;
    try {
      viewer.spreadMode =
        layout.pages === 'facing'
          ? this.pdfjsViewer.SpreadMode.ODD
          : this.pdfjsViewer.SpreadMode.NONE;
      viewer.scrollMode =
        layout.scrolling === 'page-by-page'
          ? this.pdfjsViewer.ScrollMode.PAGE
          : this.pdfjsViewer.ScrollMode.VERTICAL;
      viewer.currentPageNumber = pageNumber;
    } finally {
      this.applyingLayout = false;
      this.resetScrollBaseline();
    }
    this.events.emit({ type: 'geometry-change', reason: 'layout' });
  }

  restoreReadingAnchor(location: DocumentLocation): void {
    if (this.destroyPromise !== null) return;
    this.beginNavigation();
    this.openingAnchor = { location, loading: false, settled: null };
    this.applyOpeningAnchor();
  }

  private applyOpeningAnchor(): void {
    const target = this.openingAnchor;
    if (target === null || target.loading || this.visibleRoot() === null) return;
    const { location } = target;
    const view = this.viewer?.getPageView(location.pageIndex) as ReadingPage | undefined;
    if (view === undefined) return;
    if (view.pdfPage !== null) {
      this.scrollToAnchor(view, target);
      return;
    }
    // At pagesinit the target can still have the first page's crop and rotation.
    target.loading = true;
    const pageNumber = location.pageIndex + 1;
    void this.pdf
      .getPage(pageNumber)
      .then((page) => {
        if (target !== this.openingAnchor || this.captureMotion() !== null) return;
        target.loading = false;
        if (view.pdfPage === null) view.setPdfPage(page);
        if (this.visibleRoot() !== null) this.scrollToAnchor(view, target);
      })
      .catch((cause: unknown) => {
        if (target !== this.openingAnchor) return;
        this.openingAnchor = null;
        this.handleRenderError(pageNumber, cause);
      });
  }

  private scrollToAnchor({ viewport }: ReadingPage, target: OpeningAnchor): void {
    const { location } = target;
    const offset = Math.min(viewport.height, Math.max(0, location.y ?? 0) * viewport.scale);
    const [x, y] = viewport.convertToPdfPoint(0, offset);
    this.withNavigation(true, () => {
      this.requireMounted(this.linkService).goToXY(location.pageIndex + 1, x, y);
    });
    const root = this.visibleRoot();
    if (root !== null && this.viewer !== null) {
      target.settled = this.visiblePosition(root, this.viewer)?.location ?? null;
    }
  }

  private withNavigation(passive: boolean, navigate: () => void): void {
    this.passiveNavigation = passive;
    try {
      navigate();
      // Opening the sidebar can refit the page before PDF.js processes the
      // scroll event. Refresh its location now so it refits at the destination.
      if (!passive) this.viewer?.update();
    } finally {
      this.passiveNavigation = false;
      if (passive) this.resetScrollBaseline();
      else this.onRootScroll();
    }
  }

  private async navigateTo(
    { location, passive }: NavigationRequest,
    revision: number,
    lifecycleRevision: number,
  ): Promise<void> {
    const linkService = this.requireMounted(this.linkService);
    const pageNumber = location.pageIndex + 1;
    if (location.coordinateSpace === undefined) {
      if (!this.isCurrentNavigationRequest(revision, lifecycleRevision)) return;
      this.withNavigation(passive, () => {
        linkService.goToPage(pageNumber);
      });
      return;
    }
    const view = this.requireMounted(this.viewer).getPageView(location.pageIndex) as
      (ReadingPage & PdfPageViewGeometry) | undefined;
    const topLeft = location.coordinateSpace === 'page-points-top-left';
    const current = (): boolean => this.isCurrentNavigationRequest(revision, lifecycleRevision);
    const page =
      topLeft || view?.pdfPage === null
        ? await this.loadNavigationPage(location.pageIndex, current)
        : null;
    if (!current()) return;
    const y = this.navigationY(location, page, view);
    this.withNavigation(passive, () => {
      linkService.goToXY(pageNumber, location.x ?? 0, y);
    });
  }

  private navigationY(
    location: DocumentLocation,
    page: PDFPageProxy | null,
    view: PdfPageViewGeometry | undefined,
  ): number {
    const y = location.y ?? 0;
    const margin = this.navigationMargin();
    if (location.coordinateSpace === 'page-points-top-left') {
      const pageTop = page?.view[3];
      if (pageTop === undefined)
        throw new TypeError('The PDF page crop box is missing its top coordinate.');
      return pageTop - Math.max(0, y - margin);
    }
    const dims = view?.viewport.rawDims;
    const top = dims === undefined ? Number.POSITIVE_INFINITY : dims.pageY + dims.pageHeight;
    return Math.min(top, y + margin);
  }

  private followLink(pageNumber: number, scroll: () => void): void {
    const revision = this.beginNavigation();
    const lifecycle = this.navigationLifecycleRevision;
    const current = (): boolean => this.isCurrentNavigationRequest(revision, lifecycle);
    const view = this.viewer?.getPageView(pageNumber - 1) as ReadingPage | undefined;
    if (view?.pdfPage !== null) {
      scroll();
      return;
    }
    void this.loadNavigationPage(pageNumber - 1, current)
      .then(() => {
        if (current()) scroll();
      })
      .catch((cause: unknown) => {
        if (current()) this.handleRenderError(pageNumber, cause);
      });
  }

  private isCurrentNavigationRequest(revision: number, lifecycleRevision: number): boolean {
    return (
      revision === this.navigationRequestRevision &&
      lifecycleRevision === this.navigationLifecycleRevision &&
      this.destroyPromise === null
    );
  }

  // Unrendered page views initially use page one's dimensions. PDF.js uses
  // those views for goToXY, even when the real crop or rotation is different.
  private async loadNavigationPage(
    index: number,
    current: () => boolean,
  ): Promise<PDFPageProxy | null> {
    let page: PDFPageProxy;
    try {
      page = await this.pdf.getPage(index + 1);
    } catch (cause) {
      if (!current()) return null;
      throw cause;
    }
    if (!current()) return null;
    const view = this.viewer?.getPageView(index) as ReadingPage | undefined;
    if (view?.pdfPage === null) view.setPdfPage(page);
    return page;
  }

  private flushPendingLocation(): void {
    if (this.pendingLocation === null || !this.pagesInitialized) return;
    const request = this.pendingLocation;
    this.pendingLocation = null;
    const revision = ++this.navigationRequestRevision;
    const lifecycleRevision = this.navigationLifecycleRevision;
    void this.navigateTo(request, revision, lifecycleRevision).catch((cause: unknown) => {
      this.handleRenderError(request.location.pageIndex + 1, cause);
    });
  }

  private clearPendingInteractions(): void {
    this.navigationRequestRevision += 1;
    this.navigationLifecycleRevision += 1;
    this.pendingLocation = null;
    this.openingAnchor = null;
  }

  private readonly onResize: ResizeObserverCallback = (entries): void => {
    const root = this.root;
    if (root === null) return;
    const showing = !this.resizeTargetHasArea;
    const rootEntry = entries.find((entry) => entry.target === root);
    if (rootEntry !== undefined) {
      this.resizeTargetHasArea =
        rootEntry.contentRect.width > 0 && rootEntry.contentRect.height > 0;
    }
    if (!this.resizeTargetHasArea) {
      if (this.resizeFrame !== null) root.win.cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = null;
      return;
    }
    if (this.resizeFrame !== null || this.destroyPromise !== null) return;
    this.resizeFrame = root.win.requestAnimationFrame(() => {
      this.resizeFrame = null;
      const currentRoot = this.root;
      if (
        !this.resizeTargetHasArea ||
        currentRoot === null ||
        currentRoot.clientWidth <= 0 ||
        currentRoot.clientHeight <= 0 ||
        this.destroyPromise !== null
      )
        return;
      if (this.initialLayoutPending) this.initializePageLayout();
      else if (this.pagesInitialized) this.refitAfterResize(showing);
    });
  };

  private refitAfterResize(showing: boolean): void {
    const viewer = this.requireMounted(this.viewer);
    this.onRootScroll();
    const fitScale = this.fitScaleForResize(viewer);
    // Opening the keyboard or hiding the toolbar does not change a width fit.
    // Reapplying it can invalidate the selected annotation while the IME animates.
    const width = fitScale === 'page-width' ? (this.root?.clientWidth ?? 0) : 0;
    const sameWidth = width > 0 && width === this.lastFitWidth;
    if (fitScale !== null && (!sameWidth || showing)) {
      this.requestedScale = fitScale;
      this.scaleRequestRevision += 1;
      this.applyScale(viewer, fitScale, this.scaleRequestRevision);
      this.events.emit({ type: 'geometry-change', reason: 'refit' });
    }
    this.applyOpeningAnchor();
    // PDF.js can miss the last scroll frame when the tab is hidden.
    if (showing || sameWidth) viewer.update();
  }

  private fitScaleForResize(viewer: PdfViewer): ScaleRequest | null {
    let result: ScaleRequest | null = null;
    if (this.requestedScale === 'page-height') result = 'page-height';
    const scale = viewer.currentScaleValue;
    if (result === null && (scale === 'page-width' || scale === 'page-fit')) result = scale;
    return result;
  }

  private refitPageHeight(viewer: PdfViewer): void {
    if (
      this.requestedScale !== 'page-height' ||
      !this.pagesInitialized ||
      this.destroyPromise !== null
    )
      return;
    this.scaleRequestRevision += 1;
    this.applyScale(viewer, 'page-height', this.scaleRequestRevision);
  }

  private disconnectResizeObserver(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.resizeFrame === null) return;
    this.root?.win.cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = null;
  }

  private get drawingInk(): boolean {
    return (
      this.root?.hasAttribute('data-inking') === true ||
      this.annotationEditorInstance?.erasingInk === true
    );
  }

  private readonly onRootClick = (event: MouseEvent): void => {
    if (this.drawingInk) {
      this.annotationEditorInstance?.handleInkTap(event);
      event.stopPropagation();
      return;
    }
    const target = event.target;
    if (!isElementTarget(target)) return;
    if (isNativeFreeTextEditingTarget(target)) return;
    if (this.hasRootTextSelection(target)) return;
    if (this.requestNativeTextEditFromPointer(event, target)) return;
    const annotation = this.annotationActivationTarget(target, event.clientX, event.clientY);
    if (annotation !== null) {
      if (!nativeAnnotationClickShouldPropagate(event, target)) event.stopPropagation();
      this.handleRootAnnotationClick(event, annotation.node, annotation.id);
      return;
    }
    const retry = target.closest<HTMLButtonElement>('[data-action="retry-page"]');
    if (retry === null) {
      this.clearRootAnnotationSelection();
      return;
    }
    this.retryRootPage(target, retry);
  };

  private retryRootPage(target: Element, retry: HTMLButtonElement): void {
    const page = target.closest<HTMLElement>('[data-page-number]');
    const pageNumber = positiveInteger(Number(page?.dataset['pageNumber']));
    if (page === null || pageNumber === null || this.viewer === null) return;
    this.retryPage(this.viewer, page, pageNumber, retry);
  }

  private requestNativeTextEditFromPointer(event: MouseEvent, target: Element): boolean {
    const pressedPage = this.nativeTextPressPage;
    this.nativeTextPressPage = null;
    const page = this.nativeTextEntryPage(event, target);
    if (page === null) return false;
    const pageNumber = positiveInteger(Number(page.dataset['pageNumber']));
    const editor = this.annotationEditorInstance;
    if (pageNumber === null || editor === null) return false;
    // Chromium retargets the click to the page if PDF.js replaces the pressed
    // annotation before mouseup. Keep the edit already accepted on mousedown.
    if (event.type === 'click' && target === page && pressedPage === pageNumber) {
      event.stopPropagation();
      return true;
    }
    const accepted = this.requestNativeTextEditAt(event, target, editor, pageNumber);
    if (accepted && event.type === 'mousedown') this.nativeTextPressPage = pageNumber;
    return accepted;
  }

  private requestNativeTextEditAt(
    event: MouseEvent,
    target: Element,
    editor: PdfAnnotationEditor,
    pageNumber: number,
  ): boolean {
    const staticId = target.closest<HTMLElement>('.annotationLayer .freeTextAnnotation')?.dataset[
      'annotationId'
    ];
    if (staticId !== undefined) return this.requestNativeTextEditForId(event, editor, staticId);
    const nativeNode = target.closest<HTMLElement>('.annotationEditorLayer .freeTextEditor');
    if (nativeNode !== null) {
      const native = editor.resolveNativeEditor(nativeNode.id);
      if (native !== null)
        return (
          native.kind === 'freetext' && this.requestNativeTextEditForId(event, editor, native.id)
        );
    }
    for (const hit of this.projectedAnnotationHits(pageNumber, event.clientX, event.clientY)) {
      if (this.requestNativeTextEditForId(event, editor, hit.stableId)) return true;
    }
    return false;
  }

  private requestNativeTextEditForId(
    event: MouseEvent,
    editor: PdfAnnotationEditor,
    id: string,
  ): boolean {
    const pending = editor.requestNativeTextEdit(id);
    if (pending === null) return false;
    event.stopPropagation();
    void pending.catch((cause: unknown) => {
      this.events.emit({ type: 'annotation-mutation-error', action: 'open-annotation', cause });
    });
    return true;
  }

  private nativeTextEntryPage(event: MouseEvent, target: Element): HTMLElement | null {
    if (event.detail !== 2 || event.button !== 0 || hasNativeSelectionModifier(event)) return null;
    const page = target.closest<HTMLElement>('.page[data-page-number]');
    return page !== null && this.isNativeTextEntrySurface(target, page) ? page : null;
  }

  private isNativeTextEntrySurface(target: Element, page: HTMLElement): boolean {
    if (target.closest('a, button, input, select, textarea') !== null) return false;
    const nativeText = target.closest('.annotationEditorLayer .freeTextEditor');
    return (
      target === page ||
      target.closest('.canvasWrapper, .annotationLayer .freeTextAnnotation') !== null ||
      nativeText !== null
    );
  }

  private hasRootTextSelection(target: Element): boolean {
    const root = this.root;
    if (
      root === null ||
      (target.closest('.textLayer') === null &&
        this.selectionObserverInstance?.completedTextDrag !== true)
    )
      return false;
    const selection = root.doc.getSelection();
    if (selection === null || selection.isCollapsed) return false;
    return (
      nodeIsInTextLayer(root, selection.anchorNode) && nodeIsInTextLayer(root, selection.focusNode)
    );
  }

  private handleRootAnnotationClick(
    event: MouseEvent,
    target: Element,
    annotationId: string,
  ): void {
    if (hasNativeSelectionModifier(event)) {
      this.activateRootAnnotation(
        annotationId,
        'root-click',
        {
          x: event.clientX,
          y: event.clientY,
        },
        true,
      );
      return;
    }
    if (event.detail >= 2) return;
    if (!this.rootAnnotationIsSelected(target)) this.selectRootAnnotation(annotationId, target);
    this.activateRootAnnotation(annotationId, 'root-click', {
      x: event.clientX,
      y: event.clientY,
    });
  }

  private handleEraserPress(event: PointerEvent): void {
    if (this.annotationEditorInstance?.erasingInk === true && event.button === 0) {
      event.preventDefault();
      event.stopPropagation();
      this.annotationEditorInstance.eraseInk(event, (cause) => {
        this.events.emit({ type: 'annotation-mutation-error', action: 'delete-annotation', cause });
      });
    }
  }

  private readonly onRootPointerDown = (event: PointerEvent): void => {
    if (this.drawingInk) {
      this.handleEraserPress(event);
      return;
    }
    if ((event.button !== 0 && event.button !== 2) || hasNativeSelectionModifier(event)) return;
    const target = event.target;
    if (!isElementTarget(target)) return;
    if (event.button === 0) {
      const annotation = this.directAnnotationActivationTarget(target);
      if (annotation !== null) this.selectRootAnnotation(annotation.id, annotation.node);
      else if (this.isBlankAnnotationPress(event, target)) this.clearRootAnnotationSelection();
      return;
    }
    const annotation = this.annotationActivationTarget(target, event.clientX, event.clientY);
    if (annotation !== null) event.stopPropagation();
  };

  private isBlankAnnotationPress(event: PointerEvent, target: Element): boolean {
    if (
      target.closest('a,button,input,textarea,select,[contenteditable=true],.freeTextEditor') !==
      null
    )
      return false;
    const selected =
      this.root?.querySelector<HTMLElement>(
        '[data-abyss-annotation-selected],.annotationEditorLayer .selectedEditor',
      ) ?? this.root?.querySelector<HTMLElement>('[data-framed]');
    if (selected === null || selected === undefined) return false;
    if (this.hitsRebuildingFreeText(selected, target, event)) return false;
    return this.annotationActivationTarget(target, event.clientX, event.clientY) === null;
  }

  private hitsRebuildingFreeText(
    selected: HTMLElement,
    target: Element,
    event: PointerEvent,
  ): boolean {
    // PDF.js hides the static layer during a mode switch. Preserve the first click's
    // activation until mousedown can identify a double-click on the same FreeText.
    if (
      !selected.matches('.freeTextAnnotation') ||
      this.annotationActivationNodeIsVisible(selected)
    )
      return false;
    const page = selected.closest<HTMLElement>('.page[data-page-number]');
    if (page === null || !page.contains(target) || !this.isNativeTextEntrySurface(target, page))
      return false;
    const pageNumber = positiveInteger(Number(page.dataset['pageNumber']));
    return (
      pageNumber !== null &&
      this.projectedAnnotationHits(pageNumber, event.clientX, event.clientY).some(
        (hit) => hit.stableId === selected.dataset['annotationId'],
      )
    );
  }

  private readonly onRootMouseDown = (event: MouseEvent): void => {
    const target = event.target;
    if (!isElementTarget(target)) return;
    // Chromium can suppress click when PDF.js replaces this press target before mouseup.
    if (this.requestNativeTextEditFromPointer(event, target)) return;
    if (event.button !== 2 || hasNativeSelectionModifier(event)) return;
    if (this.annotationActivationTarget(target, event.clientX, event.clientY) === null) return;
    event.stopPropagation();
  };

  private selectRootAnnotation(id: string, target: Element): void {
    this.annotationInteraction?.selectAnnotation?.(id);
    if (!this.rootAnnotationIsSelected(target)) this.markRootAnnotationSelected(target);
    this.events.emit({ type: 'annotation-select', nativeId: id });
  }

  private markRootAnnotationSelected(target: Element): void {
    const node = target.closest<HTMLElement>(
      '[data-abyss-markup], .annotationLayer [data-annotation-id], .annotationEditorLayer [id]',
    );
    if (node === null) return;
    if (node.hasAttribute('data-abyss-markup'))
      this.markup?.select(node.dataset['annotationId'] ?? null);
    else frameAnnotation(this.requireMounted(this.root), node);
  }

  private rootAnnotationIsSelected(target: Element): boolean {
    return (
      target.closest<HTMLElement>(ANNOTATION_ACTIVATION_SELECTOR)?.dataset[
        'abyssAnnotationSelected'
      ] === 'true'
    );
  }

  private clearRootAnnotationSelection(): void {
    if (this.annotationInteraction?.clearAnnotationSelection !== undefined) {
      this.annotationInteraction.clearAnnotationSelection();
      return;
    }
    this.publishRootAnnotationSelectionCleared();
  }

  private publishRootAnnotationSelectionCleared(): void {
    if (this.markup !== undefined) this.markup.select(null);
    else if (this.root !== null) clearFrame(this.root);
    this.events.emit({ type: 'annotation-select', nativeId: null });
  }

  private activateRootAnnotation(
    id: string,
    kind: 'root-click' | 'root-context',
    clientPosition?: { readonly x: number; readonly y: number },
    preserveNativeSelection = false,
  ): void {
    this.annotationInteraction
      ?.focusAnnotation(id, {
        ...(clientPosition === undefined ? {} : { clientPosition }),
        kind,
        ...(preserveNativeSelection ? { preserveNativeSelection: true } : {}),
      })
      .catch((cause: unknown) => {
        if (!isAbortFailure(cause))
          this.events.emit({ type: 'annotation-mutation-error', action: 'open-annotation', cause });
      });
  }

  private readonly onRootContextMenu = (event: MouseEvent): void => {
    const target = event.target;
    if (!isElementTarget(target)) return;
    const annotation = this.annotationActivationTarget(target, event.clientX, event.clientY);
    if (annotation === null) return;
    event.preventDefault();
    event.stopPropagation();
    this.activateRootAnnotation(annotation.id, 'root-context');
  };

  private annotationActivationTarget(
    target: Element,
    clientX: number,
    clientY: number,
  ): AnnotationActivationTarget | null {
    const direct = this.directAnnotationActivationTarget(target);
    if (direct !== null) return direct;
    if (!this.canHitTestAnnotation(target, clientX, clientY)) return null;
    const page = target.closest<HTMLElement>('[data-page-number]');
    return page === null ? null : this.hitTestAnnotation(page, clientX, clientY);
  }

  private directAnnotationActivationTarget(target: Element): AnnotationActivationTarget | null {
    const id = this.annotationActivationId(target);
    if (id === null) return null;
    const node = this.annotationActivationNode(target);
    return node === null ? null : { id, node };
  }

  private canHitTestAnnotation(target: Element, clientX: number, clientY: number): boolean {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
    if (target.closest('a, button, input, select, textarea') !== null) return false;
    if (isNativeFreeTextEditingTarget(target)) return false;
    return (
      target.closest('.textLayer, .canvasWrapper, .annotationLayer, .annotationEditorLayer') !==
      null
    );
  }

  private hitTestAnnotation(
    page: HTMLElement,
    clientX: number,
    clientY: number,
  ): AnnotationActivationTarget | null {
    const hitTestingDocument = page.ownerDocument as unknown as {
      readonly elementsFromPoint?: (x: number, y: number) => Element[];
    };
    const elementsFromPoint = hitTestingDocument.elementsFromPoint;
    if (elementsFromPoint === undefined)
      return this.projectedAnnotationActivationTarget(page, clientX, clientY);
    for (const element of elementsFromPoint.call(page.ownerDocument, clientX, clientY)) {
      if (!page.contains(element)) continue;
      const annotation = this.directAnnotationActivationTarget(element);
      if (annotation !== null && this.annotationActivationNodeIsVisible(annotation.node))
        return annotation;
    }
    return this.projectedAnnotationActivationTarget(page, clientX, clientY);
  }

  private projectedAnnotationHits(
    pageNumber: number,
    clientX: number,
    clientY: number,
  ): readonly PdfProjectedHitTarget[] {
    const point = this.projectClientRects(pageNumber - 1, [
      { bottom: clientY, left: clientX, right: clientX, top: clientY },
    ])[0];
    if (point === undefined) return [];
    return this.annotationEditorInstance?.hitTestProjectedAnnotations(pageNumber - 1, point) ?? [];
  }

  private projectedAnnotationActivationTarget(
    page: HTMLElement,
    clientX: number,
    clientY: number,
  ): AnnotationActivationTarget | null {
    const pageNumber = positiveInteger(Number(page.dataset['pageNumber']));
    if (pageNumber === null) return null;
    for (const hit of this.projectedAnnotationHits(pageNumber, clientX, clientY)) {
      const node = this.projectedAnnotationNode(page, hit.stableId, hit.editorUid);
      if (node !== null && this.annotationActivationNodeIsVisible(node))
        return { id: hit.stableId, node };
    }
    return null;
  }

  private projectedAnnotationNode(
    page: HTMLElement,
    stableId: string,
    editorUid: string | undefined,
  ): HTMLElement | null {
    if (editorUid !== undefined) {
      const editor = page.ownerDocument.getElementById(editorUid);
      if (editor !== null && page.contains(editor)) return editor;
    }
    return page.querySelector<HTMLElement>(
      `.annotationLayer [data-annotation-id="${CSS.escape(stableId)}"]`,
    );
  }

  private annotationActivationNode(target: Element): HTMLElement | null {
    return target.closest<HTMLElement>(ANNOTATION_ACTIVATION_SELECTOR);
  }

  private annotationActivationNodeIsVisible(node: HTMLElement): boolean {
    return node.closest('.hidden, [hidden]') === null;
  }

  private annotationActivationId(target: Element): string | null {
    if (target.closest('a, button, input, select, textarea') !== null) return null;
    if (isNativeFreeTextEditingTarget(target)) return null;
    const node = this.annotationActivationNode(target);
    if (node === null) return null;
    const internalId = annotationNodeInternalId(node);
    if (internalId.length === 0) return null;
    const binding = this.annotationEditorInstance?.resolveNativeEditor(internalId) ?? null;
    const id = annotationNodeNativeId(node, binding?.id, internalId).trim();
    return id.length === 0 ? null : id;
  }

  private retryPage(
    viewer: PdfViewer,
    page: HTMLElement,
    pageNumber: number,
    retry: HTMLButtonElement,
  ): void {
    const surface = page.querySelector<HTMLElement>('[data-render-error]');
    const pageView = viewer.getPageView(pageNumber - 1) as RetryablePdfPageView | undefined;
    if (pageView === undefined) return;
    try {
      pageView.reset();
      if (surface !== null && !page.contains(surface)) page.append(surface);
      retry.disabled = true;
      const redraw = pageView.draw();
      void redraw
        .then(() => {
          if (this.destroyPromise !== null) return;
          this.failedPages.delete(pageNumber);
          page.querySelector('[data-render-error]')?.remove();
        })
        .catch((cause: unknown) => {
          if (this.destroyPromise !== null) return;
          retry.disabled = false;
          this.handleRenderError(pageNumber, cause);
        });
    } catch (cause) {
      retry.disabled = false;
      this.handleRenderError(pageNumber, cause);
    }
  }

  private pageElement(pageNumber: number): HTMLElement | null {
    return (
      this.viewerElement?.querySelector<HTMLElement>(`[data-page-number="${pageNumber}"]`) ?? null
    );
  }

  private dispatchFind(query: string, findPrevious: boolean, type: '' | 'again' | SearchHit): void {
    this.eventBus?.dispatch('find', {
      source: this,
      ...(typeof type === 'string'
        ? { type }
        : { type: 'abyss-hit', pageIndex: type.pageIndex, matchIndex: type.matchIndex }),
      query,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious,
      matchDiacritics: true,
    });
  }

  private dispatchFindAndWait(
    eventBus: PdfEventBus,
    findController: PdfFindController,
    request: FindRequest,
  ): Promise<void> {
    const owner = this.requireMounted(this.root).win;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (failure?: Error): void => {
        if (settled) return;
        settled = true;
        eventBus.off('updatefindcontrolstate', onState);
        request.signal.removeEventListener('abort', onAbort);
        owner.clearTimeout(timeout);
        if (failure === undefined) resolve();
        else reject(failure);
      };
      const onAbort = (): void => {
        finish(this.selectionError('PDF search selection cancelled.', 'AbortError'));
      };
      const onState: PdfEventListener = (event) => {
        const data = record(event);
        if (data?.['source'] !== findController || data['rawQuery'] !== request.query) return;
        const state = data['state'];
        if (
          state === this.pdfjsViewer.FindState.FOUND ||
          state === this.pdfjsViewer.FindState.WRAPPED
        ) {
          const current = findController.selected;
          if (
            current !== undefined &&
            current.pageIdx === request.hit.pageIndex &&
            current.matchIdx === request.hit.matchIndex
          )
            finish();
        } else if (state === this.pdfjsViewer.FindState.NOT_FOUND)
          finish(new Error(`PDF search could not find “${request.query}”.`));
      };
      const timeout = owner.setTimeout(() => {
        finish(this.selectionError('PDF search selection timed out.', 'TimeoutError'));
      }, FIND_SELECTION_TIMEOUT_MS);
      eventBus.on('updatefindcontrolstate', onState);
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) onAbort();
      else this.dispatchFind(request.query, false, request.hit);
    });
  }

  private abortSearches(): void {
    this.searchAbort?.abort();
    this.searchAbort = null;
    this.selectionAbort?.abort();
    this.selectionAbort = null;
  }

  private selectionError(message: string, name: 'AbortError' | 'TimeoutError'): Error {
    const error = new Error(message);
    error.name = name;
    return error;
  }

  private requireMounted<T>(value: T | null): T {
    if (value === null) throw new DOMException('PDF viewport is not mounted.', 'InvalidStateError');
    return value;
  }
}

function isAbortFailure(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError';
}

function paperLuma(hex: string): number {
  const channel = (start: number): number => Number.parseInt(hex.slice(start, start + 2), 16);
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function readingProfile(appearance: ReadingAppearance): ResolvedReadingProfile {
  if ('pageColors' in appearance) return appearance;
  return {
    pageColors: { background: appearance.background, foreground: appearance.foreground },
    brightness: appearance.brightness,
    contrast: appearance.contrast,
    imageDim: appearance.imageDim,
  };
}

export const createPdfDocumentViewport: PdfViewportFactory = (
  pdf,
  pdfjsViewer,
  textSearch,
  context,
) => new PdfDocumentViewport(pdf, pdfjsViewer, textSearch, context);

function headingBounds(page: HTMLElement, label: string, y?: number): DOMRect | null {
  const normalize = (text: string): string =>
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');
  const heading = normalize(label);
  if (heading.length === 0) return null;
  const nodes = Array.from(
    page.querySelectorAll<HTMLElement>('.textLayer span:not(.markedContent, .highlight)'),
  );
  const words = nodes.map((node) => normalize(node.textContent));
  const top = page.getBoundingClientRect().top + page.clientTop + (y ?? 0);
  for (const name of new Set([heading, heading.replace(/^\d+/u, '')])) {
    if (name.length === 0) continue;
    const matches = words.flatMap((word, start) => {
      if (word.length === 0 || !name.startsWith(word)) return [];
      let match = word,
        end = start;
      while (match !== name && name.startsWith(match) && end + 1 < words.length)
        match += words[++end] ?? '';
      if (match !== name) return [];
      const line = lastHeadingLine(nodes.slice(start, end + 1));
      return line === null ? [] : [line];
    });
    if (matches.length > 0) {
      matches.sort((a, b) => Math.abs(a.top - top) - Math.abs(b.top - top));
      return matches[0] ?? null;
    }
  }
  return null;
}

function lastHeadingLine(nodes: HTMLElement[]): DOMRect | null {
  let line: DOMRect | null = null;
  for (const node of nodes.reverse()) {
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (line === null) {
      line = rect;
      continue;
    }
    if (rect.bottom <= line.top || rect.top >= line.bottom) break;
    const left = Math.min(line.left, rect.left),
      top = Math.min(line.top, rect.top);
    line = new DOMRect(
      left,
      top,
      Math.max(line.right, rect.right) - left,
      Math.max(line.bottom, rect.bottom) - top,
    );
  }
  return line;
}
