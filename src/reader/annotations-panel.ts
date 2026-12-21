import { setIcon, type Menu } from 'obsidian';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { isMarkupTool } from '../document-core/annotations.js';
import type { DocumentLocation } from '../document-core/document.js';
import { maximizeReaderCounter, recordReaderPerformanceSample } from '../reader-performance.js';
import { ANNOTATION_TOOLS } from '../settings.js';
import { AnnotationMotion } from './annotation-motion.js';
import type { AnnotationProjectionRow } from './annotation-projection.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { ownerWindow, type ReaderOwnerWindow } from './owner-dom.js';
import { LongPressMenuGesture, ReaderMenus } from './reader-menus.js';
import { RovingButtons } from './roving-buttons.js';
import {
  bindPanelFilter,
  configureTextSearchInput,
  createPanelSearch,
} from './text-editing-guard.js';

const MAX_CARDS = 48;
const MAX_COLOR_FACETS = 16;
const ESTIMATED_CARD_HEIGHT = 112;
const SCROLL_OVERSCAN = 10;
const HEIGHT_EPSILON = 0.5;
const LOADING_SPINNER_DELAY_MS = 250;

type AnnotationPanelState = 'loading' | 'empty' | 'content' | 'filtered-empty' | 'unavailable';

interface AnnotationColorFacetPresentation extends AnnotationColorFacet {
  readonly accessibleLabel: string;
  readonly pressed: boolean;
}

interface AnnotationFocusTarget {
  readonly rowId: string;
}

