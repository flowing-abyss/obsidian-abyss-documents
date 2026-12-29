import { bindViewport, isComposing } from '@ui-sdk/core';
import { setTooltip } from 'obsidian';
import type { AnnotationUpdate, TextSelection } from '../document-core/annotation-interaction.js';
import {
  isConvertibleAnnotationType,
  type ConvertibleAnnotationType,
  type DocumentAnnotation,
} from '../document-core/annotations.js';
import type { AnnotationTargets } from '../document-core/document.js';
import type { AnnotationPaletteEntry } from '../settings.js';
import { createIconButton } from './icon-button.js';
import {
  annotationCaretTokenAtCursor,
  replaceAnnotationSuggestion,
  type AnnotationSuggestion,
  type AnnotationSuggestionProvider,
} from './link-suggestions.js';
import { focusableTarget, ownerWindow } from './owner-dom.js';
import { ReadingSheet } from './reading-sheet.js';
import { RovingButtons } from './roving-buttons.js';
import { SelectionTranslation } from './selection-translation.js';
import {
  composingText,
  isolateTextEditing,
  onCommittedInput,
  replaceFieldValue,
} from './text-editing-guard.js';

export type AnnotationEditorTarget =
  | {
      readonly kind: 'selection';
      readonly translationOnly?: boolean;
      readonly selection: TextSelection;
      readonly styles?: readonly ConvertibleAnnotationType[] | undefined;
    }
  | { readonly kind: 'annotation'; readonly annotation: DocumentAnnotation }
  | { readonly kind: 'multiple'; readonly annotations: readonly DocumentAnnotation[] }
  | { readonly kind: 'readonly'; readonly annotation: DocumentAnnotation };

export interface AnnotationEditorCreation {
  readonly textStyle?: ConvertibleAnnotationType;
  readonly color: string;
  readonly comment: string;
  readonly selection: TextSelection;
}

export type AnnotationEditorUpdate = AnnotationUpdate;

export type AnnotationEditorCloseReason =
  'escape' | 'click-away' | 'focus-away' | 'external' | 'native-edit';

export interface AnnotationEditorCloseContext {
  readonly focusTarget?: HTMLElement | undefined;
}

export interface AnnotationEditorPopoverRequest {
  readonly stickySelection?: TextSelection | undefined;
  readonly focusComment?: boolean | undefined;
  readonly onCopyImage?: ((annotation: DocumentAnnotation) => void) | undefined;
  readonly target: AnnotationEditorTarget;
  readonly palette: readonly AnnotationPaletteEntry[];
  readonly color?: string | undefined;
  readonly position?: { readonly x: number; readonly y: number } | undefined;
  readonly resolveAnchor?: ((target: AnnotationEditorTarget) => DOMRect | null) | undefined;
  readonly onCreate: (
    creation: AnnotationEditorCreation,
  ) =>
    | DocumentAnnotation
    | 'created'
    | 'dismissed'
    | null
    | void
    | Promise<DocumentAnnotation | 'created' | 'dismissed' | null | void>;
  readonly onPreviewUpdate?: ((update: AnnotationEditorUpdate) => void) | undefined;
  readonly onPreviewRevert?: ((update: AnnotationEditorUpdate) => void) | undefined;
  readonly onUpdate: (update: AnnotationEditorUpdate) => boolean | void;
  readonly onSelectionPreview?: ((creation: AnnotationEditorCreation) => void) | undefined;
  readonly onDelete: (annotations: readonly DocumentAnnotation[]) => boolean | void;
  readonly onClose: (
    reason: AnnotationEditorCloseReason,
    context?: AnnotationEditorCloseContext,
  ) => void;
}

export interface AnnotationEditorPopoverOpenOptions {
  readonly dock?: HTMLElement | undefined;
  readonly focusReturnTarget?: HTMLElement | undefined;
  readonly focusReturnTargetOwned?: boolean | undefined;
}

const DEFAULT_COLOR = '#ffd400';
const METADATA_DEBOUNCE_MS = 300;
const POPOVER_EDGE_INSET = 8;
const POPOVER_ANCHOR_GAP = 6;
const UNSAFE_BATCH_REASON = 'These annotations cannot be changed together safely.';
let editorSequence = 0;

interface AnnotationEditorElements {
  readonly actions: HTMLDivElement;
  readonly comment: HTMLTextAreaElement;
  readonly element: HTMLDivElement;
  readonly metadata: HTMLDivElement;
  readonly styles: HTMLDivElement;
  readonly palette: HTMLDivElement;
  readonly readOnly: HTMLDivElement;
  readonly status: HTMLDivElement;
  readonly suggestions: HTMLDivElement;
}

interface AnnotationMetadataElements {
  readonly comment: HTMLTextAreaElement;
  readonly suggestions: HTMLDivElement;
}

interface FixedViewportBounds {
  readonly bottom: number;
  readonly left: number;
  readonly originLeft: number;
  readonly originTop: number;
  readonly right: number;
  readonly top: number;
}

interface AnnotationCreationDraft {
  readonly color: string;
  readonly comment: string;
}

interface AnnotationCreationJob {
  cancelled: boolean;
  deferredCloseContext: AnnotationEditorCloseContext | undefined;
  deferredCloseReason: AnnotationEditorCloseReason | null;
  readonly generation: number;
  readonly request: AnnotationEditorPopoverRequest;
  completed: boolean;
  draft: AnnotationCreationDraft;
  pendingUpdate: AnnotationEditorUpdate | null;
  settlement: Promise<boolean> | null;
}

type SelectionCreationState = 'draft' | 'pending' | 'materialized';

function initiatingSelection(request: AnnotationEditorPopoverRequest): TextSelection | undefined {
  return request.target.kind === 'selection' ? request.target.selection : request.stickySelection;
}
interface AnnotationPopoverPlacement {
  readonly anchor: DOMRect;
  readonly target: AnnotationEditorTarget;
}

export class AnnotationEditorPopover {
  readonly element: HTMLDivElement;

