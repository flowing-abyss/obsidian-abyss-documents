import { setIcon, type Menu } from 'obsidian';
import type {
  AnnotationGeometry,
  AnnotationPoint,
  DocumentAnnotation,
} from '../document-core/annotations.js';
import { isMarkupTool } from '../document-core/annotations.js';
import type { DocumentLocation } from '../document-core/document.js';
import { maximizeReaderCounter, recordReaderPerformanceSample } from '../reader-performance.js';
import { ANNOTATION_TOOLS } from '../settings.js';
import { annotationTypeLabel } from './annotation-label.js';
import { AnnotationMotion } from './annotation-motion.js';
import { isProvisionalRow, type AnnotationProjectionRow } from './annotation-projection.js';
import { isTransferableAnnotation } from './annotation-transfer.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { ownerWindow, type ReaderOwnerWindow } from './owner-dom.js';
import { LongPressMenuGesture, ReaderMenus } from './reader-menus.js';
import { RovingButtons } from './roving-buttons.js';
import {
  bindPanelFilter,
  configureTextSearchInput,
  createPanelSearch,
} from './text-editing-guard.js';

import { VirtualList, virtualRow } from './virtual-list.js';

const MAX_COLOR_FACETS = 16;
const ESTIMATED_CARD_HEIGHT = 112;
const LOADING_SPINNER_DELAY_MS = 250;

type AnnotationPanelState = 'loading' | 'empty' | 'content' | 'filtered-empty' | 'unavailable';

interface AnnotationColorFacetPresentation extends AnnotationColorFacet {
  readonly accessibleLabel: string;
  readonly pressed: boolean;
}

interface AnnotationFocusTarget {
  readonly rowId: string;
}

interface ProjectionRovingSnapshot {
  readonly index: number;
  readonly restoreFocus: boolean;
  readonly rowId: string | null;
}

export interface AnnotationPanelFilter {
  readonly query: string;
  readonly colors: ReadonlySet<string>;
}

export interface AnnotationColorFacet {
  readonly color: string;
  readonly meaning: string;
  readonly count: number;
}

export type AnnotationCardAction = 'comment' | 'color' | 'delete';
export interface AnnotationPanelActivation {
  readonly action?: AnnotationCardAction;
  readonly annotation: DocumentAnnotation;
  readonly clientPosition?: { readonly x: number; readonly y: number };
  readonly location: DocumentLocation;
  readonly nativeId: string;
  readonly rowId: string;
}

export interface ResolvedAnnotationPanelActivation extends AnnotationPanelActivation {
  readonly clientPosition: { readonly x: number; readonly y: number };
}

type AreaImageAction = 'copy' | 'save' | 'insert';
const MAX_ACTIVE_THUMBNAILS = 2;

interface AreaThumbnail {
  readonly anchor: DocumentAnnotation['anchor'];
  image: HTMLImageElement | null;
  destroy(): void;
}

export interface AnnotationsPanelOptions {
  readonly pages?: boolean;
  readonly canCopyText?: boolean;
  readonly readOnly?: boolean;
  readonly colorMeanings?: Readonly<Record<string, string>>;
  readonly colorNames?: Readonly<Record<string, string>>;
  readonly renderAreaThumbnail?: (annotation: DocumentAnnotation) => Promise<Blob>;
  readonly onAreaImage?: (annotation: DocumentAnnotation, action: AreaImageAction) => void;
  readonly onCopy?: (
    annotation: DocumentAnnotation,
    kind: 'quote' | 'link' | 'annotation' | 'insert',
  ) => void;
  readonly onActivate?: (activation: AnnotationPanelActivation) => void;
  readonly onNavigate: (location: DocumentLocation) => void;
  readonly beforeSelect?: () => boolean;
  readonly afterNavigate?: () => void;
  readonly onSelect?: (activation: AnnotationPanelActivation) => void;
  readonly onTransfer?: (annotation: DocumentAnnotation, transfer: DataTransfer) => void;
  readonly onTransferFailure?: (annotation: DocumentAnnotation, cause: unknown) => void;
}

export class AnnotationsPanel {
  readonly root: HTMLElement;

  private readonly motion = new AnnotationMotion();
  private readonly controls: HTMLElement;
  private readonly contextStatus: HTMLElement;
  private readonly footer: HTMLElement;
  private readonly menus: ReaderMenus;
  private readonly thumbnails = new Map<string, AreaThumbnail>();
  private readonly pendingThumbnails = new Set<() => void>();
  private activeThumbnails = 0;
  private readonly gestures = new Map<string, LongPressMenuGesture>();
  private readonly clearColors: HTMLButtonElement;
  private readonly list: HTMLElement;
  private readonly scrollHost: HTMLElement;
  private readonly status: HTMLElement;
  private readonly query: HTMLInputElement;
  private readonly colors: HTMLElement;
  private colorFocus: RovingButtons<string> | undefined;
  private readonly colorSearch: HTMLInputElement;
  private readonly colorRows: HTMLElement;
  private displayColors: readonly AnnotationColorFacet[] = [];
  private renderedColors: readonly AnnotationColorFacetPresentation[] = [];
  private annotations: readonly DocumentAnnotation[] = [];
  private incomingRows: readonly AnnotationProjectionRow[] | null = null;
  private projectionRows: readonly AnnotationProjectionRow[] | null = null;
  private readonly provisionalRowIds = new Set<string>();
  private filtered: readonly DocumentAnnotation[] = [];
  private filter: AnnotationPanelFilter = { query: '', colors: new Set() };
  private currentPage = 0;
  private pendingPage: number | null = null;
  private state: AnnotationPanelState = 'loading';
  private loadingVisible = false;
  private loadingTimer: number | null = null;
  private selectedRowId: string | null = null;
  private rovingRowId: string | null = null;
  private readonly virtual: VirtualList;
  private editingIndex = -1;
  private readonly cardButtons = new Map<string, HTMLButtonElement>();
  private readonly cardEditButtons = new Map<string, HTMLButtonElement>();
  private readonly cardRows = new Map<string, HTMLElement>();
  private readonly cardAnnotations = new WeakMap<HTMLButtonElement, DocumentAnnotation>();
  private readonly writableRows = new Map<string, boolean>();
  private editingId: string | null = null;
  private rowIds = new WeakMap<DocumentAnnotation, string>();
  private nativeIds = new WeakMap<DocumentAnnotation, string>();
  private nextRowId = 0;
  private focusScrollTop = 0;
  private focusedTarget: AnnotationFocusTarget | null = null;
  private destroyed = false;
  private readonly filterCleanups: Array<() => void> = [];
  private readonly onColorSearchInput = (): void => {
    if (!this.destroyed) this.renderColorRows();
  };
  private readonly onDocumentFocusIn = (event: FocusEvent): void => {
    const target = event.target;
    if (!(target instanceof ownerWindow(this.root).Element)) return;
    const row = target.closest<HTMLElement>('.abyss-annotation-card-row');
    if (!this.root.contains(target) || target.closest('[data-docked]') !== null) {
      this.focusedTarget = null;
      return;
    }
    if (row === null) {
      this.focusedTarget = null;
      return;
    }
    const rowId = row.dataset['annotationRowId'];
    if (rowId !== undefined) this.setRovingRow(rowId);
    this.focusScrollTop = this.scrollHost.scrollTop;
    this.focusedTarget = rowId === undefined ? null : { rowId };
  };

  constructor(
    host: HTMLElement,
    private options: AnnotationsPanelOptions,
  ) {
    const owner = ownerWindow(host);
    this.root = owner.createEl('section');
    this.configureRoot();
    this.menus = new ReaderMenus(this.root);
    this.status = createStatus(owner);
    this.contextStatus = createContextStatus(owner);
    const search = createPanelSearch(this.root, 'abyss-annotation-controls', 'Filter annotations');
    this.controls = search.root;
    this.query = search.input;
    this.query.dataset['annotationSearch'] = '';
    const colorControls = createColorFacetControls(owner);
    this.colors = colorControls.colors;
    this.colorSearch = colorControls.search;
    this.colorRows = colorControls.rows;
    this.clearColors = this.colors.createEl('button', {
      cls: 'abyss-annotation-color-chip',
      text: 'All',
      type: 'button',
    });
    this.configureClearColors();
    this.list = owner.createDiv();
    this.list.className = 'abyss-annotations-list';
    this.list.setAttribute('role', 'list');
    this.scrollHost = createScrollHost(owner, this.status, this.list);
    this.footer = owner.createDiv();
    this.footer.className = 'abyss-annotation-footer';
    this.footer.dataset['annotationFooter'] = '';
    this.footer.append(this.colors);
    this.mount(host);
    this.virtual = new VirtualList(this.scrollHost, this.list, {
      count: () => this.filtered.length,
      key: (index) => this.rowId(virtualRow(this.filtered, index)),
      estimate: ESTIMATED_CARD_HEIGHT,
      pinned: () => this.pinnedIndex(),
      onChange: () => {
        this.motion.cancel();
        this.render(true);
      },
    });
    this.bindEvents();
    this.setLoading();
  }

