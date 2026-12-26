import type {
  AnnotationActivationResult,
  AnnotationActivationSource,
  AnnotationFocus,
  AnnotationInteraction,
  AnnotationLogicalMode,
  AnnotationTool,
  TextSelection,
} from '../document-core/annotation-interaction.js';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { isMarkupTool } from '../document-core/annotations.js';
import type { AnnotationPaletteEntry } from '../settings.js';
import type {
  AnnotationEditorCloseContext,
  AnnotationEditorCloseReason,
  AnnotationEditorCreation,
  AnnotationEditorPopoverRequest,
  AnnotationEditorTarget,
  AnnotationEditorUpdate,
} from './annotation-editor-popover.js';
import { focusableTarget, ownerWindow } from './owner-dom.js';

export interface QuickHighlightState {
  readonly armed: boolean;
  readonly color: string;
}

export interface AnnotationInteractionHost {
  setQuickHighlightState(state: QuickHighlightState): void;
  openAnnotationEditor(
    request: AnnotationEditorPopoverRequest,
    options?: { readonly sidebarInvokerRowId?: string | undefined },
  ): boolean;
  closeAnnotationEditor(reason?: AnnotationEditorCloseReason): boolean;
  flushAnnotationEditor(): Promise<boolean>;
}

export type AnnotationInteractionInvalidation = 'zoom' | 'layout' | 'navigation' | 'session';

export interface AnnotationInteractionControllerOptions {
  readonly isFocusSink?: ((target: Element) => boolean) | undefined;
  readonly color?: string;
  readonly onColorChange?: (color: string) => void;
  readonly onFailure?: (
    action: string,
    cause: unknown,
    context: Readonly<Record<string, unknown>>,
  ) => void;
  readonly onModeChange?: (mode: AnnotationLogicalMode) => void;
  readonly onToolColorChange?: (tool: 'ink' | 'freetext', color: string) => void;
  readonly onCopyImage?: ((annotation: DocumentAnnotation) => void) | undefined;
  readonly onAnnotationPreview?: (update: AnnotationEditorUpdate) => void;
  readonly onAnnotationDelete?: (annotations: readonly DocumentAnnotation[]) => void;
  readonly onAnnotationUpdate?: (update: AnnotationEditorUpdate) => void;
  readonly onSelectionCreateCommit?: (
    creation: AnnotationEditorCreation,
    annotation: DocumentAnnotation,
  ) => void;
  readonly onSelectionCreateDiscard?: (creation: AnnotationEditorCreation) => void;
  readonly onSelectionCreatePreview?: (creation: AnnotationEditorCreation) => void;
  readonly onSelectionCreateStart?: (creation: AnnotationEditorCreation) => void;
}

interface QueuedStickySelection {
  readonly color: string;
  readonly intentRevision: number;
  readonly selection: TextSelection;
}

const DEFAULT_COLOR = '#ffd400';
const NATIVE_FOCUS_GUARD_MS = 250;

export class AnnotationInteractionController {
  private readonly cleanups: Array<() => void> = [];
  private sidebarDeletion: { rowId: string; focus?: AnnotationFocus } | null = null;
  private activeAbort: AbortController | null = null;
  private activeColor: string;
  private activeEditorKind: AnnotationEditorTarget['kind'] | null = null;
  private contextualColorMutationDepth = 0;
  private activeSelectionRevision = 0;
  private ownedSelectionRevision: number | null = null;
  private destroyed = false;
  private nativeNeutralization: Promise<void> = Promise.resolve();
  private nativeFocusGuard: NeutralizationFocusTracker | null = null;
  private mode: AnnotationLogicalMode = 'neutral';
  private palette: readonly AnnotationPaletteEntry[];
  private quickRequestRevision = 0;
  private quickColorPending = false;
  private queuedStickySelection: QueuedStickySelection | null = null;
  private stickyArmed = false;
  private stickyArming = false;
  private stickyIntentRevision = 0;
  private activeSelectionToken: string | null = null;
  private lastStickySelectionToken: string | null = null;