interface AnnotationVisualAnchor {
  readonly rowId: string;
  top: number;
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
  readonly onCopy?: (annotation: DocumentAnnotation, kind: 'quote' | 'link') => void;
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
  private projectionRows: readonly AnnotationProjectionRow[] | null = null;
  private readonly provisionalRowIds = new Set<string>();
  private filtered: readonly DocumentAnnotation[] = [];
  private filter: AnnotationPanelFilter = { query: '', colors: new Set() };
  private currentPage = 0;
  private state: AnnotationPanelState = 'loading';
  private loadingVisible = false;
  private loadingTimer: number | null = null;
  private selectedRowId: string | null = null;
  private rovingRowId: string | null = null;
  private windowStart = 0;
  private estimatedCardHeight = ESTIMATED_CARD_HEIGHT;
  private offsets: number[] = [0];
  private readonly measuredHeights = new Map<string, number>();
  private readonly cardButtons = new Map<string, HTMLButtonElement>();
  private readonly cardEditButtons = new Map<string, HTMLButtonElement>();
  private readonly cardRows = new Map<string, HTMLElement>();
  private readonly cardAnnotations = new WeakMap<HTMLButtonElement, DocumentAnnotation>();
  private readonly writableRows = new Map<string, boolean>();
  private readonly gapSpacer: HTMLElement;
  private editingId: string | null = null;
  private readonly topSpacer: HTMLElement;
  private readonly bottomSpacer: HTMLElement;
  private rowIds = new WeakMap<DocumentAnnotation, string>();
  private nativeIds = new WeakMap<DocumentAnnotation, string>();
  private nextRowId = 0;
  private measurementFrame: number | null = null;
  private estimateCalibrated = false;
  private focusedTarget: AnnotationFocusTarget | null = null;
  private lastFocusedVisualAnchor: AnnotationVisualAnchor | null = null;
  private destroyed = false;
  private readonly onScroll = (): void => {
    if (this.destroyed || !this.updateWindowFromScroll()) return;
    this.motion.cancel();
    this.render();
  };
  private readonly onResize = (): void => {
    if (!this.destroyed) this.invalidateMeasurements(true);
  };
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
      this.lastFocusedVisualAnchor = null;
      return;
    }
    if (row === null) {
      this.focusedTarget = null;
      return;
    }
    const rowId = row.dataset['annotationRowId'];
    if (rowId !== undefined) this.setRovingRow(rowId);
    this.focusedTarget = rowId === undefined ? null : { rowId };
    this.lastFocusedVisualAnchor = this.visualAnchorFor(row, rowId);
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
    this.gapSpacer = createVirtualSpacer(owner, 'gap');
    [this.topSpacer, this.bottomSpacer] = createVirtualSpacers(owner);
    this.scrollHost = createScrollHost(owner, this.status, this.list);
    this.footer = owner.createDiv();
    this.footer.className = 'abyss-annotation-footer';
    this.footer.dataset['annotationFooter'] = '';
    this.footer.append(this.colors);
    this.mount(host);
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
      this.resetVirtualScroll();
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
    this.scrollHost.removeEventListener('scroll', this.onScroll);
    ownerWindow(this.root).removeEventListener('resize', this.onResize);
    ownerWindow(this.root).document.removeEventListener('focusin', this.onDocumentFocusIn);
    for (const cleanup of this.filterCleanups.splice(0)) cleanup();
    if (this.measurementFrame !== null) {
      ownerWindow(this.root).cancelAnimationFrame(this.measurementFrame);
      this.measurementFrame = null;
    }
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
    this.scrollHost.addEventListener('scroll', this.onScroll);
    ownerWindow(this.root).addEventListener('resize', this.onResize);
    ownerWindow(this.root).document.addEventListener('focusin', this.onDocumentFocusIn);
    this.filterCleanups.push(bindPanelFilter(this.colorSearch, this.onColorSearchInput));
    this.filterCleanups.push(
      bindPanelFilter(this.query, () => {
        this.filter = { ...this.filter, query: this.query.value };
        this.resetVirtualScroll();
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
    this.projectionRows = null;
    this.markInlineEditor(null);
    this.provisionalRowIds.clear();
    this.writableRows.clear();
    this.selectedRowId = null;
    this.annotations = [...annotations];
    this.rowIds = new WeakMap();
    this.nativeIds = new WeakMap();
    this.nextRowId = 0;
    this.pruneCardBindings(new Set());
    this.cardButtons.clear();
    this.cardEditButtons.clear();
    this.cardRows.clear();
    this.clearMeasurements();
    this.resetVirtualScroll();
    this.renderFacets();
    this.applyFilter();
  }

  setProjectedAnnotations(rows: readonly AnnotationProjectionRow[]): void {
    if (this.state === this.dataState() && sameProjectionRows(this.projectionRows, rows)) return;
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
      if (
        row.nativeId === row.runtimeId ||
        (row.provisionalId !== undefined && row.nativeId === row.provisionalId)
      )
        this.provisionalRowIds.add(row.key);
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
    for (const key of this.measuredHeights.keys()) {
      if (!retainedKeys.has(key)) this.measuredHeights.delete(key);
    }
  }

  setFilter(filter: AnnotationPanelFilter): void {
    this.filter = filter;
    this.query.value = filter.query;
    this.resetVirtualScroll();
    this.renderFacets();
    this.applyFilter(true);
  }

  visibleIds(): string[] {
    return this.filtered.slice(this.windowStart, this.windowStart + MAX_CARDS).map(annotationId);
  }

  setCurrentPage(pageIndex: number): void {
    const nextPage = Math.max(0, Math.floor(pageIndex));
    if (this.currentPage === nextPage) return;
    this.currentPage = nextPage;
    const selected = this.filtered.findIndex(
      (annotation) => annotationPage(annotation) === this.currentPage,
    );
    if (
      selected >= 0 &&
      (selected < this.windowStart || selected >= this.windowStart + MAX_CARDS)
    ) {
      this.scrollHost.scrollTop = this.scrollTopForIndex(selected);
      this.windowStart = clampWindowStart(selected - SCROLL_OVERSCAN, this.filtered.length);
    }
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
    this.scrollHost.scrollTop = this.scrollTopForIndex(index);
    this.windowStart = clampWindowStart(index - SCROLL_OVERSCAN, this.filtered.length);
    this.render();
    if (focus) {
      this.focusCard(this.cardButtons.get(rowId) ?? null, rowId);
    }
    return true;
  }

  setResolutionError(kind: 'ambiguous' | 'unresolved', path: string): void {
    this.contextStatus.hidden = false;
    this.contextStatus.setAttribute('role', 'alert');
    this.contextStatus.textContent =
      kind === 'ambiguous'
        ? `The link in ${path} matches more than one annotation.`
        : `The linked annotation in ${path} could not be found.`;
  }

  setInlineEditor(id?: string): void {
    if (this.destroyed || this.editingId === (id ?? null)) return;
    this.markInlineEditor(id ?? null);
    this.applyFilter();
  }

  private markInlineEditor(id: string | null): void {
    this.editingId = id;
    this.root.toggleAttribute('data-inline-editor', id !== null);
  }

  private applyFilter(invalidateMeasurements = false): void {
    const startedAt = ownerWindow(this.root).performance.now();
    if (invalidateMeasurements) {
      this.motion.cancel();
      this.clearMeasurements();
    }
    const query = normalize(this.filter.query.trim());
    const colors = new Set(Array.from(this.filter.colors, normalize));
    this.filtered = this.annotations.filter((annotation) => {
      if (this.editingId !== null && this.rowId(annotation) === this.editingId) return true;
      if (colors.size > 0 && !colors.has(normalize(annotation.color ?? ''))) return false;
      if (query.length === 0) return true;
      return normalize(
        [annotation.selectedText, annotation.comment, annotation.author]
          .filter((value): value is string => typeof value === 'string')
          .join(' '),
      ).includes(query);
    });
    this.rebuildOffsets();
    this.windowStart = clampWindowStart(this.windowStart, this.filtered.length);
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
      this.resetVirtualScroll();
      this.renderFacets();
      this.applyFilter(true);
    });
    return chip;
  }

  // Keep the live textarea mounted across scroll and reprojection, within the card budget.
  private mountedIndices(): number[] {
    const indices = this.filtered
      .slice(this.windowStart, this.windowStart + MAX_CARDS)
      .map((_, i) => this.windowStart + i);
    if (this.editingId === null) return indices;
    const index = this.filtered.findIndex((item) => this.rowId(item) === this.editingId);
    if (index < 0 || indices.includes(index)) return indices;
    if (indices.length === MAX_CARDS) {
      if (this.windowStart + MAX_CARDS === this.filtered.length) indices.shift();
      else indices.pop();
    }
    if (index < this.windowStart) indices.unshift(index);
    else indices.push(index);
    return indices;
  }

  private render(): void {
    const focusedTarget = this.activeFocusTarget();
    const indices = this.mountedIndices();
    this.ensureRovingRow(indices);
    const desired: HTMLElement[] = [];
    const visibleRowIds = new Set<string>();
    let cursor = 0;
    for (const index of indices) {
      const item = this.filtered[index];
      if (item === undefined) continue;
      visibleRowIds.add(this.rowId(item));
      if (cursor === 0 || index > cursor) {
        const spacer = cursor === 0 ? this.topSpacer : this.gapSpacer;
        setStyleIfChanged(spacer, 'height', `${this.offsetAt(index) - this.offsetAt(cursor)}px`);
        desired.push(spacer);
      }
      desired.push(this.card(item, index));
      cursor = index + 1;
    }
    this.pruneCardCache(visibleRowIds);
    if (cursor > 0) {
      setStyleIfChanged(
        this.bottomSpacer,
        'height',
        `${this.offsetAt(this.filtered.length) - this.offsetAt(cursor)}px`,
      );
      desired.push(this.bottomSpacer);
    }
    this.reconcileList(desired);
    this.renderState();
    this.restoreFocusedTarget(focusedTarget);
    maximizeReaderCounter(
      'maxAnnotationCards',
      this.list.querySelectorAll('.abyss-annotation-card').length,
    );
    this.recordPanelDomMaximum();
    this.scheduleMeasurement();
  }

  private reconcileList(desired: readonly HTMLElement[]): void {
    const retained = new Set<Element>(desired);
    let obsolete = this.list.firstElementChild;
    while (obsolete !== null) {
      const next = obsolete.nextElementSibling;
      if (!retained.has(obsolete)) obsolete.remove();
      obsolete = next;
    }
    let cursor = this.list.firstElementChild;
    for (const node of desired) {
      if (cursor === node) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      this.list.insertBefore(node, cursor);
    }
    while (cursor !== null) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }
  }

  private pruneFocusTracking(retainedRowIds: ReadonlySet<string>): void {
    if (this.focusedTarget !== null && !retainedRowIds.has(this.focusedTarget.rowId))
      this.focusedTarget = null;
    if (
      this.lastFocusedVisualAnchor !== null &&
      !retainedRowIds.has(this.lastFocusedVisualAnchor.rowId)
    )
      this.lastFocusedVisualAnchor = null;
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
      this.scheduleMeasurement();
    };
    const observer = new owner.IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting) || thumbnail.image === null) return;
      observer.disconnect();
      load().catch(failed);
    });
    const thumbnail: AreaThumbnail = {
      anchor: annotation.anchor,
      image,
      destroy() {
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
    if (item.anchor.kind !== 'fixed-page') {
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
      item.anchor.kind === 'fixed-page' &&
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
    if (!this.mountedIndices().includes(target)) {
      this.scrollHost.scrollTop = this.scrollTopForIndex(target);
      this.windowStart = clampWindowStart(target - SCROLL_OVERSCAN, this.filtered.length);
    }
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
    this.selectAnnotationState(annotation);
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

  private resetVirtualScroll(): void {
    this.windowStart = 0;
    this.scrollHost.scrollTop = 0;
  }

  private updateWindowFromScroll(): boolean {
    const target = this.indexAtOffset(this.virtualScrollTop()) - SCROLL_OVERSCAN;
    let next = clampWindowStart(target, this.filtered.length);
    const focusedRowId = this.retainedVisualRowId();
    if (focusedRowId !== undefined) {
      const focusedIndex = this.filtered.findIndex(
        (annotation) => this.rowId(annotation) === focusedRowId,
      );
      const distanceBefore = next - focusedIndex;
      const distanceAfter = focusedIndex - (next + MAX_CARDS - 1);
      if (distanceBefore > 0 && distanceBefore <= SCROLL_OVERSCAN) next = focusedIndex;
      else if (distanceAfter > 0 && distanceAfter <= SCROLL_OVERSCAN)
        next = focusedIndex - MAX_CARDS + 1;
    }
    next = clampWindowStart(next, this.filtered.length);
    if (next === this.windowStart) return false;
    this.windowStart = next;
    return true;
  }

  private rowId(annotation: DocumentAnnotation): string {
    const existing = this.rowIds.get(annotation);
    if (existing !== undefined) return existing;
    const id = `${annotationId(annotation)}:${this.nextRowId}`;
    this.nextRowId += 1;
    this.rowIds.set(annotation, id);
    return id;
  }

  private clearMeasurements(): void {
    this.measuredHeights.clear();
    this.estimatedCardHeight = ESTIMATED_CARD_HEIGHT;
    this.estimateCalibrated = false;
  }

  private rebuildOffsets(): void {
    const offsets = new Array<number>(this.filtered.length + 1);
    offsets[0] = 0;
    for (let index = 0; index < this.filtered.length; index += 1) {
      const annotation = this.filtered[index];
      const previous = offsets[index] ?? 0;
      offsets[index + 1] =
        previous +
        (annotation === undefined
          ? this.estimatedCardHeight
          : (this.measuredHeights.get(this.rowId(annotation)) ?? this.estimatedCardHeight));
    }
    this.offsets = offsets;
  }

  private offsetAt(index: number): number {
    return this.offsets[Math.max(0, Math.min(index, this.filtered.length))] ?? 0;
  }

  private indexAtOffset(offset: number): number {
    if (this.filtered.length === 0) return 0;
    if (!Number.isFinite(offset) || offset >= this.offsetAt(this.filtered.length))
      return this.filtered.length - 1;
    let low = 0;
    let high = this.filtered.length;
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2);
      if (this.offsetAt(middle) <= Math.max(0, offset)) low = middle;
      else high = middle - 1;
    }
    return Math.min(low, this.filtered.length - 1);
  }

  private scheduleMeasurement(): void {
    if (this.destroyed || this.measurementFrame !== null || this.filtered.length === 0) return;
    this.measurementFrame = ownerWindow(this.root).requestAnimationFrame(() => {
      this.measurementFrame = null;
      this.measureRenderedRows();
    });
  }

  private measureRenderedRows(): void {
    if (this.destroyed) return;
    const activeTarget = this.activeFocusTarget();
    const virtualScrollTop = this.virtualScrollTop();
    const anchorIndex = this.indexAtOffset(virtualScrollTop);
    const anchorDelta = virtualScrollTop - this.offsetAt(anchorIndex);
    const measurements = this.collectMeasurements();
    let { changed } = measurements;
    const { newlyMeasured } = measurements;
    if (!this.estimateCalibrated && newlyMeasured.length > 0) {
      this.estimatedCardHeight = Math.max(
        ESTIMATED_CARD_HEIGHT,
        newlyMeasured.reduce((sum, height) => sum + height, 0) / newlyMeasured.length,
      );
      this.estimateCalibrated = true;
      changed = true;
    }
    if (!changed) return;
    this.rebuildOffsets();
    this.scrollHost.scrollTop = this.scrollTopForIndex(anchorIndex) + anchorDelta;
    this.windowStart = this.windowStartForAnchor(
      anchorIndex,
      activeTarget?.rowId ?? this.lastFocusedVisualAnchor?.rowId,
    );
    this.render();
  }

  private collectMeasurements(): { readonly changed: boolean; readonly newlyMeasured: number[] } {
    let changed = false;
    const newlyMeasured: number[] = [];
    const cards = Array.from(this.list.querySelectorAll<HTMLElement>('.abyss-annotation-card-row'));
    for (const card of cards) {
      const height = measuredCardHeight(card);
      const rowId = card.dataset['annotationRowId'];
      if (rowId === undefined || height <= 0) continue;
      const previous = this.measuredHeights.get(rowId);
      if (previous === undefined) newlyMeasured.push(height);
      if (previous !== undefined && Math.abs(previous - height) <= HEIGHT_EPSILON) continue;
      this.measuredHeights.set(rowId, height);
      changed = true;
    }
    return { changed, newlyMeasured };
  }

  private invalidateMeasurements(preserveAnchor: boolean): void {
    const focusedTarget = this.activeFocusTarget();
    const virtualScrollTop = this.virtualScrollTop();
    const anchorIndex = this.indexAtOffset(virtualScrollTop);
    const anchor = preserveAnchor ? this.filtered[anchorIndex] : undefined;
    const delta = preserveAnchor ? virtualScrollTop - this.offsetAt(anchorIndex) : 0;
    this.clearMeasurements();
    this.rebuildOffsets();
    if (anchor !== undefined) {
      const index = this.filtered.indexOf(anchor);
      this.scrollHost.scrollTop = this.scrollTopForIndex(Math.max(0, index)) + delta;
      this.windowStart = this.windowStartForAnchor(
        index,
        focusedTarget?.rowId ?? this.lastFocusedVisualAnchor?.rowId,
      );
    }
    this.render();
    this.restoreFocusedTarget(focusedTarget);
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

  private visualAnchorFor(
    row: HTMLElement,
    rowId: string | undefined,
  ): AnnotationVisualAnchor | null {
    if (rowId === undefined) return null;
    const card = row.querySelector<HTMLElement>('.abyss-annotation-card');
    if (card === null) return null;
    const top = card.getBoundingClientRect().top;
    return Number.isFinite(top) ? { rowId, top } : null;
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

  private retainedVisualRowId(): string | undefined {
    return this.activeFocusTarget()?.rowId ?? this.lastFocusedVisualAnchor?.rowId;
  }

  private virtualScrollTop(): number {
    return Math.max(0, this.scrollHost.scrollTop - this.list.offsetTop);
  }

  private scrollTopForIndex(index: number): number {
    return this.list.offsetTop + this.offsetAt(index);
  }

  private windowStartForAnchor(anchorIndex: number, focusedRowId: string | undefined): number {
    let start = clampWindowStart(anchorIndex - SCROLL_OVERSCAN, this.filtered.length);
    if (focusedRowId === undefined) return start;
    const focusedIndex = this.filtered.findIndex(
      (annotation) => this.rowId(annotation) === focusedRowId,
    );
    if (focusedIndex < start) start = focusedIndex;
    if (focusedIndex >= start + MAX_CARDS) start = focusedIndex - MAX_CARDS + 1;
    return clampWindowStart(start, this.filtered.length);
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
    this.lastFocusedVisualAnchor = null;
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

function setStyleIfChanged(element: HTMLElement, name: string, value: string): void {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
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

function createVirtualSpacers(owner: ReaderOwnerWindow): readonly [HTMLElement, HTMLElement] {
  return [createVirtualSpacer(owner, 'top'), createVirtualSpacer(owner, 'bottom')];
}

function createVirtualSpacer(
  owner: ReaderOwnerWindow,
  edge: 'top' | 'bottom' | 'gap',
): HTMLElement {
  const spacer = owner.createDiv();
  spacer.className = 'abyss-annotation-virtual-spacer';
  spacer.dataset['virtualSpacer'] = edge;
  spacer.setAttribute('aria-hidden', 'true');
  return spacer;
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

function measuredCardHeight(card: HTMLElement): number {
  const measuredHeight = card.getBoundingClientRect().height;
  const rectHeight = measuredHeight === 0 ? card.offsetHeight : measuredHeight;
  if (!Number.isFinite(rectHeight) || rectHeight <= 0) return 0;
  const margin = Number.parseFloat(ownerWindow(card).getComputedStyle(card).marginBlockEnd);
  return rectHeight + (Number.isFinite(margin) ? margin : 0);
}

function cardPosition(card: HTMLElement): { readonly x: number; readonly y: number } | undefined {
  const { bottom, left } = card.getBoundingClientRect();
  if (!Number.isFinite(left) || !Number.isFinite(bottom) || (left === 0 && bottom === 0))
    return undefined;
  return { x: left, y: bottom };
}

function clampWindowStart(start: number, length: number): number {
  return Math.max(0, Math.min(Math.floor(start), Math.max(0, length - MAX_CARDS)));
}

function annotationId(annotation: DocumentAnnotation): string {
  return annotation.identity.kind === 'stable'
    ? annotation.identity.id
    : annotation.identity.fingerprint;
}

function isTransferableAnnotation(annotation: DocumentAnnotation): boolean {
  return annotation.identity.kind === 'stable' && annotation.anchor.kind === 'fixed-page';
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

const ANNOTATION_LABELS = {
  highlight: 'Highlight',
  underline: 'Underline',
  ink: 'Ink',
  'text-note': 'Sticky Note',
  'free-text': 'Free text',
  area: 'Area',
  rectangle: 'Rectangle',
  ellipse: 'Ellipse',
  arrow: 'Arrow',
  strikeout: 'Strikethrough',
};

function annotationTypeLabel(annotation: DocumentAnnotation): string {
  if (annotation.type !== 'unsupported') return ANNOTATION_LABELS[annotation.type];
  const externalType = nonEmpty(annotation.externalType);
  return externalType === null || normalize(externalType) === 'unsupported'
    ? 'Annotation'
    : externalType;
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

export function annotationLocation(annotation: DocumentAnnotation): DocumentLocation | null {
  if (annotation.anchor.kind !== 'fixed-page') return null;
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