  readonly translation: SelectionTranslation;
  #targets: AnnotationTargets | undefined;
  #reflowHost: HTMLElement | undefined;
  #readingSheet: ReadingSheet | undefined;
  readonly #styles: HTMLDivElement;
  #styleFocus: RovingButtons<ConvertibleAnnotationType> | undefined;
  readonly #paletteElement: HTMLDivElement;
  readonly #metadataElement: HTMLDivElement;
  readonly #commentInput: HTMLTextAreaElement;
  readonly #suggestionsElement: HTMLDivElement;
  readonly #readOnlyElement: HTMLDivElement;
  readonly #statusElement: HTMLDivElement;
  readonly #actionsElement: HTMLDivElement;
  readonly #cleanups: Array<() => void> = [];
  private active: AnnotationEditorPopoverRequest | null = null;
  #activeColor = DEFAULT_COLOR;
  #commentSource = '';
  #committedComment = '';
  #commentDirty = false;
  #metadataTimer: number | null = null;
  #focusAwayTimer: number | null = null;
  private openGeneration = 0;
  #activeFocusReturnTarget: HTMLElement | null = null;
  #placement: AnnotationPopoverPlacement | null = null;
  readonly #pendingCreationUpdates = new Set<AnnotationCreationJob>();
  #previousFocus: HTMLElement | null = null;
  #selectionCreation: AnnotationCreationJob | null = null;
  private selectionCreationState: SelectionCreationState = 'draft';
  #suggestionIndex = -1;
  #suggestionItems: readonly AnnotationSuggestion[] = [];
  #suggestionOrigin: { readonly open: number; readonly query: string } | null = null;
  #colorFocus: RovingButtons<string> | undefined;
  #destroyed = false;
  #anchorFrame: number | null = null;
  readonly #anchorResizeObserver: ResizeObserver | null;
  #dockScroller: HTMLElement | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly linkSuggestions: AnnotationSuggestionProvider | null = null,
    private readonly sourcePath = '',
  ) {
    const elements = createEditorElements(host);
    this.element = elements.element;
    this.translation = new SelectionTranslation(this.element, (skipped) => {
      if (!this.translation.pending || skipped === true) this.closeTranslationOnly();
      if (skipped === true) return;
      if (this.active !== null) this.element.hidden = false;
      this.#placeActive();
    });
    this.#styles = elements.styles;
    this.#paletteElement = elements.palette;
    this.#metadataElement = elements.metadata;
    this.#commentInput = elements.comment;
    this.#suggestionsElement = elements.suggestions;
    this.#readOnlyElement = elements.readOnly;
    this.#statusElement = elements.status;
    this.#actionsElement = elements.actions;
    const Resize = (ownerWindow(host) as Window & { ResizeObserver?: typeof ResizeObserver })
      .ResizeObserver;
    this.#anchorResizeObserver =
      typeof Resize === 'function'
        ? new Resize(() => {
            if (this.element.hasAttribute('data-docked')) this.revealDockedComment();
            else this.#scheduleLivePlacement();
          })
        : null;
    host.append(this.element);
    this.#registerElementListeners();
    this.#registerDocumentListeners();
    this.#registerViewportListeners();
  }

  #registerElementListeners(): void {
    // A PDF editor in another pane can intercept clipboard events on the document.
    for (const type of ['copy', 'cut'] as const)
      this.listen(this.translation.element, type, (event) => {
        event.stopPropagation();
      });
    this.listen(this.element, 'pointerdown', (event) => {
      if (
        this.active?.target.kind === 'selection' &&
        !allowsTextSelection(event.target, ownerWindow(this.host))
      )
        event.preventDefault();
    });
    this.listen(this.element, 'click', (event) => {
      this.handlePrimaryClick(event);
    });
    this.listen(this.element, 'click', (event) => {
      const target = event.target;
      if (!(target instanceof ownerWindow(this.host).Element)) return;
      const option = target.closest<HTMLElement>('[data-suggestion-index]');
      const index = Number(option?.dataset['suggestionIndex']);
      if (Number.isInteger(index)) this.chooseSuggestion(index);
    });
    this.listen(this.element, 'click', (event) => {
      const target = event.target;
      if (!(target instanceof ownerWindow(this.host).Element)) return;
      if (
        target.closest('[data-action="copy-image"]') !== null &&
        this.active?.target.kind === 'annotation'
      )
        this.active.onCopyImage?.(this.active.target.annotation);
      if (target.closest('[data-action="delete-annotation"]') !== null) this.deleteTarget();
      if (target.closest('[data-action="dismiss-selection"]') !== null) this.dismissSelection();
    });
    this.#registerMetadataListeners();
  }

  private handlePrimaryClick(event: MouseEvent): void {
    const target = event.target;
    if (!(target instanceof ownerWindow(this.host).Element)) return;
    const color = target.closest<HTMLElement>('[data-editor-color]')?.dataset['editorColor'];
    if (color === undefined) return;
    const previousColor = this.#activeColor;
    this.#activeColor = color;
    this.updatePressedColor();
    if (this.persistColor(color)) return;
    this.#activeColor = previousColor;
    this.updatePressedColor();
  }

  private persistColor(color: string): boolean {
    const request = this.active;
    if (request?.target.kind === 'selection') {
      this.createSelection(this.metadataComment());
      return true;
    }
    if (request?.target.kind === 'annotation') return this.persistAnnotationColor(request, color);
    if (request?.target.kind === 'multiple')
      return this.persistUpdate(request, { annotations: request.target.annotations, color });
    return false;
  }

  private persistAnnotationColor(request: AnnotationEditorPopoverRequest, color: string): boolean {
    if (request.target.kind !== 'annotation') return false;
    const comment = this.#commentDirty ? this.metadataComment() : undefined;
    const accepted = this.persistUpdate(request, {
      annotations: [request.target.annotation],
      color,
      ...(comment === undefined ? {} : { comment }),
    });
    if (!accepted || comment === undefined) return accepted;
    this.#cancelMetadataTimer();
    this.#commentSource = comment;
    this.#commentDirty = false;
    return true;
  }

  #registerMetadataListeners(): void {
    this.listen(this.#commentInput, 'focus', () => {
      if (this.element.hasAttribute('data-docked')) this.revealDockedComment();
      else if (this.element.dataset['presentation'] === 'sheet') {
        if (this.#reflowHost !== undefined && this.#placement !== null) {
          this.#readingSheet ??= new ReadingSheet(this.#reflowHost, this.#placement.anchor);
          this.#anchorResizeObserver?.observe(this.#reflowHost);
        }
        this.#placeActive();
      }
    });
    this.listen(this.#commentInput, 'compositionstart', () => {
      this.#hideSuggestions();
    });
    this.#cleanups.push(
      onCommittedInput(this.#commentInput, () => {
        if (this.#commentInput.disabled) return;
        const resized = this.#resizeComment();
        if (resized) this.#placeActive();
        this.commentChanged();
        this.#updateSuggestions();
      }),
    );
    this.listen(this.#commentInput, 'select', () => {
      this.#updateSuggestions();
    });
    this.listen(this.#commentInput, 'click', () => {
      this.#updateSuggestions();
    });
    this.listen(this.#commentInput, 'keyup', (event) => {
      if (isCaretMovementKey(event.key)) this.#updateSuggestions();
    });
    this.listen(this.#commentInput, 'keydown', (event) => {
      if (isComposing(event)) return;
      this.handleSuggestionKey(event);
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        this.close('escape', true);
      }
    });
    isolateTextEditing(this.#commentInput);
  }

  #registerDocumentListeners(): void {
    this.listenDocument('keydown', (event) => {
      if (this.active === null || event.key !== 'Escape' || isComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      this.close('escape', true);
    });
    this.listenDocument('pointerdown', (event) => {
      if (this.active === null) return;
      const target = event.target;
      if (target instanceof ownerWindow(this.host).Element && this.element.contains(target)) return;
      if (this.isAnnotationInteractionTarget(target)) return;
      const focusTarget = pointerDismissalFocusTarget(target, ownerWindow(this.host));
      this.close('click-away', false, focusTarget === null ? undefined : { focusTarget });
    });
    this.listenDocument('focusin', (event) => {
      if (this.active === null) return;
      this.#cancelFocusAwayTimer();
      const target = event.target;
      if (target instanceof ownerWindow(this.host).Element && this.element.contains(target)) return;
      if (this.isAnnotationFocusTarget(target)) return;
      this.#focusAwayTimer = ownerWindow(this.host).setTimeout(() => {
        this.#focusAwayTimer = null;
        if (this.active === null) return;
        const focused = this.host.ownerDocument.activeElement;
        if (
          (focused instanceof ownerWindow(this.host).Element && this.element.contains(focused)) ||
          this.isAnnotationFocusTarget(focused)
        )
          return;
        const focusTarget = focusableTarget(focused, ownerWindow(this.host));
        this.close('focus-away', false, focusTarget === null ? undefined : { focusTarget });
      }, 0);
    });
  }

  private revealDockedComment(): void {
    const scroller = this.#dockScroller;
    if (scroller === null || scroller.clientHeight === 0) return;
    const visible = scroller.getBoundingClientRect();
    const visual = visibleViewport(scroller.win);
    const top = Math.max(visible.top, visual.top);
    const bottom = Math.min(visible.bottom, visual.bottom);
    if (bottom <= top) return;
    // A keyboard over an unchanged leaf needs extra scroll range for the last card.
    scroller.style.paddingBottom = bottom < visible.bottom ? `${visible.bottom - bottom}px` : '';
    if (this.element.doc.activeElement !== this.#commentInput) return;
    // scrollIntoView can pan Obsidian's entire workspace during an IME resize.
    const target =
      [this.element.parentElement, this.element].find(
        (item) => item !== null && item.offsetHeight <= bottom - top,
      ) ?? this.#commentInput;
    const box = target.getBoundingClientRect();
    if (box.top < top) scroller.scrollTop += box.top - top;
    else if (box.bottom > bottom) scroller.scrollTop += box.bottom - bottom;
  }

  #registerViewportListeners(): void {
    const owner = ownerWindow(this.host);
    const place = (): void => {
      if (!this.element.hasAttribute('data-docked')) this.#scheduleLivePlacement();
      else this.revealDockedComment();
    };
    owner.addEventListener('resize', place);
    this.#cleanups.push(() => {
      owner.removeEventListener('resize', place);
    });
    if (owner.visualViewport != null && typeof owner.matchMedia === 'function') {
      this.#cleanups.push(bindViewport(this.element, { onChange: place }));
    }
    const scroll = (event: Event): void => {
      if (event.target instanceof owner.Element && this.element.contains(event.target)) return;
      this.#scheduleLivePlacement();
    };
    this.host.ownerDocument.addEventListener('scroll', scroll, true);
    this.#cleanups.push(() => {
      this.host.ownerDocument.removeEventListener('scroll', scroll, true);
    });
  }

  setAnnotationTargets(targets: AnnotationTargets | undefined, reflowHost?: HTMLElement): void {
    this.#targets = targets;
    this.#reflowHost = reflowHost;
  }

  private isAnnotationInteractionTarget(target: EventTarget | null): boolean {
    return (
      target instanceof ownerWindow(this.host).Element &&
      this.host.contains(target) &&
      (this.#targets?.isSelectedEditor(target) === true ||
        target.closest('.abyss-annotation-card, .abyss-annotation-card-edit') !== null)
    );
  }

  private isAnnotationFocusTarget(target: EventTarget | null): boolean {
    if (this.isAnnotationInteractionTarget(target)) return true;
    return (
      this.active?.target.kind !== 'selection' &&
      target instanceof ownerWindow(this.host).Element &&
      this.host.contains(target) &&
      (target.matches('[data-document-viewport]') ||
        this.#targets?.isInactiveLayer(target) === true)
    );
  }

  get isOpen(): boolean {
    return this.active !== null;
  }

  get isFloatingAnnotation(): boolean {
    return this.active?.target.kind === 'annotation' && !this.element.hasAttribute('data-docked');
  }

  get hasPendingChanges(): boolean {
    return (
      this.#commentDirty ||
      (this.#selectionCreation !== null && !this.#selectionCreation.completed) ||
      this.#pendingCreationUpdates.size > 0
    );
  }

  async flushPendingChanges(): Promise<boolean> {
    const creation = this.#selectionCreation;
    if (creation !== null && !creation.completed) {
      if (creation.settlement === null) return false;
      if (!(await creation.settlement)) return false;
      return this.flushPendingChanges();
    }
    if (!this.flushPendingMetadata()) return false;
    return this.retryPendingUpdates();
  }

  retryPendingUpdates(): boolean {
    for (const job of this.#pendingCreationUpdates) {
      const update = job.pendingUpdate;
      if (update === null || job.request.onUpdate(update) !== false) {
        job.pendingUpdate = null;
        this.#pendingCreationUpdates.delete(job);
      }
    }
    return this.#pendingCreationUpdates.size === 0;
  }

  invalidateGeometry(): void {
    this.#scheduleLivePlacement();
  }

  private persistUpdate(
    request: AnnotationEditorPopoverRequest,
    update: AnnotationEditorUpdate,
  ): boolean {
    if (request.onUpdate(update) === false) return false;
    this.removeSupersededCreationFields(update);
    return true;
  }

  private removeSupersededCreationFields(update: AnnotationEditorUpdate): void {
    for (const job of this.#pendingCreationUpdates) {
      const pending = job.pendingUpdate;
      if (pending === null || !updatesOverlap(pending, update)) continue;
      job.pendingUpdate = removeAcceptedFields(pending, update);
      if (job.pendingUpdate === null) this.#pendingCreationUpdates.delete(job);
    }
  }

  open(
    request: AnnotationEditorPopoverRequest,
    options: AnnotationEditorPopoverOpenOptions = {},
  ): boolean {
    if (this.#destroyed)
      throw new DOMException('Annotation editor popover destroyed.', 'InvalidStateError');
    const deferredCloseReason = this.#selectionCreation?.deferredCloseReason;
    if (deferredCloseReason !== null && deferredCloseReason !== undefined) return false;
    if (!this.flushPendingMetadata()) return false;
    if (this.updateTouchRange(request)) return true;
    this.#stopLiveAnchor();
    const focusReturnTarget = this.#focusReturnTargetForOpen(
      options.focusReturnTarget,
      options.focusReturnTargetOwned === true,
    );
    this.openGeneration += 1;
    this.#cancelFocusAwayTimer();
    this.active = request;
    this.#activeFocusReturnTarget = focusReturnTarget;
    this.#cancelMetadataTimer();
    this.#commentDirty = false;
    this.#selectionCreation = null;
    this.selectionCreationState = request.target.kind === 'selection' ? 'draft' : 'materialized';
    this.moveEditor(options.dock);
    this.#populateMetadata(singleAnnotation(request.target));
    this.render(request);
    this.translation.select(initiatingSelection(request));
    this.element.hidden = this.element.hasAttribute('data-translation-only');
    const anchor = initialAnchor(request);
    this.#placement = { anchor, target: request.target };
    this.#applyViewportConstraints();
    this.#resizeComment();
    this.#place(anchor, request.target);
    this.#observeLiveAnchor(request);
    if (request.focusComment === true) this.focusComment(request.target);
    return true;
  }

  // The WebView emits many selection changes while a native handle moves.
  // Keep the controls mounted but bind the next action to the latest range.
  private updateTouchRange(request: AnnotationEditorPopoverRequest): boolean {
    const current = this.active;
    if (
      current?.target.kind !== 'selection' ||
      current.target.selection.adjustable !== true ||
      request.target.kind !== 'selection' ||
      request.target.selection.adjustable !== true ||
      this.selectionCreationState !== 'draft' ||
      request.palette !== current.palette ||
      request.color !== current.color ||
      request.target.styles !== current.target.styles
    )
      return false;
    this.active = request;
    this.#cancelFocusAwayTimer();
    this.translation.select(request.target.selection);
    this.element.hidden = request.target.translationOnly === true;
    this.#placement = { anchor: initialAnchor(request), target: request.target };
    this.#placeActive();
    return true;
  }

  private focusComment(target: AnnotationEditorTarget): void {
    if (target.kind !== 'annotation' || this.#commentInput.disabled) return;
    const end = this.#commentInput.value.length;
    this.#commentInput.setSelectionRange(end, end);
    this.#commentInput.focus({ preventScroll: true });
  }

  close(
    reason: AnnotationEditorCloseReason = 'external',
    restoreFocus = false,
    context?: AnnotationEditorCloseContext,
  ): boolean {
    const request = this.active;
    if (request === null) return true;
    if (!this.flushPendingMetadata()) return false;
    if (this.#deferPendingSelectionClose(request, reason, restoreFocus, context)) return true;
    this.#cancelPendingSelectionCreation(request);
    this.#cancelFocusAwayTimer();
    this.openGeneration += 1;
    this.translation.clear();
    this.active = null;
    this.#stopLiveAnchor();
    this.#selectionCreation = null;
    this.#placement = null;
    this.element.hidden = true;
    this.moveEditor();
    const restoredFocus = restoreFocus ? this.restoreFocus() : null;
    this.#releaseRange(request.target);
    this.#activeFocusReturnTarget = null;
    this.#previousFocus = null;
    notifyAnnotationEditorClose(request, reason, closeContext(context, restoredFocus));
    return true;
  }

  #releaseRange(target: AnnotationEditorTarget): void {
    if (
      target.kind === 'selection' &&
      target.translationOnly !== true &&
      this.selectionCreationState === 'draft'
    )
      this.host.ownerDocument.getSelection()?.removeAllRanges();
  }

  closeTranslationOnly(): void {
    const target = this.active?.target;
    if (target?.kind === 'selection' && target.translationOnly === true) this.close();
  }

  updateTarget(target: AnnotationEditorTarget): boolean {
    const request = this.active;
    if (request === null) return false;
    if (request.target.kind === 'selection' && target.kind === 'annotation') {
      const job =
        this.#selectionCreation ??
        this.makeCreationJob(request, this.metadataComment(), this.openGeneration);
      this.#finishSelectionCreation(job, target.annotation);
      return true;
    }
    if (!this.flushPendingMetadata()) return false;
    const next = { ...request, target };
    this.active = next;
    if (this.#placement !== null) this.#placement = { ...this.#placement, target };
    this.#selectionCreation = null;
    this.selectionCreationState = target.kind === 'selection' ? 'draft' : 'materialized';
    this.#commentDirty = false;
    this.#populateMetadata(singleAnnotation(target));
    this.render(next);
    this.#applyViewportConstraints();
    this.#resizeComment();
    this.#placeActive();
    return true;
  }

  destroy(): boolean {
    if (this.#destroyed) return true;
    if (!this.flushPendingMetadata()) return false;
    this.#destroyed = true;
    this.#styleFocus?.unload();
    this.#colorFocus?.unload();
    this.openGeneration += 1;
    this.#cancelMetadataTimer();
    this.#cancelFocusAwayTimer();
    this.translation.clear();
    this.active = null;
    this.#activeFocusReturnTarget = null;
    this.#stopLiveAnchor();
    this.#selectionCreation = null;
    this.#placement = null;
    this.#dockScroller?.style.removeProperty('padding-bottom');
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
    this.element.remove();
    return true;
  }

  private render(request: AnnotationEditorPopoverRequest): void {
    const annotation = singleAnnotation(request.target);
    const color = targetColor(request, annotation);
    this.#activeColor = color;
    this.#renderPalette(request.palette, color, request.target.kind === 'multiple');
    this.#renderStyles(request.target);
    this.#renderTargetState(request.target);
    this.#hideSuggestions();
    this.#renderActions(request.target);
  }

  #populateMetadata(annotation: DocumentAnnotation | null): void {
    this.#commentSource = annotation?.comment ?? '';
    replaceFieldValue(this.#commentInput, this.#commentSource);
  }

  #resizeComment(): boolean {
    const previous = this.#commentInput.style.getPropertyValue('--abyss-annotation-comment-height');
    this.#commentInput.setCssProps({ '--abyss-annotation-comment-height': 'auto' });
    const next = `${String(this.#commentInput.scrollHeight)}px`;
    this.#commentInput.setCssProps({
      '--abyss-annotation-comment-height': next,
    });
    return previous !== next;
  }

  private focusedStyle(): string | null {
    const focused = this.#styles.doc.activeElement;
    return focused !== null && this.#styles.contains(focused)
      ? focused.getAttribute('data-text-style')
      : null;
  }

  private restoreStyleFocus(
    controls: Map<ConvertibleAnnotationType, HTMLButtonElement>,
    restore: string | null,
  ): void {
    for (const [style, button] of controls)
      if (restore === style) button.focus({ preventScroll: true });
  }

  #renderStyles(target: AnnotationEditorTarget): void {
    const restore = this.focusedStyle();
    this.#styleFocus?.unload();
    this.#styles.replaceChildren();
    if (target.kind !== 'annotation' && target.kind !== 'selection') return;
    const type = targetStyle(target);
    if (!isConvertibleAnnotationType(type)) return;
    const controls = new Map<ConvertibleAnnotationType, HTMLButtonElement>();
    for (const [style, icon, label] of [
      ['highlight', 'highlighter', 'Highlight'],
      ['underline', 'underline', 'Underline'],
      ['strikeout', 'strikethrough', 'Strikethrough'],
    ] as const) {
      if (!canChooseStyle(target, style)) continue;
      const button = createIconButton(this.#styles, { icon, label });
      button.dataset['textStyle'] = style;
      controls.set(style, button);
    }
    if (controls.size < 2) {
      this.#styles.replaceChildren();
      return;
    }
    const group = (this.#styleFocus = new RovingButtons(this.#styles, controls, 'filters'));
    const select = (style: ConvertibleAnnotationType): void => {
      group.select(style);
      for (const [key, button] of controls)
        button.setAttribute('aria-pressed', String(key === style));
    };
    select(type);
    this.restoreStyleFocus(controls, restore);
    for (const [style, button] of controls)
      group.registerDomEvent(button, 'click', () => {
        if (this.active === null) return;
        if (target.kind === 'selection') {
          if (this.selectionCreationState !== 'draft') return;
          select(style);
          this.createSelection(this.metadataComment(), style);
          return;
        }
        if (button.getAttribute('aria-pressed') === 'true') return;
        if (!this.flushPendingMetadata()) return;
        if (this.persistUpdate(this.active, { annotations: [target.annotation], textStyle: style }))
          select(style);
      });
  }

  #renderTargetState(target: AnnotationEditorTarget): void {
    const readOnly = target.kind === 'readonly';
    const multiple = target.kind === 'multiple';
    const commentUnavailable =
      target.kind === 'annotation' && !target.annotation.capabilities.comment.available;
    this.#setEditingControls(target, readOnly || multiple || commentUnavailable);
    this.#readOnlyElement.hidden =
      !readOnly && !(commentUnavailable && target.annotation.comment.length > 0);
    this.#readOnlyElement.replaceChildren();
    this.#statusElement.hidden = !multiple && !readOnly;
    this.#statusElement.textContent = targetStatus(target);
    delete this.#statusElement.dataset['batchUnavailable'];
    if (multiple) this.#statusElement.dataset['batchUnavailable'] = '';
    if (readOnly || commentUnavailable) this.renderReadOnly(target.annotation);
  }

  #setEditingControls(target: AnnotationEditorTarget, hideComment: boolean): void {
    const translationOnly = target.kind === 'selection' && target.translationOnly === true;
    this.element.toggleAttribute('data-translation-only', translationOnly);
    this.#paletteElement.hidden = target.kind === 'readonly' || translationOnly;
    this.#metadataElement.hidden = hideComment || translationOnly;
    this.#commentInput.disabled = this.#metadataElement.hidden;
    this.element.setAttribute(
      'aria-label',
      translationOnly ? 'Translation' : targetDialogLabel(target),
    );
  }

  #renderPalette(
    palette: readonly AnnotationPaletteEntry[],
    activeColor: string,
    disableBatch: boolean,
  ): void {
    this.#colorFocus?.unload();
    this.#colorFocus = undefined;
    this.#paletteElement.replaceChildren();
    const buttons = new Map<string, HTMLButtonElement>();
    for (const entry of palette) {
      if (buttons.has(entry.color)) continue;
      const button = ownerWindow(this.host).createEl('button');
      button.type = 'button';
      button.className = 'abyss-annotation-editor-swatch';
      button.dataset['editorColor'] = entry.color;
      button.dataset['shape'] = 'square';
      button.style.setProperty('--abyss-annotation-swatch-color', entry.color);
      const label = semanticColorLabel(entry);
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', String(entry.color === activeColor));
      if (disableBatch) this.disableBatchAction(button);
      this.#paletteElement.append(button);
      if (!button.disabled) buttons.set(entry.color, button);
    }
    if (buttons.size === 0) return;
    this.#colorFocus = new RovingButtons(this.#paletteElement, buttons, 'palette');
    if (buttons.has(activeColor)) this.#colorFocus.select(activeColor);
  }

  private updatePressedColor(): void {
    this.#colorFocus?.select(this.#activeColor);
    this.#paletteElement
      .querySelectorAll<HTMLButtonElement>('[data-editor-color]')
      .forEach((button) => {
        button.setAttribute(
          'aria-pressed',
          String(button.dataset['editorColor'] === this.#activeColor),
        );
      });
  }

  private createSelection(comment: string, textStyle?: ConvertibleAnnotationType): void {
    const request = this.active;
    if (request?.target.kind !== 'selection') return;
    if (this.selectionCreationState !== 'draft') {
      if (this.#selectionCreation?.request === request)
        this.#selectionCreation.draft = this.#captureCreationDraft(comment);
      return;
    }
    const generation = this.openGeneration;
    const style = textStyle ?? selectionStyle(request.target.selection);
    const job = this.makeCreationJob(request, comment, generation);
    this.#selectionCreation = job;
    this.selectionCreationState = 'pending';
    for (const button of Array.from(this.#styles.children))
      button.setAttribute('aria-disabled', 'true');
    try {
      const result = request.onCreate({
        ...(style === undefined ? {} : { textStyle: style }),
        color: this.#activeColor,
        comment,
        selection: request.target.selection,
      });
      job.settlement = Promise.resolve(result)
        .then((annotation) => {
          if (job.cancelled) return false;
          if (annotation === 'dismissed') {
            if (generation === this.openGeneration && this.active === request) {
              this.selectionCreationState = 'draft';
              this.#renderStyles(request.target);
            }
            return false;
          }
          if (annotation !== 'created' && annotation !== null && annotation !== undefined) {
            this.#finishSelectionCreation(job, annotation);
            return true;
          }
          return false;
        })
        .catch((cause: unknown) => {
          if (!job.cancelled && generation === this.openGeneration && this.active === request) {
            this.selectionCreationState = 'draft';
            this.#renderStyles(request.target);
            console.error('[abyss-documents] Could not create selection annotation', { cause });
          }
          return false;
        })
        .finally(() => {
          this.#finishDeferredSelectionClose(job);
        });
    } catch (cause) {
      this.selectionCreationState = 'draft';
      this.#renderStyles(request.target);
      this.#selectionCreation = null;
      throw cause;
    }
  }

  private makeCreationJob(
    request: AnnotationEditorPopoverRequest,
    comment: string,
    generation: number,
  ): AnnotationCreationJob {
    return {
      cancelled: false,
      deferredCloseContext: undefined,
      completed: false,
      deferredCloseReason: null,
      draft: this.#captureCreationDraft(comment),
      generation,
      pendingUpdate: null,
      request,
      settlement: null,
    };
  }

  #captureCreationDraft(comment: string): AnnotationCreationDraft {
    return {
      color: this.#activeColor,
      comment,
    };
  }

  #finishSelectionCreation(job: AnnotationCreationJob, annotation: DocumentAnnotation): void {
    if (job.cancelled || job.completed) return;
    job.completed = true;
    const { draft, request } = job;
    if (job.generation !== this.openGeneration || this.active !== request) {
      this.#persistCreatedDraft(job, annotation);
      return;
    }
    const next = { ...request, target: { annotation, kind: 'annotation' as const } };
    this.active = next;
    if (this.#placement !== null) this.#placement = { ...this.#placement, target: next.target };
    this.#selectionCreation = null;
    this.selectionCreationState = 'materialized';
    // The selection and its annotation share the live field, including an unfinished IME draft.
    this.render(next);
    this.#resizeComment();
    this.#commentSource = draft.comment;
    this.#activeColor = draft.color;
    this.updatePressedColor();
    this.#commentDirty = false;
    this.#persistCreatedDraft(job, annotation);
    this.#placeActive();
  }

  #persistCreatedDraft(job: AnnotationCreationJob, annotation: DocumentAnnotation): boolean {
    const { color, comment } = job.draft;
    const update: AnnotationEditorUpdate = {
      annotations: [annotation],
      ...(annotation.color === color ? {} : { color }),
      ...(annotation.comment === comment ? {} : { comment }),
    };
    if (update.color === undefined && update.comment === undefined) return true;
    job.pendingUpdate = update;
    this.#pendingCreationUpdates.add(job);
    if (job.request.onUpdate(update) === false) return false;
    job.pendingUpdate = null;
    this.#pendingCreationUpdates.delete(job);
    return true;
  }

  private commentChanged(): void {
    const request = this.active;
    if (
      request === null ||
      request.target.kind === 'readonly' ||
      request.target.kind === 'multiple'
    )
      return;
    this.#committedComment = this.#commentInput.value;
    this.#commentDirty = true;
    if (request.target.kind === 'selection') {
      const comment = this.metadataComment();
      if (this.selectionCreationState === 'draft' && comment === this.#commentSource) {
        this.#commentDirty = false;
        return;
      }
      this.createSelection(comment);
      if (this.selectionCreationState !== 'draft') {
        request.onSelectionPreview?.({
          color: this.#activeColor,
          comment,
          selection: request.target.selection,
        });
      }
      return;
    }
    request.onPreviewUpdate?.({
      annotations: [request.target.annotation],
      comment: this.metadataComment(),
    });
    this.#cancelMetadataTimer();
    this.#metadataTimer = ownerWindow(this.host).setTimeout(() => {
      this.#metadataTimer = null;
      this.persistMetadata();
    }, METADATA_DEBOUNCE_MS);
  }

  private metadataComment(): string {
    return this.#commentDirty ? this.#committedComment : this.#commentSource;
  }

  private persistMetadata(): boolean {
    const request = this.active;
    if (request?.target.kind !== 'annotation' || !this.#commentDirty) return true;
    const annotation = request.target.annotation;
    const comment = this.metadataComment();
    const revert = (): void => {
      request.onPreviewRevert?.({
        annotations: [annotation],
        comment: this.#commentSource,
      });
    };
    try {
      if (!this.persistUpdate(request, { annotations: [annotation], comment })) {
        revert();
        return false;
      }
    } catch (cause) {
      revert();
      throw cause;
    }
    this.#commentSource = comment;
    this.#commentDirty = false;
    return true;
  }

  #updateSuggestions(): void {
    if (composingText(this.#commentInput)) return;
    const cursor = this.#commentInput.selectionStart;
    if (this.linkSuggestions === null || cursor !== this.#commentInput.selectionEnd) {
      this.#hideSuggestions();
      return;
    }
    const token = annotationCaretTokenAtCursor(this.#commentInput.value, cursor);
    if (token === null) {
      this.#hideSuggestions();
      return;
    }
    this.#suggestionOrigin = { open: token.open, query: token.query };
    this.#suggestionItems = this.linkSuggestions.suggest(token.kind, token.query, this.sourcePath);
    this.#suggestionIndex = this.#suggestionItems.length > 0 ? 0 : -1;
    this.#suggestionsElement.replaceChildren();
    for (const [index, suggestion] of this.#suggestionItems.entries()) {
      const option = ownerWindow(this.host).createDiv();
      option.dataset['suggestionIndex'] = String(index);
      option.id = `${this.#suggestionsElement.id}-option-${index}`;
      option.setAttribute('aria-selected', String(index === this.#suggestionIndex));
      option.setAttribute('role', 'option');
      option.textContent = suggestion.display;
      this.#suggestionsElement.append(option);
    }
    this.#suggestionsElement.hidden = this.#suggestionItems.length === 0;
    this.#commentInput.setAttribute('aria-expanded', String(!this.#suggestionsElement.hidden));
    this.#updateSuggestionSelection();
    this.#placeActive();
  }

  private handleSuggestionKey(event: KeyboardEvent): void {
    if (this.#suggestionsElement.hidden !== false) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.#hideSuggestions();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      this.#suggestionIndex =
        (this.#suggestionIndex + direction + this.#suggestionItems.length) %
        this.#suggestionItems.length;
      this.#updateSuggestionSelection();
      const active = this.#suggestionsElement.querySelector<HTMLElement>('[aria-selected="true"]');
      if (typeof active?.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (event.key !== 'Enter' || this.#suggestionIndex < 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.chooseSuggestion(this.#suggestionIndex);
  }

  private chooseSuggestion(index: number): void {
    const suggestion = this.#suggestionItems[index];
    const cursor = this.#commentInput.selectionStart;
    if (
      suggestion === undefined ||
      cursor !== this.#commentInput.selectionEnd ||
      this.#suggestionOrigin === null
    ) {
      this.#hideSuggestions();
      return;
    }
    const token = annotationCaretTokenAtCursor(this.#commentInput.value, cursor);
    if (
      token?.open !== this.#suggestionOrigin.open ||
      token.query !== this.#suggestionOrigin.query
    ) {
      this.#hideSuggestions();
      return;
    }
    const replacement = replaceAnnotationSuggestion(
      this.#commentInput.value,
      cursor,
      suggestion.insertion,
    );
    if (replacement === null) return;
    replaceFieldValue(this.#commentInput, replacement.value);
    const resized = this.#resizeComment();
    if (resized) this.#placeActive();
    this.#commentInput.setSelectionRange(replacement.cursor, replacement.cursor);
    this.#hideSuggestions();
    this.commentChanged();
    this.#commentInput.focus();
  }

  #updateSuggestionSelection(): void {
    this.#suggestionsElement.querySelectorAll('[role="option"]').forEach((option, index) => {
      option.setAttribute('aria-selected', String(index === this.#suggestionIndex));
    });
    const active = this.#suggestionsElement.querySelector<HTMLElement>('[aria-selected="true"]');
    if (active === null) this.#commentInput.removeAttribute('aria-activedescendant');
    else this.#commentInput.setAttribute('aria-activedescendant', active.id);
  }

  #hideSuggestions(): void {
    const visible = this.#suggestionsElement.hidden === false;
    this.#suggestionIndex = -1;
    this.#suggestionItems = [];
    this.#suggestionOrigin = null;
    this.#suggestionsElement.replaceChildren();
    this.#suggestionsElement.hidden = true;
    this.#commentInput.setAttribute('aria-expanded', 'false');
    this.#commentInput.removeAttribute('aria-activedescendant');
    if (visible) this.#placeActive();
  }

  #cancelMetadataTimer(): void {
    if (this.#metadataTimer === null) return;
    ownerWindow(this.host).clearTimeout(this.#metadataTimer);
    this.#metadataTimer = null;
  }

  #cancelFocusAwayTimer(): void {
    if (this.#focusAwayTimer === null) return;
    ownerWindow(this.host).clearTimeout(this.#focusAwayTimer);
    this.#focusAwayTimer = null;
  }

  private flushPendingMetadata(): boolean {
    this.#cancelMetadataTimer();
    if (!this.retryPendingUpdates()) return false;
    return !this.#commentDirty || this.persistMetadata();
  }

  private capturePreviousFocus(): void {
    const active = this.host.ownerDocument.activeElement;
    const owner = ownerWindow(this.host);
    const focusTarget = focusableTarget(active, owner);
    if (focusTarget !== null && !this.element.contains(focusTarget))
      this.#previousFocus = focusTarget;
  }

  #focusReturnTargetForOpen(
    requested: HTMLElement | undefined,
    targetOwned: boolean,
  ): HTMLElement | null {
    const target =
      requested !== undefined && (this.#activeFocusReturnTarget === requested || targetOwned)
        ? requested
        : null;
    if (this.active === null) {
      this.#previousFocus = null;
      if (target === null) this.capturePreviousFocus();
    } else if (requested !== undefined && target === null) this.capturePreviousFocus();
    return target;
  }

  private restoreFocus(): HTMLElement | null {
    if (this.#activeFocusReturnTarget?.isConnected === true) {
      this.#activeFocusReturnTarget.focus();
      return this.#activeFocusReturnTarget;
    }
    if (this.#previousFocus?.isConnected === true) {
      this.#previousFocus.focus();
      return this.#previousFocus;
    }
    if (this.host.isConnected) {
      this.host.tabIndex = -1;
      this.host.focus();
      return null;
    }
    this.host.ownerDocument.body.focus();
    return null;
  }

  #renderActions(target: AnnotationEditorTarget): void {
    this.#actionsElement.replaceChildren();
    if (target.kind === 'selection') {
      const button = this.contextAction('Dismiss selection', 'x');
      button.dataset['action'] = 'dismiss-selection';
      this.#actionsElement.append(button);
      return;
    }
    if (target.kind !== 'annotation' && target.kind !== 'multiple') return;
    if (
      target.kind === 'annotation' &&
      target.annotation.type === 'area' &&
      this.active?.onCopyImage !== undefined
    ) {
      const copy = this.contextAction('Copy image', 'copy');
      copy.dataset['action'] = 'copy-image';
      this.#actionsElement.append(copy);
    }
    const label = target.kind === 'multiple' ? 'Delete annotations' : 'Delete annotation';
    const button = this.contextAction(label, 'trash-2');
    button.dataset['action'] = 'delete-annotation';
    button.dataset['agentConfirm'] = label;
    if (target.kind === 'multiple') this.disableBatchAction(button);
    this.#actionsElement.append(button);
  }

  private contextAction(
    label: string,
    icon: 'trash-2' | 'x' | 'copy' | 'clipboard-copy',
  ): HTMLButtonElement {
    const button = createIconButton(this.#actionsElement, {
      label,
      icon,
      classes: ['abyss-annotation-editor-delete'],
    });
    button.dataset['touchTarget'] = '44';
    return button;
  }

  private disableBatchAction(button: HTMLButtonElement): void {
    const actionLabel = button.getAttribute('aria-label');
    button.disabled = true;
    button.setAttribute('aria-disabled', 'true');
    button.setAttribute('aria-describedby', this.#statusElement.id);
    button.title = UNSAFE_BATCH_REASON;
    setTooltip(button, UNSAFE_BATCH_REASON, { delay: 250 });
    if (actionLabel !== null) button.setAttribute('aria-label', actionLabel);
  }

  private renderReadOnly(annotation: DocumentAnnotation): void {
    if (annotation.comment.length === 0) return;
    const value = ownerWindow(this.host).createDiv();
    value.dataset['field'] = 'comment';
    value.setAttribute('aria-label', 'Comment');
    value.textContent = annotation.comment;
    this.#readOnlyElement.append(value);
  }

  private deleteTarget(): void {
    const request = this.active;
    if (request === null) return;
    const annotations = targetAnnotations(request.target);
    if (annotations.length === 0 || !this.flushPendingMetadata()) return;
    if (request.onDelete(annotations) === false) return;
    this.close('external');
  }

  private dismissSelection(): void {
    if (this.active?.target.kind !== 'selection') return;
    this.close('external');
  }

  #cancelPendingSelectionCreation(request: AnnotationEditorPopoverRequest): void {
    if (request.target.kind !== 'selection' || this.selectionCreationState !== 'pending') return;
    if (this.#selectionCreation?.request === request) this.#selectionCreation.cancelled = true;
    this.selectionCreationState = 'draft';
  }

  #deferPendingSelectionClose(
    request: AnnotationEditorPopoverRequest,
    reason: AnnotationEditorCloseReason,
    restoreFocus: boolean,
    context: AnnotationEditorCloseContext | undefined,
  ): boolean {
    if (reason !== 'click-away' && reason !== 'focus-away') return false;
    const job = this.#selectionCreation;
    if (
      request.target.kind !== 'selection' ||
      this.selectionCreationState !== 'pending' ||
      job?.request !== request
    )
      return false;
    job.deferredCloseContext = context;
    job.deferredCloseReason = reason;
    this.#cancelFocusAwayTimer();
    this.openGeneration += 1;
    this.translation.clear();
    this.active = null;
    this.#stopLiveAnchor();
    this.#placement = null;
    this.#commentDirty = false;
    this.element.hidden = true;
    this.host.ownerDocument.getSelection()?.removeAllRanges();
    if (restoreFocus) this.restoreFocus();
    this.#activeFocusReturnTarget = null;
    this.#previousFocus = null;
    return true;
  }

  #finishDeferredSelectionClose(job: AnnotationCreationJob): void {
    const reason = job.deferredCloseReason;
    if (reason === null) return;
    const context = job.deferredCloseContext;
    job.deferredCloseContext = undefined;
    job.deferredCloseReason = null;
    if (this.#selectionCreation === job) this.#selectionCreation = null;
    notifyAnnotationEditorClose(job.request, reason, context);
  }

  private moveEditor(dock?: HTMLElement): void {
    const destination = dock ?? this.host;
    if (this.element.parentElement === destination) return;
    if (this.element.hasAttribute('data-docked'))
      this.element.parentElement?.removeAttribute('data-editing');
    this.#dockScroller?.style.removeProperty('padding-bottom');
    this.#dockScroller = dock?.closest<HTMLElement>('[data-annotation-scroll-host]') ?? null;
    destination.append(this.element);
    dock?.setAttribute('data-editing', '');
    this.element.toggleAttribute('data-docked', dock !== undefined);
    this.element.style.removeProperty('left');
    this.element.style.removeProperty('top');
    this.element.style.removeProperty('bottom');
    this.element.style.removeProperty('max-width');
    this.element.style.removeProperty('max-height');
  }

  applyCardAction(action: 'comment' | 'color' | 'delete'): void {
    if (this.active?.target.kind !== 'annotation') return;
    if (action === 'delete') this.deleteTarget();
    else if (action === 'comment') this.#commentInput.focus({ preventScroll: true });
    else this.#paletteElement.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  }

  #place(focus: DOMRect, target: AnnotationEditorTarget): void {
    const anchor = selectionExtent(focus, target);
    if (this.element.hasAttribute('data-docked')) return;
    const owner = ownerWindow(this.host);
    const viewport = documentViewportBounds(this.host, this.element, owner, this.#reflowHost);
    this.#applyViewportConstraints(viewport);
    const sheet = this.element.dataset['presentation'] === 'sheet';
    const result = this.translation.element;
    const visible = result.hasChildNodes();
    const bounds = this.element.getBoundingClientRect();
    const controls = this.#controlsHeight(bounds);
    const below = viewport.bottom - anchor.bottom - POPOVER_ANCHOR_GAP;
    const above = anchor.top - viewport.top - POPOVER_ANCHOR_GAP;
    const reserve = this.translation.pending ? 96 : 0;
    const flip = below < controls + reserve && (reserve === 0 || above > below);
    if (sheet) {
      this.#placeSheet(anchor, target, viewport, { bounds, controls, reserve });
      return;
    }
    const height = this.#fitTranslation(
      flip,
      visible,
      (flip ? above : below) - controls,
      bounds.height,
    );
    this.element.style.removeProperty('bottom');
    const x = anchor.left;
    const y = anchor.bottom + POPOVER_ANCHOR_GAP;
    const placedY = flip ? anchor.top - POPOVER_ANCHOR_GAP - height : y;
    this.element.dataset['overflow'] = 'scroll';
    this.element.style.left = `${clamp(x, viewport.left, viewport.right - bounds.width) - viewport.originLeft}px`;
    this.element.style.top = `${clamp(placedY, viewport.top, viewport.bottom - height) - viewport.originTop}px`;
  }

  // A delayed result grows away from the controls. Measure their height independently.
  #controlsHeight(bounds: DOMRect): number {
    const result = this.translation.element;
    if (!result.hasChildNodes()) return bounds.height;
    if (this.element.hasAttribute('data-translation-only'))
      return (
        bounds.height -
        Math.max(
          result.getBoundingClientRect().height,
          this.#actionsElement.getBoundingClientRect().height,
        )
      );
    const gap = Number.parseFloat(ownerWindow(this.host).getComputedStyle(this.element).rowGap);
    return bounds.height - result.getBoundingClientRect().height - (Number.isFinite(gap) ? gap : 0);
  }

  #fitTranslation(up: boolean, visible: boolean, space: number, height: number): number {
    this.element.toggleAttribute('data-translate-up', up && visible);
    if (!visible) return height;
    this.translation.element.style.maxHeight = `${Math.max(44, Math.min(160, space - 12))}px`;
    return this.element.getBoundingClientRect().height;
  }

  #placeSheet(
    anchor: DOMRect,
    target: AnnotationEditorTarget,
    viewport: FixedViewportBounds,
    { bounds, controls, reserve }: { bounds: DOMRect; controls: number; reserve: number },
  ): void {
    this.element.style.left = `${viewport.left + (viewport.right - viewport.left - bounds.width) / 2 - viewport.originLeft}px`;
    const threshold = viewport.bottom - controls - reserve;
    const above =
      (target.kind === 'selection' ||
        (target.kind === 'annotation' && target.annotation.anchor.kind === 'reflowable-text')) &&
      this.element.doc.activeElement !== this.#commentInput &&
      anchor.bottom + (this.element.querySelector('button')?.offsetHeight ?? 0) > threshold &&
      anchor.top > viewport.top + controls + reserve;
    const space = above ? anchor.top - viewport.top : viewport.bottom - anchor.bottom;
    const height = this.#fitTranslation(
      !above,
      this.translation.element.hasChildNodes(),
      space - controls,
      bounds.height,
    );
    const bottom = Math.max(viewport.top, viewport.bottom - height);
    this.#positionSheet(viewport, bottom, above);
  }
  #positionSheet(viewport: FixedViewportBounds, bottom: number, above: boolean): void {
    if (this.#readingSheet?.place(bottom, viewport.bottom + POPOVER_EDGE_INSET) === false)
      this.#readingSheet = undefined;
    const parent = this.element.offsetParent;
    // Let layout follow the keyboard even while the PDF renderer is busy.
    if (!above && parent !== null) {
      this.element.style.removeProperty('top');
      this.element.style.bottom = `${Math.max(0, parent.getBoundingClientRect().bottom - viewport.bottom)}px`;
    } else {
      this.element.style.removeProperty('bottom');
      this.element.style.top = `${(above ? viewport.top : bottom) - viewport.originTop}px`;
    }
  }

  #placeActive(): void {
    const placement = this.#placement;
    if (placement === null || this.active === null) return;
    this.#place(placement.anchor, placement.target);
  }

  #observeLiveAnchor(request: AnnotationEditorPopoverRequest): void {
    this.#anchorResizeObserver?.disconnect();
    if (this.element.hasAttribute('data-docked')) {
      // Obsidian may shrink just the sidebar when the software keyboard opens.
      if (this.#dockScroller !== null) this.#anchorResizeObserver?.observe(this.#dockScroller);
      this.#anchorResizeObserver?.observe(this.element);
      return;
    }
    if (request.resolveAnchor === undefined) return;
    const viewport = this.host.querySelector<HTMLElement>('[data-document-viewport]');
    if (viewport !== null) this.#anchorResizeObserver?.observe(viewport);
  }

  #scheduleLivePlacement(): void {
    if (this.active === null || this.#anchorFrame !== null) return;
    const owner = ownerWindow(this.host);
    this.#anchorFrame = owner.requestAnimationFrame(() => {
      this.#anchorFrame = null;
      this.#refreshLivePlacement();
    });
  }

  #refreshLivePlacement(): void {
    const request = this.active;
    if (request === null || this.element.hasAttribute('data-docked')) return;
    const viewport = documentViewportBounds(
      this.host,
      this.element,
      ownerWindow(this.host),
      this.#reflowHost,
    );
    this.#applyViewportConstraints(viewport);
    // Keyboard animation may temporarily detach the page during a refit.
    // A focused sheet is anchored to the viewport until editing finishes.
    const editingSheet =
      this.element.dataset['presentation'] === 'sheet' &&
      this.element.contains(this.host.ownerDocument.activeElement);
    if (request.resolveAnchor !== undefined && !editingSheet) {
      const rect = request.resolveAnchor(request.target);
      if (rect === null || !anchorInViewport(rect, viewport)) {
        this.close('external');
        return;
      }
      this.#placement = { anchor: rect, target: request.target };
    }
    this.#resizeComment();
    this.#placeActive();
  }

  #cancelAnchorFrame(): void {
    if (this.#anchorFrame === null) return;
    ownerWindow(this.host).cancelAnimationFrame(this.#anchorFrame);
    this.#anchorFrame = null;
  }

  #stopLiveAnchor(): void {
    this.#readingSheet?.release();
    this.#readingSheet = undefined;
    this.#cancelAnchorFrame();
    this.#anchorResizeObserver?.disconnect();
  }

  #applyViewportConstraints(
    viewport = documentViewportBounds(
      this.host,
      this.element,
      ownerWindow(this.host),
      this.#reflowHost,
    ),
  ): void {
    if (this.element.hasAttribute('data-docked')) {
      this.element.dataset['presentation'] = 'sidebar';
      return;
    }
    const owner = ownerWindow(this.host);
    const sheet =
      this.host.doc.body.hasClass('is-mobile') ||
      (typeof owner.matchMedia === 'function' && owner.matchMedia('(pointer: coarse)').matches);
    this.element.dataset['presentation'] = sheet ? 'sheet' : 'popover';
    const width = sheet && this.active?.target.kind !== 'readonly' ? 480 : 304;
    this.element.style.maxWidth = `${Math.min(width, Math.max(0, viewport.right - viewport.left))}px`;
    this.element.style.maxHeight = `${Math.max(0, viewport.bottom - viewport.top)}px`;
  }

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void {
    target.addEventListener(type, listener);
    this.#cleanups.push(() => {
      target.removeEventListener(type, listener);
    });
  }

  private listenDocument<K extends keyof DocumentEventMap>(
    type: K,
    listener: (event: DocumentEventMap[K]) => void,
  ): void {
    this.host.ownerDocument.addEventListener(type, listener);
    this.#cleanups.push(() => {
      this.host.ownerDocument.removeEventListener(type, listener);
    });
  }
}