  constructor(
    private readonly interaction: AnnotationInteraction,
    private readonly host: AnnotationInteractionHost,
    palette: readonly AnnotationPaletteEntry[],
    private readonly options: AnnotationInteractionControllerOptions = {},
  ) {
    this.palette = palette;
    this.activeColor = options.color ?? palette[0]?.color ?? DEFAULT_COLOR;
    this.cleanups.push(
      interaction.onColor((color) => {
        this.handleColor(color);
      }),
      interaction.onMode((mode) => {
        this.handleMode(mode);
      }),
      interaction.onSelection((selection) => {
        this.handleSelection(selection);
      }),
      interaction.onAnnotationFocus((focus) => {
        this.handleAnnotationFocus(focus);
      }),
    );
    const stopNativeTextEdit = interaction.onNativeTextEdit?.(() => {
      if (!this.closeActiveSelection('native-edit')) return false;
      this.stopNativeFocusGuard();
      return true;
    });
    if (stopNativeTextEdit !== undefined) this.cleanups.push(stopNativeTextEdit);
  }

  get color(): string {
    return this.activeColor;
  }

  get quickHighlightArmed(): boolean {
    return this.stickyArmed;
  }

  waitForNativeEditorNeutralization(): Promise<void> {
    return this.nativeNeutralization;
  }

  private disarmForMarkup(tool: AnnotationTool): void {
    if (this.destroyed || !isMarkupTool(tool)) return;
    this.discardQueuedStickySelection();
    this.quickRequestRevision += 1;
    this.stickyArming = false;
    this.stickyArmed = false;
    this.publishQuickHighlightState();
  }

  requestTool(tool: AnnotationTool, color?: string): boolean {
    // Explicit tool activation supersedes the previous popover's click-away focus target.
    this.stopNativeFocusGuard();
    this.disarmForMarkup(tool);
    if (this.destroyed || (tool !== 'highlight' && tool !== 'select')) return false;
    if (this.activeEditorKind !== 'annotation' && !this.closeActiveSelection()) return false;
    this.quickColorPending = false;
    this.discardQueuedStickySelection();
    const enabled = tool === 'highlight';
    if (enabled && color !== undefined && color.trim().length > 0) this.setActiveColor(color);
    this.stickyArmed = false;
    this.stickyArming = enabled;
    if (!enabled) {
      this.lastStickySelectionToken = null;
      this.abortCommit('The PDF annotation selection was cancelled by Select.');
    }
    this.publishQuickHighlightState();
    const revision = ++this.quickRequestRevision;
    this.contain(this.applyQuickHighlight(enabled, revision));
    return true;
  }

  async activateAnnotation(
    stableId: string,
    source: AnnotationActivationSource,
  ): Promise<AnnotationActivationResult> {
    if (activationUnavailable(this.destroyed, source)) return 'cancelled';
    this.discardQueuedStickySelection();
    if (this.activeEditorKind === 'annotation') {
      if (!(await this.host.flushAnnotationEditor())) return 'cancelled';
      if (activationUnavailable(this.destroyed, source)) return 'cancelled';
    } else if (!this.closeActiveSelection()) return 'cancelled';
    this.abortCommit('The PDF annotation selection was superseded by annotation activation.');
    return this.interaction.focusAnnotation(stableId, source);
  }

  async deleteFromSidebar(
    stableId: string,
    source: AnnotationActivationSource & { kind: 'sidebar'; rowId: string },
    annotation: DocumentAnnotation,
  ): Promise<boolean> {
    if (activationUnavailable(this.destroyed, source)) return false;
    // A closing popup still owns a usable editor. Delete before its layer is torn down.
    if (this.interaction.canDeleteWithoutActivation?.(stableId) === true)
      return this.deleteAnnotations([annotation]);
    await this.waitForNativeEditorNeutralization();
    // Materialize the native editor for undo, without opening a popover or depending on a mounted card.
    const pending: { rowId: string; focus?: AnnotationFocus } = { rowId: source.rowId };
    this.sidebarDeletion = pending;
    try {
      const result = await this.interaction.focusAnnotation(stableId, source);
      if (result !== 'editable' || this.destroyed) return false;
      try {
        return this.deleteAnnotations([annotation]);
      } finally {
        this.neutralizeNativeEditor();
      }
    } finally {
      this.sidebarDeletion = null;
      pending.focus?.lease?.release();
    }
  }

  selectAnnotation(stableId: string): boolean {
    if (this.destroyed) return false;
    return this.interaction.selectAnnotation?.(stableId) ?? false;
  }