  private configureClearColors(): void {
    this.clearColors.dataset['clearColors'] = '';
    this.clearColors.setAttribute('aria-label', 'Show all colors');
    this.colors.prepend(this.clearColors);
    this.clearColors.onclick = () => {
      this.filter = { ...this.filter, colors: new Set() };
      this.colorSearch.value = '';
      this.renderFacets();
      this.applyFilter(true);
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.motion.cancel();
    this.menus.unload();
    this.clearColors.onclick = null;
    this.pruneCardBindings(new Set());
    this.colorFocus?.unload();
    this.virtual.unload();
    ownerWindow(this.root).document.removeEventListener('focusin', this.onDocumentFocusIn);
    for (const cleanup of this.filterCleanups.splice(0)) cleanup();
    this.clearLoadingTimer();
  }

  private configureRoot(): void {
    this.root.className = 'abyss-reader-annotations';
    this.root.dataset['sidebarPanel'] = 'annotations';
    this.root.setAttribute('aria-label', 'Annotations');
  }

  private mount(host: HTMLElement): void {
    this.root.append(this.controls, this.contextStatus, this.scrollHost, this.footer);
    host.append(this.root);
  }

  private bindEvents(): void {
    ownerWindow(this.root).document.addEventListener('focusin', this.onDocumentFocusIn);
    this.filterCleanups.push(bindPanelFilter(this.colorSearch, this.onColorSearchInput));
    this.filterCleanups.push(
      bindPanelFilter(this.query, () => {
        this.filter = { ...this.filter, query: this.query.value };
        this.applyFilter(true);
      }),
    );
  }

  setColorLabels(
    colorMeanings: Readonly<Record<string, string>>,
    colorNames: Readonly<Record<string, string>>,
  ): void {
    this.options = { ...this.options, colorMeanings, colorNames };
    for (const button of this.cardButtons.values()) this.cardAnnotations.delete(button);
    this.renderFacets();
    this.render();
  }

  setLoading(): void {
    this.clearResolutionFeedback();
    this.clearLoadingTimer();
    this.loadingVisible = false;
    this.motion.cancel();
    this.state = 'loading';
    this.renderState();
    this.loadingTimer = ownerWindow(this.root).setTimeout(() => {
      this.loadingTimer = null;
      if (this.destroyed || this.state !== 'loading') return;
      this.loadingVisible = true;
      this.renderState();
    }, LOADING_SPINNER_DELAY_MS);
  }

  setUnavailable(preserveExisting = true): void {
    this.clearResolutionFeedback();
    this.clearLoadingTimer();
    this.loadingVisible = false;
    this.state = preserveExisting && this.annotations.length > 0 ? this.dataState() : 'unavailable';
    this.renderState();
  }

  setAnnotations(annotations: readonly DocumentAnnotation[]): void {
    this.clearResolutionFeedback();
    this.clearLoadingTimer();
    this.loadingVisible = false;
    this.resetFocusTracking();
    this.incomingRows = null;
    this.projectionRows = null;
    this.markInlineEditor(null);
    this.provisionalRowIds.clear();
    this.writableRows.clear();
    this.selectedRowId = null;
    this.annotations = readingOrder(annotations, (item) => item);
    this.rowIds = new WeakMap();
    this.nativeIds = new WeakMap();
    this.nextRowId = 0;
    this.pruneCardBindings(new Set());
    this.cardButtons.clear();
    this.cardEditButtons.clear();
    this.cardRows.clear();
    this.renderFacets();
    this.applyFilter(true);
  }

  private orderedRows(
    incoming: readonly AnnotationProjectionRow[],
  ): readonly AnnotationProjectionRow[] {
    const previous = this.incomingRows;
    if (previous === null || this.projectionRows === null)
      return readingOrder(incoming, (row) => row.annotation);
    if (previous.length !== incoming.length) {
      // Removing one row preserves the visual order of every surviving card.
      const removed = singleRemovedRow(previous, incoming);
      return removed === undefined
        ? readingOrder(incoming, (row) => row.annotation)
        : this.projectionRows.filter((row) => row !== removed);
    }
    // Edits to metadata leave geometry intact. Do not rescan every ink path on each keystroke.
    const changed = new Map<string, AnnotationProjectionRow>();
    for (const [index, row] of incoming.entries()) {
      const prior = previous[index];
      if (row === prior) continue;
      if (prior?.key !== row.key || prior.annotation.anchor !== row.annotation.anchor)
        return readingOrder(incoming, (item) => item.annotation);
      changed.set(row.key, row);
    }
    return this.projectionRows.map((row) => changed.get(row.key) ?? row);
  }

  setProjectedAnnotations(incoming: readonly AnnotationProjectionRow[]): void {
    if (this.state === this.dataState() && sameProjectionRows(this.incomingRows, incoming)) return;
    const rows = this.orderedRows(incoming);
    this.incomingRows = incoming;
    this.clearResolutionFeedback();
    this.clearLoadingTimer();
    this.loadingVisible = false;
    const animate = this.motion.capture(
      this.scrollHost,
      this.cardRows,
      this.state === 'loading' ? null : this.projectionRows,
      rows,
    );
    const roving = this.captureProjectionRoving();
    this.projectionRows = rows;
    this.provisionalRowIds.clear();
    const annotations = new Array<DocumentAnnotation>(rows.length);
    const retainedKeys = new Set<string>();
    let index = 0;
    for (const row of rows) {
      annotations[index] = row.annotation;
      index += 1;
      if (isProvisionalRow(row)) this.provisionalRowIds.add(row.key);
      this.rowIds.set(row.annotation, row.key);
      this.nativeIds.set(row.annotation, row.nativeId);
      this.writableRows.set(row.key, row.writable && this.options.readOnly !== true);
      retainedKeys.add(row.key);
    }
    this.annotations = annotations;
    this.retainProjectionState(retainedKeys);
    this.renderFacets();
    this.applyFilter();
    this.restoreProjectionRoving(roving);
    animate?.();
  }

  private retainProjectionState(retainedKeys: ReadonlySet<string>): void {
    for (const key of this.writableRows.keys()) {
      if (!retainedKeys.has(key)) this.writableRows.delete(key);
    }
    if (this.selectedRowId !== null && !retainedKeys.has(this.selectedRowId))
      this.selectedRowId = null;
    if (this.editingId !== null && !retainedKeys.has(this.editingId)) this.markInlineEditor(null);
    this.pruneCardCache(retainedKeys);
  }

  setFilter(filter: AnnotationPanelFilter): void {
    this.filter = filter;
    this.query.value = filter.query;
    this.renderFacets();
    this.applyFilter(true);
  }

  visibleIds(): string[] {
    return this.virtual.items().map(({ index }) => annotationId(virtualRow(this.filtered, index)));
  }

  refreshViewport(): void {
    this.virtual.refresh();
    this.render();
    if (this.pendingPage !== null) this.setCurrentPage(this.pendingPage);
  }

  setCurrentPage(pageIndex: number): void {
    const nextPage = Math.max(0, Math.floor(pageIndex));
    if (this.root.closest('[hidden]') !== null) {
      this.pendingPage = nextPage;
      return;
    }
    this.pendingPage = null;
    if (this.currentPage === nextPage) return;
    this.currentPage = nextPage;
    if (this.editingId !== null) return;
    // A card activation can move the PDF to a page with hundreds of other
    // annotations. Keep the chosen row instead of jumping to that page's first.
    const mounted = this.virtual.items();
    if (
      this.selectedRowId !== null &&
      mounted.some(({ index }) => {
        const row = virtualRow(this.filtered, index);
        return this.rowId(row) === this.selectedRowId && annotationPage(row) === nextPage;
      })
    )
      return;
    const selected = this.filtered.findIndex(
      (annotation) => annotationPage(annotation) === nextPage,
    );
    if (selected < 0 || mounted.some((item) => item.index === selected)) return;
    this.virtual.reveal(selected);
    this.render();
  }

  selectAnnotation(id: string, focus = true): boolean {
    const annotation = this.filtered.find(
      (candidate) => annotationId(candidate) === id || (this.nativeIds.get(candidate) ?? '') === id,
    );
    if (annotation === undefined) return false;
    const rowId = this.rowId(annotation);
    if (!focus && this.selectedRowId === rowId) {
      this.clearResolutionFeedback();
      return true;
    }
    if (!focus && this.cardVisible(rowId)) {
      this.selectAnnotationState(annotation);
      this.setRovingRow(rowId);
      return true;
    }
    return this.selectRow(rowId, focus);
  }

  clearSelection(expectedRowId?: string): void {
    if (this.selectedRowId === null) return;
    if (expectedRowId !== undefined && this.selectedRowId !== expectedRowId) return;
    this.selectedRowId = null;
    this.list.querySelector('[data-add-comment]')?.remove();
    for (const card of Array.from(
      this.list.querySelectorAll<HTMLElement>('.abyss-annotation-card'),
    ))
      card.removeAttribute('aria-current');
    for (const row of Array.from(
      this.list.querySelectorAll<HTMLElement>('.abyss-annotation-card-row'),
    ))
      row.classList.remove('is-selected');
  }

  focusSelectedAnnotation(): boolean {
    if (this.selectedRowId === null) return false;
    const card = this.cardButtons.get(this.selectedRowId);
    if (card === undefined || !this.list.contains(card)) return false;
    this.setRovingRow(this.selectedRowId);
    card.focus({ preventScroll: true });
    return true;
  }

  restoreInlineFocus(): void {
    if (!this.focusSelectedAnnotation() && !this.focusRovingAnnotation()) this.query.focus();
  }

  focusRovingAnnotation(): boolean {
    if (this.rovingRowId === null) return false;
    const card = this.cardButtons.get(this.rovingRowId);
    if (card === undefined || !this.list.contains(card)) return false;
    card.focus({ preventScroll: true });
    return true;
  }

  resolveActivation(rowId: string): ResolvedAnnotationPanelActivation | null {
    const annotation = this.filtered.find((candidate) => this.rowId(candidate) === rowId);
    if (annotation === undefined) return null;
    if (this.cardVisible(rowId)) this.selectAnnotationState(annotation);
    else if (!this.selectRow(rowId, false)) return null;
    const card = this.cardButtons.get(rowId);
    if (card === undefined || !this.list.contains(card)) return null;
    const position = cardPosition(card);
    if (position === undefined) return null;
    const location = annotationLocation(annotation);
    if (location === null) return null;
    return {
      annotation,
      clientPosition: position,
      location,
      nativeId: this.nativeIds.get(annotation) ?? annotationId(annotation),
      rowId,
    };
  }

  private cardVisible(rowId: string): boolean {
    const rect = this.cardButtons.get(rowId)?.getBoundingClientRect();
    const host = this.scrollHost.getBoundingClientRect();
    return rect !== undefined && rect.bottom > host.top && rect.top < host.bottom;
  }

  private selectRow(rowId: string, focus: boolean): boolean {
    const index = this.filtered.findIndex((candidate) => this.rowId(candidate) === rowId);
    if (index < 0) return false;
    this.clearResolutionFeedback();
    this.selectedRowId = rowId;
    this.rovingRowId = rowId;
    this.virtual.reveal(index);
    this.render();
    if (focus) {
      this.focusCard(this.cardButtons.get(rowId) ?? null, rowId);
    }
    return true;
  }

  setResolutionError(kind: 'ambiguous' | 'unresolved', path: string): void {
    this.contextStatus.hidden = false;
    this.contextStatus.setAttribute('role', 'alert');
    this.contextStatus.textContent = annotationResolutionError(kind, path);
  }

  setInlineEditor(id?: string): void {
    if (this.destroyed || this.editingId === (id ?? null)) return;
    const index =
      id === undefined ? undefined : this.cardButtons.get(id)?.dataset['annotationIndex'];
    const opening = this.editingId === null;
    this.markInlineEditor(id ?? null);
    if (opening && index !== undefined) this.editingIndex = Number(index);
    else this.applyFilter();
  }

  private markInlineEditor(id: string | null): void {
    this.editingId = id;
    this.root.toggleAttribute('data-inline-editor', id !== null);
  }

  private applyFilter(invalidateMeasurements = false): void {
    const startedAt = ownerWindow(this.root).performance.now();
    if (invalidateMeasurements) this.motion.cancel();
    const query = normalize(this.filter.query.trim());
    const colors = new Set(Array.from(this.filter.colors, normalize));
    this.filtered =
      colors.size === 0 && query.length === 0
        ? this.annotations
        : this.annotations.filter((annotation) => {
            if (this.editingId !== null && this.rowId(annotation) === this.editingId) return true;
            if (colors.size > 0 && !colors.has(normalize(annotation.color ?? ''))) return false;
            if (query.length === 0) return true;
            return normalize(
              [annotation.selectedText, annotation.comment, annotation.author]
                .filter((value): value is string => typeof value === 'string')
                .join(' '),
            ).includes(query);
          });
    this.editingIndex =
      this.editingId === null
        ? -1
        : this.filtered.findIndex((item) => this.rowId(item) === this.editingId);
    this.virtual.refresh(invalidateMeasurements);
    this.state = this.dataState();
    this.render();
    recordReaderPerformanceSample(
      query.length === 0 ? 'annotationFilterMs' : 'annotationSearchMs',
      ownerWindow(this.root).performance.now() - startedAt,
    );
  }

  private renderFacets(): void {
    this.displayColors = collectColorFacets(
      this.annotations,
      this.filter.colors,
      this.options.colorMeanings,
      this.options.colorNames,
    );
    this.renderColorFacets();
  }

  private renderColorFacets(): void {
    const hidden = this.displayColors.length <= MAX_COLOR_FACETS;
    setHiddenIfChanged(this.colorSearch, hidden);
    if (hidden) this.colorSearch.value = '';
    this.renderColorRows();
  }

  private renderColorRows(): void {
    const query = normalize(this.colorSearch.value.trim());
    const selected = new Set(Array.from(this.filter.colors, normalize));
    const matching = this.displayColors.filter(
      (facet) =>
        query.length === 0 ||
        normalize(facet.color).includes(query) ||
        normalize(facet.meaning).includes(query) ||
        normalize(colorSetting(facet.color, this.options.colorNames) ?? '').includes(query),
    );
    setAttributeIfChanged(this.clearColors, 'aria-pressed', String(selected.size === 0));
    const remaining = Math.max(0, MAX_COLOR_FACETS - selected.size);
    const candidates = new Set(
      matching.filter((facet) => !selected.has(normalize(facet.color))).slice(0, remaining),
    );
    const visible = this.displayColors
      .filter((facet) => selected.has(normalize(facet.color)) || candidates.has(facet))
      .slice(0, MAX_COLOR_FACETS)
      .map((facet) => ({
        ...facet,
        accessibleLabel: this.colorFacetAccessibleLabel(facet),
        pressed: selected.has(normalize(facet.color)),
      }));
    if (sameColorFacetPresentation(this.renderedColors, visible)) {
      visible.forEach((facet, index) => {
        const chip = this.colorRows.children.item(index);
        if (chip !== null && chip.getAttribute('aria-pressed') !== String(facet.pressed))
          chip.setAttribute('aria-pressed', String(facet.pressed));
      });
      return;
    }
    const focused = this.colorRows.querySelector<HTMLElement>(':focus')?.dataset['annotationColor'];
    this.renderedColors = visible;
    this.colorFocus?.unload();
    const chips = new Map(visible.map((facet) => [facet.color, this.createColorFacetChip(facet)]));
    this.colorRows.replaceChildren(...chips.values());
    this.colorFocus =
      chips.size === 0 ? undefined : new RovingButtons(this.colorRows, chips, 'filters');
    if (focused !== undefined) chips.get(focused)?.focus({ preventScroll: true });
    this.recordPanelDomMaximum();
  }

  private createColorFacetChip(facet: AnnotationColorFacetPresentation): HTMLButtonElement {
    const chip = ownerWindow(this.root).createEl('button');
    chip.type = 'button';
    chip.className = 'abyss-annotation-color-chip';
    chip.dataset['annotationColorRow'] = '';
    chip.dataset['annotationColor'] = facet.color;
    chip.style.setProperty('--abyss-annotation-color', facet.color);
    chip.setAttribute('aria-pressed', String(facet.pressed));
    chip.setAttribute('aria-label', facet.accessibleLabel);
    const swatch = ownerWindow(this.root).createSpan();
    swatch.className = 'abyss-annotation-color-chip-swatch';
    swatch.setAttribute('aria-hidden', 'true');
    const meaning = ownerWindow(this.root).createSpan();
    meaning.className = 'abyss-annotation-color-chip-meaning';
    meaning.textContent = facet.meaning;
    const count = ownerWindow(this.root).createSpan();
    count.className = 'abyss-annotation-color-chip-count';
    count.textContent = String(facet.count);
    chip.append(swatch);
    if (facet.meaning.length > 0) chip.append(meaning);
    chip.append(count);
    chip.addEventListener('click', () => {
      const next = new Set(this.filter.colors);
      const previous = Array.from(next).find(
        (candidate) => normalize(candidate) === normalize(facet.color),
      );
      if (previous === undefined) next.add(facet.color);
      else next.delete(previous);
      chip.setAttribute('aria-pressed', String(previous === undefined));
      this.filter = { ...this.filter, colors: next };
      this.renderFacets();
      this.applyFilter(true);
    });
    return chip;
  }

  private pinnedIndex(): number {
    if (this.editingIndex >= 0) return this.editingIndex;
    if (this.focusedTarget === null) return -1;
    // Keep focus through remeasurement, but let distant manual scroll release the old card.
    if (Math.abs(this.scrollHost.scrollTop - this.focusScrollTop) > this.scrollHost.clientHeight)
      return -1;
    const row = this.cardRows.get(this.focusedTarget.rowId);
    return Number(row?.getAttribute('aria-posinset') ?? 0) - 1;
  }

  private render(geometryOnly = false): void {
    const focusedTarget = this.activeFocusTarget();
    const items = this.virtual.items();
    const previous = this.rovingRowId;
    this.ensureRovingRow(items.map((item) => item.index));
    const visibleRowIds = new Set<string>();
    this.virtual.render(items, (index) => {
      const item = virtualRow(this.filtered, index);
      const key = this.rowId(item);
      visibleRowIds.add(key);
      if (geometryOnly && previous === this.rovingRowId) {
        const row = this.cardRows.get(key);
        if (row !== undefined) return row;
      }
      return this.card(item, index);
    });
    this.pruneCardCache(visibleRowIds);
    this.renderState();
    this.restoreFocusedTarget(focusedTarget);
    maximizeReaderCounter('maxAnnotationCards', items.length);
    this.recordPanelDomMaximum();
  }

  private pruneFocusTracking(retainedRowIds: ReadonlySet<string>): void {
    if (this.focusedTarget !== null && !retainedRowIds.has(this.focusedTarget.rowId))
      this.focusedTarget = null;
  }

  private pruneCardBindings(retained: ReadonlySet<string>): void {
    for (const [key, gesture] of this.gestures) {
      if (retained.has(key)) continue;
      this.thumbnails.get(key)?.destroy();
      this.thumbnails.delete(key);
      gesture.destroy();
      this.gestures.delete(key);
    }
  }

  private pruneCardCache(retainedRowIds: ReadonlySet<string>): void {
    this.pruneFocusTracking(retainedRowIds);
    this.pruneCardBindings(retainedRowIds);
    for (const key of this.cardButtons.keys()) {
      if (!retainedRowIds.has(key)) this.cardButtons.delete(key);
    }
    for (const key of this.cardEditButtons.keys()) {
      if (!retainedRowIds.has(key)) this.cardEditButtons.delete(key);
    }
    for (const key of this.cardRows.keys()) {
      if (!retainedRowIds.has(key)) this.cardRows.delete(key);
    }
  }

  private recordPanelDomMaximum(): void {
    maximizeReaderCounter('maxAnnotationPanelNodes', this.root.querySelectorAll('*').length);
  }

  private card(annotation: DocumentAnnotation, index: number): HTMLElement {
    const rowId = this.rowId(annotation);
    let row = this.cardRows.get(rowId);
    if (row === undefined) {
      row = this.cardRow();
      this.cardRows.set(rowId, row);
    }
    const button = this.cardButton(rowId);
    this.updateCardButton(button, annotation, index, rowId);
    this.updateCardRow(row, annotation, index, rowId);
    if (button.parentElement !== row) row.prepend(button);
    this.syncCommentAction(button);
    if (annotation.anchor.kind === 'fixed-page' || this.canCopyQuote(annotation))
      this.updateCardEditButton(row, annotation, rowId);
    else this.cardEditButtons.get(rowId)?.remove();
    return row;
  }

  private cardButton(rowId: string): HTMLButtonElement {
    const retained = this.cardButtons.get(rowId);
    if (retained !== undefined) return retained;
    const button = ownerWindow(this.root).createEl('button');
    button.type = 'button';
    button.className = 'abyss-annotation-card';
    const gesture = new LongPressMenuGesture(button, button.win, () => {
      this.showCardMenu(button);
    });
    this.gestures.set(rowId, gesture);
    button.addEventListener('pointerdown', gesture.onPointerDown);
    button.addEventListener('pointermove', gesture.onPointerMove);
    button.addEventListener('pointerup', gesture.onPointerUp);
    button.addEventListener('pointercancel', gesture.onPointerCancel);
    button.addEventListener('lostpointercapture', gesture.onPointerCancel);
    button.addEventListener('click', (event) => {
      if (gesture.consumeClick()) return;
      this.onCardClick(button, event);
    });
    button.addEventListener('keydown', (event) => {
      this.onCardKeyDown(button, event);
    });
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const open = (): void => {
        this.showCardMenu(button, event);
      };
      if (!gesture.handleContextMenu(event, open)) open();
    });
    this.cardButtons.set(rowId, button);
    return button;
  }

  private updateCardButton(
    button: HTMLButtonElement,
    annotation: DocumentAnnotation,
    index: number,
    rowId: string,
  ): void {
    setAttributeIfChanged(
      button,
      'draggable',
      String(this.options.onTransfer !== undefined && this.canCopyLink(annotation, rowId)),
    );
    const editable = this.allowed(annotation, rowId, 'comment');
    const contentChanged =
      button.hasAttribute('data-comment-editable') !== editable ||
      !sameCardContent(this.cardAnnotations.get(button), annotation);
    this.cardAnnotations.set(button, annotation);
    setAttributeIfChanged(button, 'data-annotation-id', annotationId(annotation));
    setAttributeIfChanged(button, 'data-annotation-index', String(index));
    setAttributeIfChanged(button, 'data-annotation-row-id', rowId);
    setAttributeIfChanged(
      button,
      'data-annotation-provisional',
      annotation.identity.kind !== 'stable' || this.provisionalRowIds.has(rowId) ? 'true' : null,
    );
    setAttributeIfChanged(button, 'tabindex', rowId === this.rovingRowId ? '0' : '-1');
    setAttributeIfChanged(button, 'aria-current', rowId === this.selectedRowId ? 'true' : null);
    if (contentChanged) {
      button.toggleAttribute('data-comment-editable', editable);
      button.replaceChildren(
        this.cardHeader(annotation),
        ...[
          this.cardQuote(annotation),
          this.cardThumbnail(annotation, rowId),
          this.cardComment(annotation),
        ].filter((element): element is HTMLElement => element !== null),
      );
    }
  }

  private onCardClick(button: HTMLButtonElement, event: MouseEvent): void {
    const target = event.target;
    if (
      target instanceof ownerWindow(this.root).Element &&
      target.closest('[data-annotation-comment]') !== null
    ) {
      this.activateCard(button, cardPosition(button));
      return;
    }
    this.navigateCard(button);
  }

  private onCardKeyDown(button: HTMLButtonElement, event: KeyboardEvent): void {
    const current = this.cardAnnotations.get(button);
    if (current === undefined) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.navigate(current);
      return;
    }
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      this.showCardMenu(button);
      return;
    }
    if (event.key === 'F2') {
      event.preventDefault();
      this.activateCard(button, cardPosition(button));
      return;
    }
    this.onKeyDown(event, Number(button.dataset['annotationIndex'] ?? 0));
  }

  private markupIcon(header: HTMLElement, annotation: DocumentAnnotation): void {
    const item = ANNOTATION_TOOLS.find(({ tool }) => tool === annotation.type);
    if (item === undefined) return;
    const icon = header.createSpan({ cls: 'abyss-annotation-kind' });
    setIcon(icon, item.icon);
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', item.label);
    if (annotation.color !== null && nonEmpty(annotation.selectedText) === null)
      icon.style.color = annotation.color;
  }

  private cardHeader(annotation: DocumentAnnotation): HTMLElement {
    const owner = ownerWindow(this.root);
    const header = owner.createSpan();
    header.className = 'abyss-annotation-card-header';
    header.dataset['annotationHeader'] = '';
    if (this.options.pages !== false && annotation.anchor.kind === 'fixed-page') {
      const page = header.createSpan();
      page.dataset['annotationPage'] = '';
      page.textContent = `Page ${String(annotation.anchor.pageIndex + 1)}`;
      const separator = header.createSpan();
      separator.className = 'abyss-annotation-card-header-separator';
      separator.setAttribute('aria-hidden', 'true');
      separator.textContent = ' · ';
    }
    const meaning = owner.createSpan();
    meaning.className = 'abyss-annotation-card-meaning';
    meaning.dataset['annotationMeaning'] = '';
    meaning.textContent = annotationMeaning(annotation, this.options.colorMeanings);
    if (isMarkupTool(annotation.type)) this.markupIcon(header, annotation);
    const ink = inkPreview(header, annotation);
    if (ink !== null) {
      header.append(meaning, ink);
      return header;
    }
    const color = nonEmpty(annotation.color);
    if (
      isMarkupTool(annotation.type) ||
      color === null ||
      nonEmpty(annotation.selectedText) !== null
    ) {
      header.append(meaning);
      return header;
    }
    const swatch = header.createSpan({
      cls: 'abyss-annotation-card-swatch',
      attr: { 'data-annotation-color-swatch': '', 'aria-hidden': 'true' },
    });
    swatch.style.setProperty('--abyss-annotation-color', color);
    header.append(meaning);
    return header;
  }

  private startPendingThumbnails(): void {
    for (const start of this.pendingThumbnails) {
      if (this.activeThumbnails >= MAX_ACTIVE_THUMBNAILS) break;
      this.pendingThumbnails.delete(start);
      this.activeThumbnails += 1;
      start();
    }
  }

  private cardThumbnail(annotation: DocumentAnnotation, rowId: string): HTMLImageElement | null {
    const current = this.thumbnails.get(rowId);
    if (
      annotation.type === 'area' &&
      current !== undefined &&
      sameArea(current.anchor, annotation.anchor)
    )
      return current.image;
    current?.destroy();
    this.thumbnails.delete(rowId);
    const render = this.options.renderAreaThumbnail;
    const owner = this.root.doc.defaultView;
    if (
      !this.canUseImage(annotation) ||
      render === undefined ||
      typeof owner?.IntersectionObserver !== 'function'
    )
      return null;

    const image = ownerWindow(this.root).createEl('img');
    image.className = 'abyss-annotation-area-preview';
    image.alt = '';
    image.draggable = false;
    let url: string | null = null;
    const load = async (): Promise<void> => {
      const blob = await render(annotation);
      if (thumbnail.image === null) return;
      url = owner.URL.createObjectURL(blob);
      image.src = url;
    };
    const failed = (): void => {
      if (thumbnail.image === null) return;
      thumbnail.destroy();
      image.remove();
      this.virtual.scheduleMeasurement();
    };
    const start = (): void => {
      observer.disconnect();
      void load()
        .catch(failed)
        .finally(() => {
          this.activeThumbnails -= 1;
          this.startPendingThumbnails();
        });
    };
    const observer = new owner.IntersectionObserver((entries) => {
      if (thumbnail.image === null) return;
      if (entries[entries.length - 1]?.isIntersecting !== true) {
        this.pendingThumbnails.delete(start);
        return;
      }
      this.pendingThumbnails.add(start);
      this.startPendingThumbnails();
    });
    const thumbnail: AreaThumbnail = {
      anchor: annotation.anchor,
      image,
      destroy: () => {
        this.pendingThumbnails.delete(start);
        observer.disconnect();
        image.onerror = null;
        thumbnail.image = null;
        if (url !== null) owner.URL.revokeObjectURL(url);
        url = null;
      },
    };
    image.onerror = failed;
    this.thumbnails.set(rowId, thumbnail);
    observer.observe(image);
    return image;
  }

  private cardQuote(annotation: DocumentAnnotation): HTMLElement | null {
    const quote = nonEmpty(annotation.selectedText);
    if (quote === null) return null;
    const text = ownerWindow(this.root).createSpan();
    text.className = 'abyss-annotation-card-text abyss-annotation-card-quote';
    text.dataset['annotationQuote'] = '';
    text.style.setProperty('--abyss-annotation-color', annotation.color ?? 'transparent');
    text.textContent = quote;
    return text;
  }

  private syncCommentAction(button: HTMLButtonElement): void {
    const existing = button.parentElement?.querySelector('[data-add-comment]');
    if (
      !button.hasAttribute('aria-current') ||
      !button.hasAttribute('data-comment-editable') ||
      button.querySelector('[data-annotation-comment]') !== null
    ) {
      existing?.remove();
      return;
    }
    if (existing != null) return;
    const action = ownerWindow(this.root).createEl('button');
    action.type = 'button';
    action.dataset['addComment'] = '';
    action.textContent = 'Add comment…';
    action.addEventListener('click', () => {
      this.activateCard(button, cardPosition(button));
    });
    button.after(action);
  }

  private cardComment(annotation: DocumentAnnotation): HTMLElement | null {
    const comment = nonEmpty(annotation.comment);
    if (comment === null) return null;
    const note = ownerWindow(this.root).createSpan();
    note.className = 'abyss-annotation-card-text abyss-annotation-card-comment';
    note.dataset['annotationComment'] = '';
    note.textContent = comment;
    return note;
  }

  private cardRow(): HTMLElement {
    const row = ownerWindow(this.root).createEl('article');
    row.className = 'abyss-annotation-card-row';
    row.setAttribute('role', 'listitem');
    row.addEventListener('dragstart', (event) => {
      if (
        event.target instanceof ownerWindow(this.root).Element &&
        event.target.closest('[data-docked]') !== null
      )
        return;
      const annotation = this.annotationForRow(row);
      if (
        annotation === null ||
        event.dataTransfer === null ||
        !this.canCopyLink(annotation, row.dataset['annotationRowId'] ?? '')
      )
        return;
      try {
        this.options.onTransfer?.(annotation, event.dataTransfer);
      } catch (cause) {
        event.preventDefault();
        this.options.onTransferFailure?.(annotation, cause);
      }
    });
    return row;
  }

  private updateCardRow(
    row: HTMLElement,
    annotation: DocumentAnnotation,
    index: number,
    rowId: string,
  ): void {
    setAttributeIfChanged(row, 'data-annotation-card-id', annotationId(annotation));
    setAttributeIfChanged(row, 'data-annotation-row-id', rowId);
    setAttributeIfChanged(row, 'aria-posinset', String(index + 1));
    setAttributeIfChanged(row, 'aria-setsize', String(this.filtered.length));
    row.classList.toggle('is-selected', rowId === this.selectedRowId);
  }

  private updateCardEditButton(
    row: HTMLElement,
    annotation: DocumentAnnotation,
    rowId: string,
  ): void {
    let action = this.cardEditButtons.get(rowId);
    if (action === undefined) {
      action = this.createCardEditButton(rowId, row);
      this.cardEditButtons.set(rowId, action);
    }
    this.configureCardEditButton(action, annotation);
    if (action.parentElement !== row) row.append(action);
  }

  private configureCardEditButton(action: HTMLButtonElement, annotation: DocumentAnnotation): void {
    const color = nonEmpty(annotation.color);
    const semanticColor =
      (color === null ? null : colorSetting(color, this.options.colorNames)) ??
      (color === null ? null : colorSetting(color, this.options.colorMeanings)) ??
      (color === null ? 'No color' : 'Custom color');
    const label = `Annotation actions, ${semanticColor}`;
    if (action.getAttribute('aria-label') !== label) updateIconButtonLabel(action, label);
  }

  private createCardEditButton(rowId: string, row: HTMLElement): HTMLButtonElement {
    const action = createIconButton(row, {
      label: 'Edit annotation',
      icon: 'ellipsis',
      classes: ['abyss-annotation-card-edit'],
    });
    action.dataset['action'] = 'annotation-actions';
    action.setAttribute('aria-haspopup', 'menu');
    action.setAttribute('aria-expanded', 'false');
    action.addEventListener('click', () => {
      this.showCardMenu(action);
    });
    action.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      this.showCardMenu(action);
    });
    action.dataset['annotationRowId'] = rowId;
    return action;
  }

  private showCardMenu(trigger: HTMLButtonElement, event?: MouseEvent): void {
    const id = trigger.dataset['annotationRowId'];
    if (id === undefined) return;
    const card = this.cardButtons.get(id);
    if (
      card === undefined ||
      !this.list.contains(card) ||
      this.cardEditButtons.get(id)?.parentElement == null
    )
      return;
    this.setRovingRow(id);
    trigger.focus({ preventScroll: true });
    this.menus.show(
      trigger,
      (menu) => {
        this.populateCardMenu(menu, id, card);
      },
      event,
    );
  }

  private populateCardMenu(menu: Menu, id: string, card: HTMLButtonElement): void {
    const item = this.cardAnnotations.get(card);
    if (item === undefined) return;
    const add = (
      title: string,
      icon: string,
      run: (annotation: DocumentAnnotation) => void,
    ): void => {
      menu.addItem((entry) =>
        entry
          .setTitle(title)
          .setIcon(icon)
          .onClick(() => {
            const current = this.cardAnnotations.get(card);
            if (
              this.destroyed ||
              this.cardButtons.get(id) !== card ||
              current === undefined ||
              !this.list.contains(card)
            )
              return;
            run(current);
          }),
      );
    };
    if (item.anchor.kind !== 'fixed-page' && item.anchor.location === undefined) {
      this.addCopyActions(item, id, add);
      return;
    }
    add('Go to annotation', 'locate', (annotation) => {
      this.navigate(annotation);
    });
    const edit = (title: string, icon: string, action: AnnotationCardAction): void => {
      if (!this.allowed(item, id, action)) return;
      add(title, icon, (annotation) => {
        if (!this.allowed(annotation, id, action)) return;
        card.focus({ preventScroll: true });
        this.activate(annotation, cardPosition(card), action);
      });
    };
    edit(
      nonEmpty(item.comment) === null ? 'Add comment' : 'Edit comment',
      'message-square',
      'comment',
    );
    edit('Change color', 'palette', 'color');
    if (this.writableRows.get(id) !== true)
      add('View annotation', 'info', (annotation) => {
        this.activate(annotation, cardPosition(card));
      });
    this.addCopyActions(item, id, add);
    this.addImageActions(item, id, add);
    edit('Delete annotation', 'trash-2', 'delete');
  }

  private canCopyQuote(item: DocumentAnnotation): boolean {
    return (
      this.options.onCopy !== undefined &&
      this.options.canCopyText === true &&
      nonEmpty(item.selectedText) !== null
    );
  }

  private addCopyActions(
    item: DocumentAnnotation,
    id: string,
    add: (title: string, icon: string, run: (annotation: DocumentAnnotation) => void) => void,
  ): void {
    if (this.options.onCopy !== undefined) {
      if (this.canCopyLink(item, id)) {
        add('Copy annotation', 'clipboard-copy', (annotation) => {
          if (this.canCopyLink(annotation, id)) this.options.onCopy?.(annotation, 'annotation');
        });
        add('Insert annotation into note', 'file-input', (annotation) => {
          if (this.canCopyLink(annotation, id)) this.options.onCopy?.(annotation, 'insert');
        });
      }
      if (this.canCopyQuote(item))
        add('Copy quote', 'copy', (annotation) => this.options.onCopy?.(annotation, 'quote'));
      if (this.canCopyLink(item, id))
        add('Copy link', 'link', (annotation) => {
          if (this.canCopyLink(annotation, id)) this.options.onCopy?.(annotation, 'link');
        });
    }
  }

  private canUseImage(annotation: DocumentAnnotation): boolean {
    return (
      this.options.canCopyText === true &&
      annotation.type === 'area' &&
      annotation.anchor.kind === 'fixed-page' &&
      annotation.anchor.geometry.kind === 'rectangle'
    );
  }

  private addImageActions(
    item: DocumentAnnotation,
    id: string,
    add: (title: string, icon: string, run: (annotation: DocumentAnnotation) => void) => void,
  ): void {
    if (this.options.onAreaImage === undefined || !this.canUseImage(item)) return;
    const action = (title: string, icon: string, kind: AreaImageAction): void => {
      add(title, icon, (annotation) => {
        if (
          !this.canUseImage(annotation) ||
          (kind === 'insert' && !this.canCopyLink(annotation, id))
        )
          return;
        this.options.onAreaImage?.(annotation, kind);
      });
    };
    action('Copy image', 'image', 'copy');
    action('Save as PNG', 'download', 'save');
    if (this.canCopyLink(item, id)) action('Insert into note', 'file-input', 'insert');
  }

  private canCopyLink(annotation: DocumentAnnotation, id: string): boolean {
    return isTransferableAnnotation(annotation) && !this.provisionalRowIds.has(id);
  }

  private allowed(item: DocumentAnnotation, id: string, action: AnnotationCardAction): boolean {
    return (
      (item.anchor.kind === 'fixed-page' || item.anchor.location !== undefined) &&
      this.writableRows.get(id) === true &&
      item.capabilities[action === 'delete' ? 'deletion' : action].available
    );
  }

  private annotationForRow(row: HTMLElement): DocumentAnnotation | null {
    const button = row.querySelector<HTMLButtonElement>('.abyss-annotation-card');
    return button === null ? null : (this.cardAnnotations.get(button) ?? null);
  }

  private onKeyDown(event: KeyboardEvent, index: number): void {
    let target: number | null = null;
    if (event.key === 'ArrowUp') target = Math.max(0, index - 1);
    if (event.key === 'ArrowDown') target = Math.min(this.filtered.length - 1, index + 1);
    if (event.key === 'Home') target = 0;
    if (event.key === 'End') target = this.filtered.length - 1;
    if (target === null) return;
    event.preventDefault();
    if (!this.virtual.items().some((item) => item.index === target)) this.virtual.reveal(target);
    const annotation = this.filtered[target];
    if (annotation === undefined) return;
    this.rovingRowId = this.rowId(annotation);
    this.render();
    this.list
      .querySelector<HTMLElement>(`[data-annotation-id="${CSS.escape(annotationId(annotation))}"]`)
      ?.focus();
  }

  private ensureRovingRow(indices: number[]): void {
    const mounted = indices.flatMap((index) => this.filtered[index] ?? []);
    const mountedIds = new Set(mounted.map((annotation) => this.rowId(annotation)));
    const active = ownerWindow(this.root).document.activeElement;
    const focusedRowId =
      active instanceof ownerWindow(this.root).Element && this.list.contains(active)
        ? (active.closest<HTMLElement>('.abyss-annotation-card')?.dataset['annotationRowId'] ??
          null)
        : null;
    if (focusedRowId !== null && mountedIds.has(focusedRowId)) {
      this.rovingRowId = focusedRowId;
      return;
    }
    if (this.rovingRowId !== null && mountedIds.has(this.rovingRowId)) return;
    const candidate = mounted[0];
    this.rovingRowId = candidate === undefined ? null : this.rowId(candidate);
  }

  private setRovingRow(rowId: string): void {
    if (this.rovingRowId === rowId) return;
    this.rovingRowId = rowId;
    const cards = Array.from(
      this.list.querySelectorAll('.abyss-annotation-card'),
      (element) => element as HTMLButtonElement,
    );
    for (const card of cards) {
      setAttributeIfChanged(
        card,
        'tabindex',
        card.dataset['annotationRowId'] === rowId ? '0' : '-1',
      );
    }
  }

  private activateCard(
    button: HTMLButtonElement,
    position: { readonly x: number; readonly y: number } | undefined,
  ): void {
    const rowId = button.dataset['annotationRowId'];
    if (rowId !== undefined) this.setRovingRow(rowId);
    const annotation = this.cardAnnotations.get(button);
    if (annotation !== undefined)
      this.activate(
        annotation,
        position,
        button.hasAttribute('data-comment-editable') ? 'comment' : undefined,
      );
  }

  private navigateCard(button: HTMLButtonElement): void {
    const rowId = button.dataset['annotationRowId'];
    if (rowId !== undefined) this.setRovingRow(rowId);
    const annotation = this.cardAnnotations.get(button);
    if (annotation !== undefined) this.navigate(annotation);
  }

  private navigate(annotation: DocumentAnnotation): void {
    if (this.options.beforeSelect?.() === false) return;
    this.selectAnnotationState(annotation);
    const target = this.activationFor(annotation);
    if (target === null) return;
    if (this.options.onSelect !== undefined) this.options.onSelect(target);
    else this.options.onNavigate(target.location);
    this.options.afterNavigate?.();
  }

  private activate(
    annotation: DocumentAnnotation,
    clientPosition?: { readonly x: number; readonly y: number },
    action?: AnnotationCardAction,
  ): void {
    if (this.options.beforeSelect?.() === false) return;
    if (action !== 'delete') this.selectAnnotationState(annotation);
    const target = this.activationFor(annotation, clientPosition);
    if (target === null) return;
    if (this.options.onActivate !== undefined)
      this.options.onActivate(action === undefined ? target : { ...target, action });
    else this.options.onNavigate(target.location);
  }

  private activationFor(
    annotation: DocumentAnnotation,
    clientPosition?: { readonly x: number; readonly y: number },
  ): AnnotationPanelActivation | null {
    const location = annotationLocation(annotation);
    if (location === null) return null;
    const rowId = this.rowId(annotation);
    return {
      annotation,
      ...(clientPosition === undefined ? {} : { clientPosition }),
      location,
      nativeId: this.nativeIds.get(annotation) ?? annotationId(annotation),
      rowId,
    };
  }

  private selectAnnotationState(annotation: DocumentAnnotation): string {
    const rowId = this.rowId(annotation);
    this.clearResolutionFeedback();
    this.selectedRowId = rowId;
    for (const card of Array.from(
      this.list.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'),
    )) {
      setAttributeIfChanged(
        card,
        'aria-current',
        card.dataset['annotationRowId'] === rowId ? 'true' : null,
      );
      this.syncCommentAction(card);
    }
    for (const row of Array.from(
      this.list.querySelectorAll<HTMLElement>('.abyss-annotation-card-row'),
    ))
      row.classList.toggle('is-selected', row.dataset['annotationRowId'] === rowId);
    return rowId;
  }

  private captureProjectionRoving(): ProjectionRovingSnapshot {
    const rowId = this.rovingRowId;
    const index =
      rowId === null
        ? -1
        : this.filtered.findIndex((annotation) => this.rowId(annotation) === rowId);
    const activeElement = ownerWindow(this.root).document.activeElement;
    const focusedRowId =
      activeElement instanceof ownerWindow(this.root).Element && this.list.contains(activeElement)
        ? (activeElement.closest<HTMLElement>('.abyss-annotation-card')?.dataset[
            'annotationRowId'
          ] ?? null)
        : null;
    return { index, restoreFocus: rowId !== null && focusedRowId === rowId, rowId };
  }

  private restoreProjectionRoving(snapshot: ProjectionRovingSnapshot): void {
    if (
      snapshot.rowId === null ||
      this.filtered.some((annotation) => this.rowId(annotation) === snapshot.rowId)
    )
      return;
    const candidate =
      this.filtered[Math.min(Math.max(0, snapshot.index), this.filtered.length - 1)];
    this.rovingRowId = candidate === undefined ? null : this.rowId(candidate);
    this.render();
    if (!snapshot.restoreFocus || candidate === undefined) return;
    this.focusCard(
      this.list.querySelector<HTMLElement>(
        `.abyss-annotation-card[data-annotation-row-id="${CSS.escape(this.rowId(candidate))}"]`,
      ),
      this.rowId(candidate),
      true,
    );
  }

  private rowId(annotation: DocumentAnnotation): string {
    const existing = this.rowIds.get(annotation);
    if (existing !== undefined) return existing;
    const id = `${annotationId(annotation)}:${this.nextRowId}`;
    this.nextRowId += 1;
    this.rowIds.set(annotation, id);
    return id;
  }

  private restoreFocusedTarget(focus: AnnotationFocusTarget | null): void {
    if (focus === null) return;
    const row = Array.from(
      this.list.querySelectorAll<HTMLElement>('.abyss-annotation-card-row[data-annotation-row-id]'),
    ).find((candidate) => candidate.dataset['annotationRowId'] === focus.rowId);
    if (row === undefined || row.contains(this.root.doc.activeElement)) return;
    const target = row.querySelector<HTMLElement>('.abyss-annotation-card');
    if (target === null) return;
    this.focusCard(target, focus.rowId, true);
  }

  private focusCard(target: HTMLElement | null, rowId: string | null, preventScroll = false): void {
    if (target === null || rowId === null) return;
    target.focus({ preventScroll });
  }

  private activeFocusTarget(): AnnotationFocusTarget | null {
    const activeElement = ownerWindow(this.root).document.activeElement;
    if (activeElement instanceof ownerWindow(this.root).Element) {
      if (activeElement.closest('[data-docked]') !== null) return null;
      if (!this.list.contains(activeElement) && activeElement !== this.root.doc.body) return null;
      const row = activeElement.closest<HTMLElement>('.abyss-annotation-card-row');
      const rowId = row?.dataset['annotationRowId'];
      if (rowId !== undefined) {
        return {
          rowId,
        };
      }
    }
    return this.focusedTarget;
  }

  private dataState(): Extract<AnnotationPanelState, 'empty' | 'content' | 'filtered-empty'> {
    if (this.annotations.length === 0) return 'empty';
    return this.filtered.length === 0 ? 'filtered-empty' : 'content';
  }

  private renderState(): void {
    setAttributeIfChanged(this.root, 'data-annotation-state', this.state);
    const hasControls = this.state === 'content' || this.state === 'filtered-empty';
    setHiddenIfChanged(this.controls, false);
    setHiddenIfChanged(this.footer, !hasControls || this.displayColors.length === 0);
    setHiddenIfChanged(this.query, false);
    setHiddenIfChanged(this.list, this.state !== 'content');
    setHiddenIfChanged(
      this.status,
      this.state === 'content' || (this.state === 'loading' && !this.loadingVisible),
    );
    setAttributeIfChanged(this.status, 'role', null);
    if (this.status.hasChildNodes()) this.status.replaceChildren();
    if (this.state === 'content') return;
    this.status.setAttribute('role', 'status');
    if (this.state === 'loading') {
      if (!this.loadingVisible) return;
      const spinner = ownerWindow(this.root).createSpan();
      spinner.className = 'abyss-annotations-spinner';
      spinner.dataset['annotationsSpinner'] = '';
      spinner.setAttribute('aria-label', 'Loading annotations');
      setIcon(spinner, 'loader-circle');
      this.status.append(spinner);
      return;
    }
    const copy: Readonly<Record<Exclude<AnnotationPanelState, 'content' | 'loading'>, string>> = {
      empty: 'No annotations',
      'filtered-empty': 'No matching annotations',
      unavailable: "Couldn't load annotations",
    };
    this.status.append(copy[this.state]);
  }

  private clearLoadingTimer(): void {
    if (this.loadingTimer === null) return;
    ownerWindow(this.root).clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
  }

  private clearResolutionFeedback(): void {
    setHiddenIfChanged(this.contextStatus, true);
    setAttributeIfChanged(this.contextStatus, 'role', null);
    if (this.contextStatus.hasChildNodes()) this.contextStatus.replaceChildren();
  }

  private resetFocusTracking(): void {
    this.focusedTarget = null;
  }

  private colorFacetAccessibleLabel(facet: AnnotationColorFacet): string {
    const peers = this.displayColors.filter(
      (candidate) => normalize(candidate.meaning) === normalize(facet.meaning),
    );
    const count = `${facet.count} ${facet.count === 1 ? 'annotation' : 'annotations'}`;
    if (facet.meaning.length === 0) {
      const configuredName = colorSetting(facet.color, this.options.colorNames);
      if (configuredName !== null) return `${configuredName}, ${count}`;
      const label = peers.length === 1 ? 'Color' : `Color ${String(peers.indexOf(facet) + 1)}`;
      return `${label}, ${count}`;
    }
    if (peers.length === 1) return `${facet.meaning}, ${count}`;
    const configuredName = colorSetting(facet.color, this.options.colorNames);
    const configuredNameIsUnique =
      configuredName !== null &&
      peers.filter(
        (candidate) =>
          normalize(colorSetting(candidate.color, this.options.colorNames) ?? '') ===
          normalize(configuredName),
      ).length === 1;
    const qualifier =
      configuredNameIsUnique && normalize(configuredName) !== normalize(facet.meaning)
        ? configuredName
        : `Color ${String(peers.indexOf(facet) + 1)} of ${String(peers.length)}`;
    return `${facet.meaning}, ${qualifier}, ${count}`;
  }
}