function closeContext(
  context: AnnotationEditorCloseContext | undefined,
  restoredFocus: HTMLElement | null,
): AnnotationEditorCloseContext | undefined {
  return restoredFocus === null ? context : { focusTarget: restoredFocus };
}

function visibleViewport(owner: Window): Pick<DOMRect, 'top' | 'left' | 'right' | 'bottom'> {
  const viewport = owner.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const right = left + (viewport?.width ?? owner.innerWidth);
  const bottom = top + (viewport?.height ?? owner.innerHeight);
  return { left, top, right, bottom };
}

function fixedViewportBounds(
  owner: ReturnType<typeof ownerWindow>,
  element: HTMLElement,
): FixedViewportBounds {
  const { left, top, right, bottom } = visibleViewport(owner);
  const containingBlock = element.offsetParent;
  if (containingBlock === null)
    return {
      bottom: bottom - POPOVER_EDGE_INSET,
      left: left + POPOVER_EDGE_INSET,
      originLeft: 0,
      originTop: 0,
      right: right - POPOVER_EDGE_INSET,
      top: top + POPOVER_EDGE_INSET,
    };
  const bounds = containingBlock.getBoundingClientRect();
  return {
    bottom: Math.min(bottom, bounds.bottom) - POPOVER_EDGE_INSET,
    left: Math.max(left, bounds.left) + POPOVER_EDGE_INSET,
    originLeft: bounds.left,
    originTop: bounds.top,
    right: Math.min(right, bounds.right) - POPOVER_EDGE_INSET,
    top: Math.max(top, bounds.top) + POPOVER_EDGE_INSET,
  };
}