  selectColor(color: string): boolean {
    if (
      this.destroyed ||
      this.mode === 'ink' ||
      this.mode === 'freetext' ||
      this.mode === 'disabled'
    )
      return false;
    this.setActiveColor(color);
    this.publishQuickHighlightState();
    if (!this.stickyArmed && !this.stickyArming) return true;
    if (this.activeAbort !== null) {
      this.quickColorPending = true;
      return true;
    }
    this.refreshQuickHighlightColor();
    return true;
  }

  updatePalette(palette: readonly AnnotationPaletteEntry[]): void {
    if (this.destroyed) return;
    this.palette = palette;
    this.reconcilePaletteColor(palette);
    if (this.activeAbort !== null) {
      if (this.stickyArmed || this.stickyArming) this.quickColorPending = true;
      this.publishQuickHighlightState();
      return;
    }
    if (this.activeEditorKind !== 'annotation' && !this.closeActiveSelection()) return;
    this.publishQuickHighlightState();
    this.refreshQuickHighlightColor();
  }

  private reconcilePaletteColor(palette: readonly AnnotationPaletteEntry[]): void {
    const activeColor = this.activeColor.toLocaleLowerCase();
    if (!palette.some(({ color }) => color.toLocaleLowerCase() === activeColor))
      this.setActiveColor(palette[0]?.color ?? DEFAULT_COLOR);
  }

  invalidate(reason: AnnotationInteractionInvalidation): void {
    if (this.destroyed) return;
    this.discardQueuedStickySelection();
    if (
      (reason === 'zoom' || reason === 'layout') &&
      this.activeEditorKind !== null &&
      this.activeEditorKind !== 'selection'
    )
      return;
    if (!this.closeActiveSelection()) return;
    this.abortCommit('The PDF annotation selection was invalidated.');
  }

  destroy(): boolean {
    if (this.destroyed) return true;
    if (!this.closeActiveSelection()) return false;
    this.discardQueuedStickySelection();
    this.destroyed = true;
    this.stopNativeFocusGuard();
    this.quickRequestRevision += 1;
    this.abortCommit('The PDF annotation interaction was closed.');
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    return true;
  }

  private handleMode(mode: AnnotationLogicalMode): void {
    if (this.destroyed) return;
    this.mode = mode;
    this.options.onModeChange?.(mode);
    this.disarmStickyForTerminalMode(mode);
    if (this.activeAbort !== null) {
      this.publishQuickHighlightState();
      return;
    }
    if (mode !== 'neutral' && !this.closeActiveSelection()) return;
    this.publishQuickHighlightState();
  }

  private disarmStickyForTerminalMode(mode: AnnotationLogicalMode): void {
    if (mode !== 'ink' && mode !== 'freetext' && mode !== 'disabled') return;
    this.discardQueuedStickySelection();
    this.stickyArmed = false;
    if (!this.stickyArming) return;
    this.stickyArming = false;
    this.quickRequestRevision += 1;
  }

  private handleColor(color: string): void {
    if (
      this.destroyed ||
      color.trim().length === 0 ||
      this.contextualColorMutationDepth > 0 ||
      this.mode === 'ink' ||
      this.mode === 'freetext' ||
      this.mode === 'disabled'
    )
      return;
    this.setActiveColor(color);
    this.publishQuickHighlightState();
  }

  private handleSelection(selection: TextSelection | null): void {
    if (this.activeAbort !== null) {
      this.queueActiveStickySelection(selection);
      return;
    }
    if (selection === null) {
      this.handleClearedSelection();
      return;
    }
    if (this.stickyArming) {
      this.queueStickySelection(selection);
      return;
    }
    if (this.destroyed || this.mode !== 'neutral') {
      this.closeActiveSelection();
      return;
    }
    if (this.stickyArmed) {
      this.commitStickySelection(selection);
      return;
    }
    if (this.activeEditorKind === 'selection' && this.activeSelectionToken === selection.token)
      return;
    this.openSelectionEditor(selection);
  }

  private handleClearedSelection(): void {
    if (this.ownedSelectionRevision === this.activeSelectionRevision) return;
    this.activeSelectionToken = null;
    this.closeActiveSelection();
  }

  private commitStickySelection(selection: TextSelection, color = this.activeColor): void {
    if (selection.token === this.lastStickySelectionToken) return;
    if (selection.adjustable === true) {
      this.openSelectionEditor(selection);
      return;
    }
    this.lastStickySelectionToken = selection.token;
    const revision = this.activeSelectionRevision + 1;
    this.activeSelectionRevision = revision;
    const creation = { color, comment: '', selection };
    void this.createSelection(revision, creation, false)
      .catch(() => undefined)
      .finally(() => {
        this.replayQueuedStickySelection();
      });
  }