function sameArea(a: DocumentAnnotation['anchor'], b: DocumentAnnotation['anchor']): boolean {
  if (a === b) return true;
  if (a.kind !== 'fixed-page' || b.kind !== 'fixed-page' || a.pageIndex !== b.pageIndex)
    return false;
  if (a.geometry.kind !== 'rectangle' || b.geometry.kind !== 'rectangle') return false;
  const left = a.geometry.rectangle;
  const right = b.geometry.rectangle;
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function sameCardPreview(current: DocumentAnnotation, next: DocumentAnnotation): boolean {
  if (next.type === 'ink') return current.anchor === next.anchor;
  return next.type !== 'area' || sameArea(current.anchor, next.anchor);
}

function sameCardContent(
  current: DocumentAnnotation | undefined,
  next: DocumentAnnotation,
): boolean {
  return (
    current === next ||
    (current !== undefined &&
      annotationPage(current) === annotationPage(next) &&
      current.type === next.type &&
      sameCardPreview(current, next) &&
      current.externalType === next.externalType &&
      current.color === next.color &&
      nonEmpty(current.selectedText) === nonEmpty(next.selectedText) &&
      nonEmpty(current.comment) === nonEmpty(next.comment))
  );
}

function setAttributeIfChanged(element: HTMLElement, name: string, value: string | null): void {
  if (element.getAttribute(name) === value) return;
  if (value === null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

function setHiddenIfChanged(element: HTMLElement, hidden: boolean): void {
  if (element.hidden !== hidden) element.hidden = hidden;
}

function sameColorFacetPresentation(
  current: readonly AnnotationColorFacetPresentation[],
  next: readonly AnnotationColorFacetPresentation[],
): boolean {
  return (
    current.length === next.length &&
    current.every((facet, index) => {
      const candidate = next[index];
      return (
        facet.color === candidate?.color &&
        facet.meaning === candidate.meaning &&
        facet.count === candidate.count &&
        facet.accessibleLabel === candidate.accessibleLabel
      );
    })
  );
}

// The PDF object array reflects insertion order. Derive visual order only for
// the list, retaining the original projection keys for editing and motion.
function readingOrder<T>(items: readonly T[], get: (item: T) => DocumentAnnotation): T[] {
  return items
    .map((item) => ({ item, ...cardPositionOnPage(get(item)) }))
    .sort((a, b) => {
      if (a.page !== b.page) return a.page - b.page;
      if (a.y !== b.y) return a.y - b.y;
      return a.x - b.x;
    })
    .map((entry) => entry.item);
}

function cardPositionOnPage({ anchor }: DocumentAnnotation): {
  page: number;
  x: number;
  y: number;
} {
  if (anchor.kind !== 'fixed-page') return { page: 0, x: 0, y: 0 };
  const { geometry, pageIndex: page } = anchor;
  if (geometry.kind === 'point') return { page, ...geometry.point };
  if (geometry.kind === 'rectangle')
    return { page, x: geometry.rectangle.x, y: geometry.rectangle.y };
  if (geometry.kind === 'quadrilaterals') return { page, ...firstTextLine(geometry) };
  let x = Infinity;
  let y = Infinity;
  for (const path of geometry.paths)
    for (const point of path) {
      x = Math.min(x, point.x);
      y = Math.min(y, point.y);
    }
  return { page, x, y };
}

function firstTextLine(
  geometry: Extract<AnnotationGeometry, { kind: 'quadrilaterals' }>,
): AnnotationPoint {
  let x = Infinity;
  let y = Infinity;
  for (const { topLeft, topRight } of geometry.quadrilaterals) {
    const top = Math.min(topLeft.y, topRight.y);
    if (top > y) continue;
    x = Math.min(top === y ? x : Infinity, topLeft.x, topRight.x);
    y = top;
  }
  return { x, y };
}

function singleRemovedRow(
  previous: readonly AnnotationProjectionRow[],
  incoming: readonly AnnotationProjectionRow[],
): AnnotationProjectionRow | undefined {
  if (previous.length !== incoming.length + 1) return undefined;
  const index = previous.findIndex((row, i) => row !== incoming[i]);
  for (let i = index; i < incoming.length; i++)
    if (previous[i + 1] !== incoming[i]) return undefined;
  return previous[index];
}

function sameProjectionRows(
  current: readonly AnnotationProjectionRow[] | null,
  next: readonly AnnotationProjectionRow[],
): boolean {
  return (
    current?.length === next.length &&
    current.every((row, index) => {
      const candidate = next[index];
      return (
        row.key === candidate?.key &&
        row.annotation === candidate.annotation &&
        row.nativeId === candidate.nativeId &&
        row.runtimeId === candidate.runtimeId &&
        row.provisionalId === candidate.provisionalId &&
        row.writable === candidate.writable
      );
    })
  );
}

function collectColorFacets(
  annotations: readonly DocumentAnnotation[],
  selectedColors: ReadonlySet<string>,
  meanings: Readonly<Record<string, string>> | undefined,
  names: Readonly<Record<string, string>> | undefined,
): readonly AnnotationColorFacet[] {
  const order = new Map(Object.keys(names ?? {}).map((hex, index) => [normalize(hex), index]));
  const rank = (hex: string): number => order.get(normalize(hex)) ?? order.size;
  const counts = new Map<string, number>();
  for (const annotation of annotations) {
    const color = nonEmpty(annotation.color);
    if (color !== null) counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  for (const selectedColor of selectedColors) retainSelectedColor(counts, selectedColor);
  return Array.from(counts, ([color, count]) => ({
    color,
    count,
    meaning: colorMeaning(color, meanings),
  })).sort((left, right) => {
    const delta = rank(left.color) - rank(right.color);
    return delta === 0 ? left.color.localeCompare(right.color) : delta;
  });
}

function retainSelectedColor(counts: Map<string, number>, selectedColor: string): void {
  const display = nonEmpty(selectedColor);
  if (display === null) return;
  const retained = Array.from(counts.keys()).some(
    (candidate) => normalize(candidate) === normalize(display),
  );
  if (!retained) counts.set(display, 0);
}

function createColorFacetControls(owner: ReaderOwnerWindow): {
  readonly colors: HTMLElement;
  readonly rows: HTMLElement;
  readonly search: HTMLInputElement;
} {
  const colors = owner.createEl('section');
  colors.className = 'abyss-annotation-colors';
  colors.dataset['section'] = 'colors';
  colors.setAttribute('aria-label', 'Annotation colors');
  const search = owner.createEl('input');
  configureTextSearchInput(search);
  search.placeholder = 'Filter colors';
  search.setAttribute('aria-label', 'Filter annotation colors');
  search.dataset['annotationColorSearch'] = '';
  search.hidden = true;
  const rows = owner.createDiv();
  rows.className = 'abyss-annotation-color-rows';
  rows.setAttribute('role', 'group');
  rows.setAttribute('aria-label', 'Filter by annotation color');
  colors.append(search, rows);
  return { colors, rows, search };
}

function createStatus(owner: ReaderOwnerWindow): HTMLElement {
  const status = owner.createDiv();
  status.className = 'abyss-reader-sidebar-empty abyss-annotations-status';
  status.setAttribute('aria-live', 'polite');
  status.dataset['annotationsStatus'] = '';
  return status;
}

function createContextStatus(owner: ReaderOwnerWindow): HTMLElement {
  const status = owner.createDiv();
  status.className = 'abyss-annotations-context-status';
  status.dataset['annotationsContextStatus'] = '';
  status.hidden = true;
  return status;
}

function createScrollHost(
  owner: ReaderOwnerWindow,
  status: HTMLElement,
  list: HTMLElement,
): HTMLElement {
  const scrollHost = owner.createDiv();
  scrollHost.className = 'abyss-annotations-scroll-host';
  scrollHost.dataset['annotationScrollHost'] = '';
  scrollHost.append(status, list);
  return scrollHost;
}

function cardPosition(card: HTMLElement): { readonly x: number; readonly y: number } | undefined {
  const { bottom, left } = card.getBoundingClientRect();
  if (!Number.isFinite(left) || !Number.isFinite(bottom) || (left === 0 && bottom === 0))
    return undefined;
  return { x: left, y: bottom };
}

function annotationId(annotation: DocumentAnnotation): string {
  return annotation.identity.kind === 'stable'
    ? annotation.identity.id
    : annotation.identity.fingerprint;
}

function annotationPage(annotation: DocumentAnnotation): number {
  return annotation.anchor.kind === 'fixed-page' ? annotation.anchor.pageIndex : 0;
}

function annotationMeaning(
  annotation: DocumentAnnotation,
  meanings: Readonly<Record<string, string>> | undefined,
): string {
  const color = nonEmpty(annotation.color);
  const configured = color === null ? null : colorSetting(color, meanings);
  if (configured !== null) return configured;
  return annotationTypeLabel(annotation);
}

function inkPreview(header: HTMLElement, annotation: DocumentAnnotation): SVGSVGElement | null {
  const { anchor } = annotation;
  if (anchor.kind !== 'fixed-page' || anchor.geometry.kind !== 'ink') return null;
  const paths = anchor.geometry.paths
    .slice(0, 32)
    .filter((path) => path.length > 0)
    .map((path) => {
      const stride = Math.ceil(path.length / 128);
      return path.filter((_, index) => index % stride === 0 || index === path.length - 1);
    });
  const points = paths.flat();
  if (points.length === 0) return null;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const width = Math.max(1, Math.max(...xs) - left);
  const height = Math.max(1, Math.max(...ys) - top);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = header.doc.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'abyss-annotation-ink');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', [left, top, width, height].join(' '));
  svg.style.color = annotation.color ?? 'var(--text-muted)';
  const line = header.doc.createElementNS(ns, 'path');
  line.setAttribute(
    'd',
    paths.map((path) => `M${path.map(({ x, y }) => [x, y].join(' ')).join('L')}`).join(''),
  );
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(line);
  return svg;
}

function colorMeaning(
  color: string,
  meanings: Readonly<Record<string, string>> | undefined,
): string {
  return colorSetting(color, meanings) ?? '';
}

function colorSetting(
  color: string,
  settings: Readonly<Record<string, string>> | undefined,
): string | null {
  if (settings === undefined) return null;
  const direct = settings[normalize(color)];
  if (typeof direct === 'string') return nonEmpty(direct);
  const match = Object.entries(settings).find(
    ([candidate]) => normalize(candidate) === normalize(color),
  );
  return nonEmpty(match?.[1]);
}

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function annotationResolutionError(kind: 'ambiguous' | 'unresolved', path: string): string {
  return kind === 'ambiguous'
    ? `The link in ${path} matches more than one annotation.`
    : `The linked annotation in ${path} could not be found.`;
}

export function annotationLocation(annotation: DocumentAnnotation): DocumentLocation | null {
  if (annotation.anchor.kind !== 'fixed-page') return annotation.anchor.location ?? null;
  const { geometry } = annotation.anchor;
  if (geometry.kind === 'point')
    return {
      coordinateSpace: 'page-points-top-left',
      pageIndex: annotation.anchor.pageIndex,
      ...geometry.point,
    };
  if (geometry.kind === 'rectangle')
    return {
      coordinateSpace: 'page-points-top-left',
      pageIndex: annotation.anchor.pageIndex,
      x: geometry.rectangle.x,
      y: geometry.rectangle.y,
    };
  if (geometry.kind === 'quadrilaterals')
    return {
      coordinateSpace: 'page-points-top-left',
      pageIndex: annotation.anchor.pageIndex,
      ...geometry.quadrilaterals[0]?.topLeft,
    };
  return {
    coordinateSpace: 'page-points-top-left',
    pageIndex: annotation.anchor.pageIndex,
    ...geometry.paths[0]?.[0],
  };
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase();
}