function documentViewportBounds(
  host: HTMLElement,
  element: HTMLElement,
  owner: ReturnType<typeof ownerWindow>,
  reflowHost?: HTMLElement,
): FixedViewportBounds {
  const bounds = fixedViewportBounds(owner, element);
  // A panned page is larger than its visible window while the IME is open.
  const scroller = reflowHost ?? host.querySelector<HTMLElement>('[data-document-viewport]');
  if (scroller === null) return bounds;
  const rect = scroller.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return bounds;
  return {
    ...bounds,
    bottom: Math.min(bounds.bottom, rect.bottom),
    left: Math.max(bounds.left, rect.left),
    right: Math.min(bounds.right, rect.right),
    top: Math.max(bounds.top, rect.top),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, Math.max(min, max)));
}

function allowsTextSelection(
  target: EventTarget | null,
  owner: ReturnType<typeof ownerWindow>,
): boolean {
  if (!(target instanceof owner.Element)) return false;
  return (
    target.closest(
      'input, textarea, .abyss-translation, [contenteditable]:not([contenteditable="false"])',
    ) !== null
  );
}

function pointerDismissalFocusTarget(
  target: EventTarget | null,
  owner: ReturnType<typeof ownerWindow>,
): HTMLElement | null {
  const candidate = focusableTarget(target, owner);
  if (candidate === null || candidate.matches('[data-document-viewport], [data-region="document"]'))
    return null;
  return candidate;
}