  private openSelectionEditor(selection: TextSelection): void {
    // Clearing the previous sheet also removes the native range being extended.
    if (this.activeEditorKind !== 'selection') this.interaction.clearAnnotationSelection?.();
    const revision = this.activeSelectionRevision + 1;
    const opened = this.host.openAnnotationEditor({
      color: this.activeColor,
      onClose: (_reason, context) => {
        if (revision !== this.activeSelectionRevision) return;
        const materialized = this.activeEditorKind === 'annotation';
        this.interaction.releaseSelection?.(selection.token);
        this.activeEditorKind = null;
        this.activeSelectionToken = null;
        this.ownedSelectionRevision = null;
        this.activeSelectionRevision += 1;
        if (materialized) this.neutralizeNativeEditor(context);
        else this.abortCommit('The PDF annotation selection editor was closed.');
      },
      onCreate: (creation) => this.createSelection(revision, creation),
      onDelete: (annotations) => this.deleteAnnotations(annotations),
      onPreviewRevert: (update) => this.options.onAnnotationPreview?.(update),
      onPreviewUpdate: (update) => this.options.onAnnotationPreview?.(update),
      onSelectionPreview: (creation) => this.options.onSelectionCreatePreview?.(creation),
      onUpdate: (update) => this.updateAnnotations(update),
      palette: this.palette,
      resolveAnchor: (target) => {
        if (target.kind === 'annotation' && this.interaction.resolveAnnotationAnchor === undefined)
          return selectionAnchor(selection);
        if (target.kind === 'annotation')
          return (
            this.interaction.resolveAnnotationAnchor?.(annotationIdentity(target.annotation)) ??
            null
          );
        if (target.kind !== 'selection') return null;
        if (this.interaction.resolveSelectionAnchor === undefined)
          return selectionAnchor(selection);
        return this.interaction.resolveSelectionAnchor(selection.token);
      },
      target: { kind: 'selection', selection, styles: this.interaction.selectionStyles },
    });
    if (opened) {
      this.interaction.retainSelection?.(selection.token);
      this.activeEditorKind = 'selection';
      this.activeSelectionToken = selection.token;
      this.activeSelectionRevision = revision;
      this.ownedSelectionRevision = revision;
    } else this.interaction.releaseSelection?.(selection.token);
  }

  private handleAnnotationFocus(
    focus: AnnotationFocus | null,
    stickySelection?: TextSelection,
  ): void {
    if (this.ignoreAnnotationFocus(focus)) return;
    const first = focus?.annotations[0];
    if (focus === null || first === undefined) {
      this.closeActiveSelection();
      return;
    }
    if (!isUsableClientPosition(focus.position)) {
      this.releaseAnnotationFocusLease(focus);
      return;
    }
    const target = this.annotationFocusTarget(focus, first);
    const neutralizeOnClose = shouldNeutralizeAnnotationFocus(target, focus);
    const revision = this.activeSelectionRevision + 1;
    const editorOptions = sidebarAnnotationEditorOptions(focus);
    let opened: boolean;
    try {
      const request: AnnotationEditorPopoverRequest = {
        stickySelection,
        color: first.color ?? undefined,
        focusComment: focus.focusComment,
        onClose: (reason, context) => {
          this.releaseAnnotationFocusLease(focus);
          if (revision !== this.activeSelectionRevision) {
            if (this.activeEditorKind === null && neutralizeOnClose && reason !== 'native-edit')
              this.neutralizeNativeEditor(context);
            return;
          }
          this.activeEditorKind = null;
          this.ownedSelectionRevision = null;
          this.activeSelectionRevision += 1;
          if (neutralizeOnClose && reason !== 'native-edit') this.neutralizeNativeEditor(context);
        },
        onCreate: () => 'dismissed' as const,
        onCopyImage: this.options.onCopyImage,
        onDelete: (annotations) => this.deleteAnnotations(annotations),
        onPreviewRevert: (update) => this.options.onAnnotationPreview?.(update),
        onPreviewUpdate: (update) => this.options.onAnnotationPreview?.(update),
        onUpdate: (update) => this.updateAnnotations(update),
        palette: this.palette,
        position: focus.position,
        resolveAnchor:
          this.interaction.resolveAnnotationAnchor === undefined
            ? undefined
            : (resolvedTarget) => {
                const annotation = singleTargetAnnotation(resolvedTarget) ?? first;
                return (
                  this.interaction.resolveAnnotationAnchor?.(annotationIdentity(annotation)) ?? null
                );
              },
        target,
      };
      opened =
        editorOptions === undefined
          ? this.host.openAnnotationEditor(request)
          : this.host.openAnnotationEditor(request, editorOptions);
    } catch (cause) {
      this.releaseAnnotationFocusLease(focus);
      throw cause;
    }
    this.finishAnnotationFocusOpen(opened, target, revision, focus);
  }