function notifyAnnotationEditorClose(
  request: AnnotationEditorPopoverRequest,
  reason: AnnotationEditorCloseReason,
  context: AnnotationEditorCloseContext | undefined,
): void {
  if (context === undefined) request.onClose(reason);
  else request.onClose(reason, context);
}

function createEditorElements(host: HTMLElement): AnnotationEditorElements {
  const owner = ownerWindow(host);
  const element = owner.createDiv();
  element.className = 'abyss-annotation-editor-popover';
  element.dataset['annotationEditorPopover'] = '';
  element.setAttribute('aria-label', 'Edit annotation');
  element.setAttribute('role', 'dialog');
  element.hidden = true;
  const palette = owner.createDiv();
  palette.className = 'abyss-annotation-editor-palette';
  palette.setAttribute('aria-label', 'Annotation colors');
  palette.setAttribute('role', 'group');
  const metadata = owner.createDiv();
  metadata.className = 'abyss-annotation-editor-metadata';
  const inputs = createMetadataElements(owner);
  metadata.append(inputs.comment, inputs.suggestions);
  const readOnly = owner.createDiv();
  readOnly.className = 'abyss-annotation-editor-readonly-metadata';
  readOnly.setAttribute('aria-label', 'Annotation metadata');
  readOnly.setAttribute('role', 'group');
  readOnly.hidden = true;
  const status = owner.createDiv();
  status.className = 'abyss-annotation-editor-status';
  status.setAttribute('role', 'status');
  status.id = `${inputs.suggestions.id}-status`;
  status.hidden = true;
  const actions = owner.createDiv();
  actions.className = 'abyss-annotation-editor-actions';
  const styles = element.createDiv({
    cls: 'abyss-annotation-styles',
    attr: { role: 'group', 'aria-label': 'Text markup style' },
  });
  element.append(palette, actions, styles, metadata, readOnly, status);
  return { actions, element, metadata, palette, readOnly, status, styles, ...inputs };
}