  private ignoreAnnotationFocus(focus: AnnotationFocus | null): boolean {
    const deletion = this.sidebarDeletion;
    if (deletion !== null && focus?.activation?.rowId === deletion.rowId) {
      deletion.focus?.lease?.release();
      deletion.focus = focus;
      return true;
    }
    if (!this.destroyed && this.activeAbort === null) return false;
    if (focus !== null) this.releaseAnnotationFocusLease(focus);
    return true;
  }

  private finishAnnotationFocusOpen(
    opened: boolean,
    target: AnnotationEditorTarget,
    revision: number,
    focus: AnnotationFocus,
  ): void {
    if (!opened) {
      this.releaseAnnotationFocusLease(focus);
      return;
    }
    this.activeEditorKind = target.kind;
    this.activeSelectionRevision = revision;
    this.ownedSelectionRevision = revision;
  }

  private releaseAnnotationFocusLease(focus: AnnotationFocus): void {
    focus.lease?.release();
  }

  private annotationFocusTarget(
    focus: AnnotationFocus,
    first: DocumentAnnotation,
  ): AnnotationEditorTarget {
    if (focus.annotations.length > 1) return { annotations: focus.annotations, kind: 'multiple' };
    return focus.editable
      ? { annotation: first, kind: 'annotation' }
      : { annotation: first, kind: 'readonly' };
  }

  private async createSelection(
    revision: number,
    creation: AnnotationEditorCreation,
    materializeEditor = true,
  ): Promise<DocumentAnnotation | 'dismissed'> {
    if (this.destroyed || revision !== this.activeSelectionRevision) return 'dismissed';
    this.setActiveColor(creation.color);
    this.publishQuickHighlightState();
    const abort = new AbortController();
    this.abortCommit('The PDF annotation selection was superseded.');
    this.activeAbort = abort;
    try {
      this.options.onSelectionCreateStart?.(creation);
      const parameters = {
        color: creation.color,
        ...(creation.textStyle === undefined ? {} : { textStyle: creation.textStyle }),
      };
      const result = await this.interaction.commitSelection(
        creation.selection.token,
        creation.comment.length === 0
          ? { ...parameters, kind: 'highlight' }
          : { ...parameters, kind: 'comment', seed: creation.comment },
        abort.signal,
      );
      this.finishSelectionCreation({ abort, creation, materializeEditor, result, revision });
      return result;
    } catch (cause) {
      this.failSelectionCreation(creation, abort, cause, materializeEditor);
      throw cause;
    }
  }

  private deleteAnnotations(annotations: readonly DocumentAnnotation[]): boolean {
    if (!this.interaction.deleteAnnotations(annotations)) return false;
    this.options.onAnnotationDelete?.(annotations);
    return true;
  }

  private finishSelectionCreation(context: {
    readonly abort: AbortController;
    readonly creation: AnnotationEditorCreation;
    readonly materializeEditor: boolean;
    readonly result: DocumentAnnotation | 'dismissed';
    readonly revision: number;
  }): void {
    const { abort, creation, materializeEditor, result, revision } = context;
    const ownsTransaction = this.activeAbort === abort;
    if (ownsTransaction) {
      this.activeAbort = null;
      this.publishQuickHighlightState();
      this.applyPendingQuickColor();
    }
    if (result === 'dismissed') {
      if (!materializeEditor) this.interaction.releaseSelection?.(creation.selection.token);
      this.options.onSelectionCreateDiscard?.(creation);
      return;
    }
    if (!ownsTransaction || revision !== this.activeSelectionRevision) {
      this.releaseDiscardedSelection(creation);
      return;
    }
    this.commitSelectionCreation(creation, result, revision, materializeEditor);
  }

  private releaseDiscardedSelection(creation: AnnotationEditorCreation): void {
    this.interaction.releaseSelection?.(creation.selection.token);
    this.options.onSelectionCreateDiscard?.(creation);
  }