function createMetadataElements(owner: ReturnType<typeof ownerWindow>): AnnotationMetadataElements {
  const comment = owner.createEl('textarea');
  comment.className = 'abyss-annotation-editor-comment';
  comment.setAttribute('aria-label', 'Comment');
  comment.placeholder = 'Add a comment…';
  comment.rows = 2;
  const suggestions = owner.createDiv();
  suggestions.className = 'abyss-annotation-comment-suggestions';
  suggestions.id = `abyss-annotation-editor-suggestions-${++editorSequence}`;
  suggestions.setAttribute('aria-label', 'Comment suggestions');
  suggestions.setAttribute('role', 'listbox');
  suggestions.hidden = true;
  comment.setAttribute('aria-autocomplete', 'list');
  comment.setAttribute('aria-controls', suggestions.id);
  comment.setAttribute('aria-expanded', 'false');
  comment.setAttribute('role', 'combobox');
  return { comment, suggestions };
}

function canChooseStyle(target: AnnotationEditorTarget, style: ConvertibleAnnotationType): boolean {
  if (target.kind === 'selection') return target.styles?.includes(style) === true;
  if (target.kind !== 'annotation') return false;
  const { capabilities } = target.annotation;
  return 'conversions' in capabilities && capabilities.conversions[style]?.available === true;
}