  private commitSelectionCreation(
    creation: AnnotationEditorCreation,
    result: DocumentAnnotation,
    revision: number,
    materializeEditor: boolean,
  ): void {
    if (materializeEditor) this.activeEditorKind = 'annotation';
    this.options.onSelectionCreateCommit?.(creation, result);
    this.interaction.selectAnnotation?.(annotationIdentity(result));
    if (materializeEditor) this.ownedSelectionRevision = revision;
    this.interaction.releaseSelection?.(creation.selection.token);
    if (!materializeEditor && this.stickyArmed && this.queuedStickySelection === null) {
      const { left: x, bottom: y } = creation.selection.clientRect;
      this.handleAnnotationFocus(
        { annotations: [result], editable: true, position: { x, y } },
        creation.selection,
      );
    }
  }

  private failSelectionCreation(
    creation: AnnotationEditorCreation,
    abort: AbortController,
    cause: unknown,
    materializeEditor: boolean,
  ): void {
    this.options.onSelectionCreateDiscard?.(creation);
    if (!materializeEditor) this.interaction.releaseSelection?.(creation.selection.token);
    if (this.activeAbort !== abort) return;
    this.activeAbort = null;
    this.applyPendingQuickColor();
    this.publishQuickHighlightState();
    if (isAbortFailure(cause)) return;
    this.options.onFailure?.('create selection annotation', cause, {
      token: creation.selection.token,
    });
  }

  private updateAnnotations(update: AnnotationEditorUpdate): boolean {
    this.contextualColorMutationDepth += 1;
    let updated: boolean;
    try {
      updated = this.interaction.updateAnnotations(update);
    } finally {
      this.contextualColorMutationDepth -= 1;
    }
    if (updated === false) return false;
    this.rememberContextualColor(update);
    this.options.onAnnotationUpdate?.(update);
    return true;
  }

  private rememberContextualColor(update: AnnotationEditorUpdate): void {
    const color = update.color;
    if (color === undefined || color.trim().length === 0) return;
    const tools = new Set(
      update.annotations
        .map((annotation) => annotationToolForType(annotation.type))
        .filter((tool): tool is 'highlight' | 'ink' | 'freetext' => tool !== null),
    );
    if (tools.size !== 1) return;
    const [tool] = tools;
    if (tool === 'highlight') {
      this.setActiveColor(color);
      this.publishQuickHighlightState();
      return;
    }
    if (tool !== undefined) this.options.onToolColorChange?.(tool, color);
  }

  private async applyQuickHighlight(enabled: boolean, revision: number): Promise<void> {
    try {
      if (!(await this.prepareQuickHighlightOwnership(revision))) return;
      await this.interaction.setQuickHighlight({ color: this.activeColor, enabled });
      this.completeQuickHighlight(enabled, revision);
    } catch (cause) {
      this.failQuickHighlight(enabled, revision, cause);
    }
  }

  private completeQuickHighlight(enabled: boolean, revision: number): void {
    if (!this.quickRequestIsCurrent(revision)) return;
    this.stickyArming = false;
    this.stickyArmed = enabled;
    this.publishQuickHighlightState();
    this.replayQueuedStickySelection();
  }

  private failQuickHighlight(enabled: boolean, revision: number, cause: unknown): void {
    if (!this.quickRequestIsCurrent(revision)) return;
    this.discardQueuedStickySelection();
    this.stickyArmed = false;
    this.stickyArming = false;
    this.publishQuickHighlightState();
    if (isAbortFailure(cause)) return;
    this.host.closeAnnotationEditor();
    this.options.onModeChange?.(this.mode);
    this.options.onFailure?.(enabled ? 'arm Quick Highlight' : 'disarm Quick Highlight', cause, {
      color: this.activeColor,
    });
  }

  private async prepareQuickHighlightOwnership(revision: number): Promise<boolean> {
    if (this.activeEditorKind !== 'annotation') return true;
    if (!(await this.host.flushAnnotationEditor())) {
      throw new DOMException('The annotation editor could not be flushed.', 'AbortError');
    }
    if (this.destroyed || revision !== this.quickRequestRevision) return false;
    if (!this.closeActiveSelection()) {
      throw new DOMException('The annotation editor could not be closed.', 'AbortError');
    }
    await this.nativeNeutralization;
    return this.quickRequestIsCurrent(revision);
  }

  private quickRequestIsCurrent(revision: number): boolean {
    return !this.destroyed && revision === this.quickRequestRevision;
  }

  private refreshQuickHighlightColor(): void {
    if (!this.stickyArmed && !this.stickyArming) return;
    this.stickyArmed = false;
    this.stickyArming = true;
    this.publishQuickHighlightState();
    const revision = ++this.quickRequestRevision;
    this.contain(this.applyQuickHighlight(true, revision));
  }

  private applyPendingQuickColor(): void {
    if (!this.quickColorPending) return;
    this.quickColorPending = false;
    this.refreshQuickHighlightColor();
  }

  private closeActiveSelection(reason?: AnnotationEditorCloseReason): boolean {
    const revision = this.activeSelectionRevision;
    const closed =
      reason === undefined
        ? this.host.closeAnnotationEditor()
        : this.host.closeAnnotationEditor(reason);
    if (!closed) return false;
    this.activeEditorKind = null;
    this.activeSelectionToken = null;
    this.ownedSelectionRevision = null;
    if (this.activeSelectionRevision === revision) this.activeSelectionRevision += 1;
    return true;
  }

  private abortCommit(message: string): void {
    const abort = this.activeAbort;
    this.activeAbort = null;
    abort?.abort(new DOMException(message, 'AbortError'));
  }

  private queueStickySelection(selection: TextSelection): void {
    if (this.destroyed) return;
    this.queuedStickySelection = {
      color: this.activeColor,
      intentRevision: this.stickyIntentRevision,
      selection,
    };
  }

  private queueActiveStickySelection(selection: TextSelection | null): void {
    if (selection !== null && (this.stickyArmed || this.stickyArming))
      this.queueStickySelection(selection);
  }

  private replayQueuedStickySelection(): void {
    if (
      this.destroyed ||
      this.activeAbort !== null ||
      this.stickyArming ||
      !this.stickyArmed ||
      this.mode !== 'neutral'
    )
      return;
    const queued = this.queuedStickySelection;
    this.queuedStickySelection = null;
    if (queued?.intentRevision !== this.stickyIntentRevision) return;
    this.commitStickySelection(queued.selection, queued.color);
  }

  private discardQueuedStickySelection(): void {
    this.stickyIntentRevision += 1;
    this.queuedStickySelection = null;
  }

  private neutralizeNativeEditor(context?: AnnotationEditorCloseContext): void {
    this.stopNativeFocusGuard();
    const focus = trackNeutralizationFocus(context?.focusTarget, this.options.isFocusSink);
    this.nativeFocusGuard = focus;
    const neutralize = this.interaction.abortInteraction?.('The PDF annotation editor was closed.');
    if (neutralize === undefined) {
      focus?.restore();
      this.stopNativeFocusGuard(focus);
      return;
    }
    this.nativeNeutralization = neutralize
      .then(() => {
        if (!this.destroyed && this.nativeFocusGuard === focus) focus?.restore();
      })
      .catch((cause: unknown) => {
        console.error('[abyss-documents] Unexpected annotation interaction controller failure', {
          cause,
        });
      })
      .finally(() => {
        if (!this.destroyed && this.nativeFocusGuard === focus) focus?.settle();
        else focus?.stop();
      });
  }

  private stopNativeFocusGuard(expected?: NeutralizationFocusTracker | null): void {
    const focus = this.nativeFocusGuard;
    if (focus === null || (expected !== undefined && focus !== expected)) return;
    this.nativeFocusGuard = null;
    focus.stop();
  }

  private publishQuickHighlightState(): void {
    this.host.setQuickHighlightState({
      armed: this.stickyArmed,
      color: this.activeColor,
    });
  }

  private setActiveColor(color: string): void {
    if (color === this.activeColor) return;
    this.activeColor = color;
    this.options.onColorChange?.(color);
  }

  private contain(operation: Promise<void>): void {
    operation.catch((cause: unknown) => {
      console.error('[abyss-documents] Unexpected annotation interaction controller failure', {
        cause,
      });
    });
  }
}

interface NeutralizationFocusTracker {
  restore(): void;
  settle(): void;
  stop(): void;
}