function singleAnnotation(target: AnnotationEditorTarget): DocumentAnnotation | null {
  return target.kind === 'annotation' || target.kind === 'readonly' ? target.annotation : null;
}

function targetAnnotations(target: AnnotationEditorTarget): readonly DocumentAnnotation[] {
  if (target.kind === 'annotation' || target.kind === 'readonly') return [target.annotation];
  if (target.kind === 'multiple') return target.annotations;
  return [];
}

function commonColor(annotations: readonly DocumentAnnotation[]): string {
  const first = annotations[0]?.color;
  if (first === null || first === undefined) return '';
  return annotations.every((annotation) => annotation.color === first) ? first : '';
}

function targetStyle(
  target: Extract<AnnotationEditorTarget, { kind: 'annotation' | 'selection' }>,
): DocumentAnnotation['type'] {
  if (target.kind === 'selection') return selectionStyle(target.selection) ?? 'highlight';
  return target.annotation.type;
}

function selectionStyle(selection: TextSelection): ConvertibleAnnotationType | undefined {
  return selection.preferredMarkup?.style;
}

function targetColor(
  request: AnnotationEditorPopoverRequest,
  annotation: DocumentAnnotation | null,
): string {
  if (request.target.kind === 'multiple') return commonColor(request.target.annotations);
  if (request.target.kind === 'selection' && request.target.selection.preferredMarkup !== undefined)
    return request.target.selection.preferredMarkup.color;
  return annotation?.color ?? request.color ?? request.palette[0]?.color ?? DEFAULT_COLOR;
}

function targetDialogLabel(target: AnnotationEditorTarget): string {
  if (target.kind === 'readonly') return 'Annotation details';
  if (target.kind === 'multiple') return 'Edit selected annotations';
  return 'Edit annotation';
}

function targetStatus(target: AnnotationEditorTarget): string {
  if (target.kind === 'readonly') return 'Read-only annotation';
  if (target.kind !== 'multiple') return '';
  return `${target.annotations.length} annotations selected. ${UNSAFE_BATCH_REASON}`;
}

function targetPosition(target: AnnotationEditorTarget): {
  readonly x: number;
  readonly y: number;
} {
  if (target.kind !== 'selection') return { x: 0, y: 0 };
  const rect = selectionAnchorRect(target.selection);
  return { x: rect.left, y: rect.bottom + POPOVER_ANCHOR_GAP };
}

function initialAnchor(request: AnnotationEditorPopoverRequest): DOMRect {
  const resolved = request.resolveAnchor?.(request.target);
  if (resolved !== null && resolved !== undefined) return resolved;
  if (request.target.kind === 'selection') {
    const rect = selectionAnchorRect(request.target.selection);
    return new DOMRect(rect.left, rect.top, rect.width, rect.height);
  }
  const position = request.position ?? targetPosition(request.target);
  return new DOMRect(position.x, position.y - POPOVER_ANCHOR_GAP, 0, 0);
}

function anchorInViewport(rect: DOMRect, viewport: FixedViewportBounds): boolean {
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    rect.right > viewport.left &&
    rect.left < viewport.right &&
    rect.bottom > viewport.top &&
    rect.top < viewport.bottom
  );
}

// The live anchor follows the focus line during a scroll. Keep the other
// selected lines clear as well, including a backwards cross-page selection.
function selectionExtent(focus: DOMRect, target: AnnotationEditorTarget): DOMRect {
  if (target.kind !== 'selection') return focus;
  const { clientRects } = target.selection;
  const first = clientRects[0];
  if (first === undefined || clientRects.length < 2) return focus;
  const last = selectionAnchorRect(target.selection);
  const top = Math.min(0, first.top - last.top);
  const bottom = Math.max(0, first.bottom - last.bottom);
  return new DOMRect(focus.x, focus.top + top, focus.width, focus.height + bottom - top);
}

function selectionAnchorRect(selection: TextSelection): TextSelection['clientRect'] {
  return selection.clientRects[selection.clientRects.length - 1] ?? selection.clientRect;
}

function semanticColorLabel(entry: AnnotationPaletteEntry): string {
  const meaning = entry.meaning.trim();
  if (meaning.length > 0) return meaning;
  const name = entry.name.trim();
  return name.length > 0 ? name : 'Custom color';
}

function isCaretMovementKey(key: string): boolean {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End';
}

function updatesOverlap(left: AnnotationEditorUpdate, right: AnnotationEditorUpdate): boolean {
  return left.annotations.some((annotation) =>
    right.annotations.some((candidate) => sameAnnotation(annotation, candidate)),
  );
}

function removeAcceptedFields(
  pending: AnnotationEditorUpdate,
  accepted: AnnotationEditorUpdate,
): AnnotationEditorUpdate | null {
  const color = accepted.color === undefined ? pending.color : undefined;
  const comment = accepted.comment === undefined ? pending.comment : undefined;
  if (color === undefined && comment === undefined) return null;
  return {
    annotations: pending.annotations,
    ...(color === undefined ? {} : { color }),
    ...(comment === undefined ? {} : { comment }),
  };
}

function sameAnnotation(left: DocumentAnnotation, right: DocumentAnnotation): boolean {
  if (left.identity.kind !== right.identity.kind) return false;
  if (left.identity.kind === 'stable' && right.identity.kind === 'stable')
    return left.identity.id === right.identity.id;
  return (
    left.identity.kind === 'legacy' &&
    right.identity.kind === 'legacy' &&
    left.identity.fingerprint === right.identity.fingerprint
  );
}