function trackNeutralizationFocus(
  initialTarget: HTMLElement | undefined,
  isFocusSink: AnnotationInteractionControllerOptions['isFocusSink'],
): NeutralizationFocusTracker | null {
  if (initialTarget?.isConnected !== true) return null;
  const document = initialTarget.ownerDocument;
  const owner = ownerWindow(initialTarget);
  const readerFocusSink = (target: EventTarget | null): boolean =>
    target instanceof owner.HTMLElement &&
    (target.matches('[data-document-viewport], [data-region="document"]') ||
      isFocusSink?.(target) === true);
  const userFocusTarget = (target: EventTarget | null): HTMLElement | null => {
    const candidate = focusableTarget(target, owner);
    if (
      candidate === null ||
      readerFocusSink(candidate) ||
      candidate.closest('[data-annotation-editor-popover][hidden]') !== null
    )
      return null;
    return candidate;
  };
  const initialFocusTarget =
    userFocusTarget(document.activeElement) ?? userFocusTarget(initialTarget);
  if (initialFocusTarget === null) return null;
  let target: HTMLElement = initialFocusTarget;
  let restoreFrame: number | null = null;
  let stopTimer: number | null = null;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    document.removeEventListener('focusin', onFocus, true);
    if (restoreFrame !== null) owner.cancelAnimationFrame(restoreFrame);
    if (stopTimer !== null) owner.clearTimeout(stopTimer);
    restoreFrame = null;
    stopTimer = null;
  };
  const restore = (): void => {
    if (stopped || !target.isConnected || document.activeElement === target) return;
    if (userFocusTarget(document.activeElement) !== null) return;
    target.focus({ preventScroll: true });
  };
  const scheduleRestore = (): void => {
    if (stopped || restoreFrame !== null) return;
    restoreFrame = owner.requestAnimationFrame(() => {
      restoreFrame = null;
      restore();
    });
  };
  const onFocus = (event: FocusEvent): void => {
    const candidate = userFocusTarget(event.target);
    if (candidate !== null) {
      target = candidate;
      return;
    }
    if (readerFocusSink(event.target)) scheduleRestore();
  };
  document.addEventListener('focusin', onFocus, true);
  return {
    restore,
    settle: () => {
      restore();
      if (stopped) return;
      if (stopTimer !== null) owner.clearTimeout(stopTimer);
      stopTimer = owner.setTimeout(stop, NATIVE_FOCUS_GUARD_MS);
    },
    stop,
  };
}

function shouldNeutralizeAnnotationFocus(
  target: AnnotationEditorTarget,
  focus: AnnotationFocus,
): boolean {
  return target.kind !== 'readonly' || focus.editable;
}

function sidebarAnnotationEditorOptions(
  focus: AnnotationFocus,
): { readonly sidebarInvokerRowId: string } | undefined {
  return focus.activation === undefined
    ? undefined
    : { sidebarInvokerRowId: focus.activation.rowId };
}

function isUsableClientPosition(
  position: { readonly x: number; readonly y: number } | undefined,
): position is { readonly x: number; readonly y: number } {
  return (
    position !== undefined &&
    Number.isFinite(position.x) &&
    Number.isFinite(position.y) &&
    (position.x !== 0 || position.y !== 0)
  );
}

function isAbortFailure(cause: unknown): boolean {
  return (
    typeof cause === 'object' && cause !== null && 'name' in cause && cause.name === 'AbortError'
  );
}

function activationSourceAborted(source: AnnotationActivationSource): boolean {
  return source.signal?.aborted === true;
}

function activationUnavailable(destroyed: boolean, source: AnnotationActivationSource): boolean {
  return destroyed || activationSourceAborted(source);
}

function annotationToolForType(
  type: DocumentAnnotation['type'],
): 'highlight' | 'ink' | 'freetext' | null {
  if (type === 'highlight') return 'highlight';
  if (type === 'ink') return 'ink';
  if (type === 'free-text') return 'freetext';
  return null;
}

function annotationIdentity(annotation: DocumentAnnotation): string {
  return annotation.identity.kind === 'stable'
    ? annotation.identity.id
    : annotation.identity.fingerprint;
}

function singleTargetAnnotation(target: AnnotationEditorTarget): DocumentAnnotation | null {
  if (target.kind === 'annotation' || target.kind === 'readonly') return target.annotation;
  if (target.kind === 'multiple' && target.annotations.length === 1)
    return target.annotations[0] ?? null;
  return null;
}

function selectionAnchor(selection: TextSelection): DOMRect {
  const rect = selection.clientRects[selection.clientRects.length - 1] ?? selection.clientRect;
  return new DOMRect(rect.left, rect.top, rect.width, rect.height);
}
