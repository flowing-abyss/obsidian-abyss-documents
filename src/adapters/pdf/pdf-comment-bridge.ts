import type {
  AnnotationFocus as PdfAnnotationFocus,
  AnnotationFocusActivation as PdfAnnotationFocusActivation,
  AnnotationFocusLease as PdfAnnotationFocusLease,
  AnnotationUpdate as PdfAnnotationUpdate,
} from '../../document-core/annotation-interaction.js';
import {
  asAnnotationId,
  type ConvertibleAnnotationType,
  type DocumentAnnotation,
} from '../../document-core/annotations.js';
import { ownerWindow } from '../../reader/owner-dom.js';
import { NO_FREE_TEXT_COMMENT } from './pdf-annotations.js';
import { annotationClientRect, frameAnnotation } from './pdf-frame.js';
import { PDFJS_ANNOTATION_EDITOR_PARAMS_TYPE } from './pdf-runtime.js';
export type {
  AnnotationFocus as PdfAnnotationFocus,
  AnnotationFocusActivation as PdfAnnotationFocusActivation,
  AnnotationFocusLease as PdfAnnotationFocusLease,
  AnnotationUpdate as PdfAnnotationUpdate,
} from '../../document-core/annotation-interaction.js';

const COMMENT_DIALOG_RESERVATION_TIMEOUT_MS = 2_000;
const ANNOTATION_FOCUS_READINESS_TIMEOUT_MS = 2_000;
const NATIVE_EDITOR_SELECTOR = '.highlightEditor[id], .inkEditor[id], .freeTextEditor[id]';
const ANNOTATION_FOCUS_SELECTOR = `${NATIVE_EDITOR_SELECTOR}, .annotationLayer [data-annotation-id]`;
const SELECTED_EDITOR_SELECTOR =
  '.annotationEditorLayer .selectedEditor[id], .annotationLayer .selectedEditor[data-annotation-id]';

interface PdfCommentData {
  readonly annotationType?: number | undefined;
  readonly color?: readonly number[] | undefined;
  readonly contentsObj?: { readonly str?: string | undefined } | undefined;
  readonly id?: string | undefined;
  readonly opacity?: number | undefined;
  readonly popupRef?: unknown;
  readonly richText?: unknown;
}

export interface PdfCommentEditor {
  readonly annotationElementId?: string | null | undefined;
  readonly color?: string | undefined;
  comment: unknown;
  readonly abyssTextStyle?: ConvertibleAnnotationType | null;
  setAbyssTextStyle?(style: ConvertibleAnnotationType, initial?: boolean): void;
  readonly annotationEditorType?: number | undefined;
  readonly editorType?: string | undefined;
  readonly elementBeforePopup?: Element | null | undefined;
  readonly mode?: number | undefined;
  readonly propertiesToUpdate?: readonly unknown[] | undefined;
  readonly uid?: string | undefined;
  editComment?(): Promise<void> | void;
  focusCommentButton?(): void;
  getData(): PdfCommentData;
  getNonHCMColor?(): ArrayLike<number> | null;
  select?(): void;
  setCommentButtonStates?(options: {
    readonly hasPopup: boolean;
    readonly selected: boolean;
  }): void;
}

interface PdfCommentUiManager {
  delete(): void;
  readonly firstSelectedEditor?: PdfCommentEditor | undefined;
  getEditor?(id: string): PdfCommentEditor | undefined;
  setSelected(editor: PdfCommentEditor): void;
  toggleSelected?(editor: PdfCommentEditor): void;
  updateParams(type: number, value: unknown): void;
}

interface NativeAnnotationBinding {
  readonly editor: PdfCommentEditor;
  readonly manager: PdfCommentUiManager;
}

interface AnnotationProjectionOptions {
  readonly manager: PdfCommentUiManager | null;
  readonly snapshot?: {
    readonly color: string | null;
    readonly data: PdfCommentData | null;
    readonly id: string;
  };
  readonly writable: boolean;
}

interface ReadyNativeEditor extends NativeAnnotationBinding {
  readonly node: HTMLElement;
}

export interface PdfCommentMutationFailure {
  readonly action:
    'change-style' | 'change-color' | 'delete-annotation' | 'delete-comment' | 'save-comment';
  readonly cause: unknown;
}

export interface PdfCommentBridgeOptions {
  readonly onColorChange?: ((color: string) => void) | undefined;
  readonly onFailure?: ((failure: PdfCommentMutationFailure) => void) | undefined;
  readonly onNativeMutation?: (() => void) | undefined;
}

export interface PdfCommentDialogReservation {
  readonly closed: Promise<PdfCommentDialogCloseReason>;
  readonly opened: Promise<DocumentAnnotation>;
}

export type PdfCommentDialogCloseReason =
  'blur' | 'click-away' | 'delete-annotation' | 'escape' | 'external' | 'focus-away';

interface PdfAnnotationFocusOptions {
  readonly activation?: PdfAnnotationFocusActivation | undefined;
  readonly clientPosition?: { readonly x: number; readonly y: number } | undefined;
  readonly editableOnly?: boolean;
  readonly editorUid?: string | undefined;
  readonly forceReadonly?: boolean;
  readonly includeSelectedPeers?: boolean;
  readonly preserveSelection?: boolean;
}

interface SelectedAnnotationFocusRequest {
  readonly activation?: PdfAnnotationFocusActivation | undefined;
  readonly clientPosition?: { readonly x: number; readonly y: number } | undefined;
  readonly editableOnly: boolean;
  readonly forceReadonly: boolean;
  readonly includeSelectedPeers: boolean;
}

interface ReadonlyNativeFocusRequest {
  readonly activation?: PdfAnnotationFocusActivation | undefined;
  readonly clientPosition?: { readonly x: number; readonly y: number } | undefined;
}

function annotationFocusEvent(request: {
  readonly activation?: PdfAnnotationFocusActivation | undefined;
  readonly annotations: readonly DocumentAnnotation[];
  readonly editable: boolean;
  readonly lease?: PdfAnnotationFocusLease | undefined;
  readonly position: { readonly x: number; readonly y: number };
}): PdfAnnotationFocus {
  return {
    ...(request.activation === undefined ? {} : { activation: request.activation }),
    annotations: request.annotations,
    editable: request.editable,
    ...(request.lease === undefined ? {} : { lease: request.lease }),
    position: request.position,
  };
}

interface PendingCommentDialogReservation extends PdfCommentDialogReservation {
  active: boolean;
  isOpen: boolean;
  settled: boolean;
  readonly seed: string;
  readonly clearOpenTimeout: () => void;
  readonly cleanup: () => void;
  readonly rejectClosed: (cause: unknown) => void;
  readonly rejectOpened: (cause: unknown) => void;
  readonly resolveClosed: (reason: PdfCommentDialogCloseReason) => void;
  readonly resolveOpened: (annotation: DocumentAnnotation) => void;
}

export interface PdfJsCommentManagerRuntime {
  readonly dialogElement: HTMLElement;
  addComment(annotation: unknown): void;
  destroy(): void;
  destroyPopup(): void;
  hideSidebar(): void;
  makeCommentColor(color: readonly number[] | null, opacity?: number): string | null;
  removeComments(ids: readonly string[]): void;
  selectComment(id: string): void;
  setSidebarUiManager(uiManager: unknown): void;
  showDialog(
    uiManager: unknown,
    editor: PdfCommentEditor,
    posX: number,
    posY: number,
    options?: { readonly height?: number | undefined },
  ): Promise<void>;
  showSidebar(annotations: readonly unknown[]): void;
  toggleCommentPopup(
    editor: PdfCommentEditor | null,
    isSelected?: boolean,
    visibility?: boolean,
    isEditable?: boolean,
    includeSelectedPeers?: boolean,
  ): void;
  updateComment(annotation: unknown): void;
  updatePopupColor(editor: PdfCommentEditor): void;
}

/** Headless structural seam consumed by pdfjs-dist 6.5.438's comment manager. */
export class PdfCommentBridge implements PdfJsCommentManagerRuntime {
  readonly dialogElement: HTMLElement;

  private readonly bindings = new Map<string, NativeAnnotationBinding>();
  private readonly bindingIds = new WeakMap<PdfCommentEditor, string>();
  private readonly comments = new Map<string, PdfCommentData>();
  private readonly fallbackIds = new WeakMap<object, string>();
  private readonly focusListeners = new Set<(focus: PdfAnnotationFocus | null) => void>();
  private hasPublishedFocus = false;
  private readonly focusProjections = new Map<string, DocumentAnnotation>();
  private readonly focusReadinessChecks = new Set<() => void>();
  private readonly readonlyAnnotationIds = new Set<string>();
  private readonly activeSelectedEditors: PdfCommentEditor[] = [];
  private activeSource: PdfCommentEditor | null = null;
  private activeSourceEditable = false;
  private activeIncludesSelectedPeers = false;
  private activeFocusLease: PdfAnnotationFocusLease | null = null;
  private activeFocusActivation: PdfAnnotationFocusActivation | undefined;
  private sidebarUiManager: PdfCommentUiManager | null = null;
  private activeDialogReservation: PendingCommentDialogReservation | null = null;
  private nextDialogReservation: PendingCommentDialogReservation | null = null;
  private nativeMutationDepth = 0;
  private persistenceDepth = 0;
  private persistenceFocusInvalidated = false;
  private readonly persistenceSelectedEditors: PdfCommentEditor[] = [];
  private popupDestroyRevision = 0;
  private fallbackIdSequence = 0;
  private disposed = false;
  private selectionObserver: MutationObserver | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly options: PdfCommentBridgeOptions = {},
  ) {
    this.dialogElement = ownerWindow(host).createDiv();
    this.dialogElement.dataset['pdfCommentBridge'] = '';
    this.dialogElement.hidden = true;
    host.append(this.dialogElement);
    const Observer = host.ownerDocument.defaultView?.MutationObserver;
    if (Observer !== undefined) {
      const observer = new Observer(() => {
        this.refreshAnnotationFocus();
      });
      observer.observe(host, {
        attributeFilter: ['class'],
        attributes: true,
        childList: true,
        subtree: true,
      });
      this.selectionObserver = observer;
    }
  }

  onAnnotationFocus(listener: (focus: PdfAnnotationFocus | null) => void): () => void {
    if (this.disposed) return () => undefined;
    this.focusListeners.add(listener);
    return () => this.focusListeners.delete(listener);
  }

  refreshAnnotationFocus(): void {
    const editor = this.activeSource;
    const manager = this.sidebarUiManager;
    if (this.disposed || editor === null || manager === null) return;
    if (this.deferOrReleaseFocus()) return;
    const selected = this.activeEditorsFromDom(manager, editor);
    if (selected.length === 0 || sameEditors(selected, this.activeSelectedEditors)) return;
    const source = selected.includes(editor) ? editor : selected[0];
    if (source === undefined) return;
    this.publishFocus(source, {
      activation: this.activeFocusActivation,
      anchor: popupAnchor(source)?.getBoundingClientRect(),
      includeSelectedPeers: this.activeIncludesSelectedPeers,
      isEditable: this.activeSourceEditable,
      isSelected: true,
    });
  }

  private deferOrReleaseFocus(): boolean {
    // PDF.js temporarily removes the selected editor while serializing the document.
    if (this.persistenceDepth > 0) return true;
    if (this.activeSourceIsMounted()) return false;
    return this.releaseActiveFocus();
  }

  private releaseActiveFocus(): boolean {
    if (this.activeSource === null) return false;
    const lease = this.activeFocusLease;
    if (lease === null) this.releasePopupState();
    else lease.release();
    this.emitFocus(null);
    return true;
  }

  private activeEditorsFromDom(
    manager: PdfCommentUiManager,
    editor: PdfCommentEditor,
  ): PdfCommentEditor[] {
    const selected = this.selectedEditorsFromDom(manager);
    return this.activeIncludesSelectedPeers
      ? selected
      : selected.filter((candidate) => candidate === editor);
  }

  beginPersistence(): void {
    if (this.disposed) return;
    if (this.persistenceDepth === 0)
      this.persistenceSelectedEditors.splice(
        0,
        this.persistenceSelectedEditors.length,
        ...this.activeSelectedEditors,
      );
    this.persistenceDepth += 1;
  }

  endPersistence(): void {
    if (this.persistenceDepth === 0) return;
    if (this.persistenceDepth > 1) {
      this.persistenceDepth -= 1;
      return;
    }
    try {
      if (!this.persistenceFocusInvalidated) return;
      this.restorePersistenceSelection();
    } finally {
      this.persistenceFocusInvalidated = false;
      this.persistenceSelectedEditors.splice(0);
      this.persistenceDepth = 0;
      this.refreshAnnotationFocus();
    }
  }

  private restorePersistenceSelection(): void {
    const [first, ...remaining] = this.persistenceSelectedEditors;
    const manager = this.sidebarUiManager;
    if (first === undefined || manager === null) return;
    if (remaining.length > 0 && manager.toggleSelected === undefined) return;
    manager.setSelected(first);
    for (const editor of remaining) manager.toggleSelected?.(editor);
    for (const editor of this.persistenceSelectedEditors)
      editor.setCommentButtonStates?.({ hasPopup: true, selected: true });
  }

  focusFromPointer(target: EventTarget | null, includeSelectedPeers = false): void {
    if (this.disposed) return;
    const owner = this.host.ownerDocument.defaultView;
    if (owner === null) return;
    const node = nativeEditorNode(target, owner);
    if (node === null) return;
    const manager = this.sidebarUiManager;
    const internalId = selectedEditorId(node);
    const editor = internalId.length === 0 ? undefined : manager?.getEditor?.(internalId);
    if (editor !== undefined) {
      this.publishFocus(editor, {
        anchor: node.getBoundingClientRect(),
        includeSelectedPeers,
        isEditable: true,
        isSelected: true,
      });
      return;
    }
    this.focusImportedNode(node);
  }

  private focusImportedNode(
    node: HTMLElement,
    clientPosition?: { readonly x: number; readonly y: number },
    activation?: PdfAnnotationFocusActivation,
  ): boolean {
    const internalId = selectedEditorId(node);
    const id = importedAnnotationId(node, internalId);
    if (id.length === 0 || !node.matches('.annotationLayer [data-annotation-id]')) return false;
    const position = firstClientPosition(node.getBoundingClientRect(), clientPosition);
    if (position === undefined) return false;
    this.activeFocusLease?.release();
    this.activeFocusActivation = undefined;
    this.emitFocus({
      ...(activation === undefined ? {} : { activation }),
      annotations: [
        mergeProjectedAnnotation(
          readOnlyAnnotationFromNode(node, id),
          this.focusProjections.get(id),
        ),
      ],
      editable: false,
      position,
    });
    return true;
  }

  async focusAnnotation(
    nativeId: string,
    signal?: AbortSignal,
    projected?: DocumentAnnotation,
    options: PdfAnnotationFocusOptions = {},
  ): Promise<boolean> {
    if (this.disposed || signal?.aborted === true) return false;
    const id = nativeId.trim();
    if (id.length === 0) return false;
    if (projected !== undefined) this.focusProjections.set(id, projected);
    try {
      if (this.tryFocusAnnotation(id, options)) return true;
      return await this.waitForAnnotationFocus(id, signal, options);
    } finally {
      if (projected !== undefined && this.focusProjections.get(id) === projected)
        this.focusProjections.delete(id);
    }
  }

  selectAnnotation(nativeId: string, editorUid?: string): boolean {
    if (this.disposed) return false;
    const id = nativeId.trim();
    if (id.length === 0) return false;
    const native = this.findReadyNativeEditorForAnnotation(id, editorUid, false);
    if (native === null || !isSupportedNativeEditor(native.editor)) return false;
    native.manager.setSelected(native.editor);
    return true;
  }

  resolveAnnotationAnchor(nativeId: string, editorUid?: string): DOMRect | null {
    if (this.disposed) return null;
    const id = nativeId.trim();
    if (id.length === 0) return null;
    const native = this.findReadyNativeEditorForAnnotation(id, editorUid, false);
    const node =
      native?.node ??
      Array.from(
        this.host.querySelectorAll<HTMLElement>('.annotationLayer [data-annotation-id]'),
      ).find((candidate) => candidate.dataset['annotationId'] === id) ??
      null;
    if (node?.isConnected !== true) return null;
    return annotationClientRect(node);
  }

  synchronizeAnnotationSelection(nativeId: string, editorUid?: string): boolean {
    if (this.disposed) return false;
    const id = nativeId.trim();
    if (id.length === 0) return false;
    const native = this.findReadyNativeEditorForAnnotation(id, editorUid, false);
    const node =
      native?.node ??
      Array.from(
        this.host.querySelectorAll<HTMLElement>('.annotationLayer [data-annotation-id]'),
      ).find((candidate) => candidate.dataset['annotationId'] === id) ??
      null;
    if (node?.isConnected !== true) return false;
    frameAnnotation(this.host, node);
    return true;
  }

  private waitForAnnotationFocus(
    id: string,
    signal: AbortSignal | undefined,
    options: PdfAnnotationFocusOptions,
  ): Promise<boolean> {
    const owner = this.host.ownerDocument.defaultView;
    if (owner === null) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (focused: boolean): void => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        owner.clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
        this.focusReadinessChecks.delete(check);
        resolve(focused);
      };
      const check = (): void => {
        if (this.disposed || signal?.aborted === true) finish(false);
        else if (this.tryFocusAnnotation(id, options)) finish(true);
      };
      const onAbort = (): void => {
        finish(false);
      };
      const observer = new owner.MutationObserver(check);
      const timeout = owner.setTimeout(() => {
        finish(false);
      }, ANNOTATION_FOCUS_READINESS_TIMEOUT_MS);
      observer.observe(this.host, {
        attributeFilter: ['class', 'data-annotation-id', 'id'],
        attributes: true,
        childList: true,
        subtree: true,
      });
      this.focusReadinessChecks.add(check);
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
    });
  }

  private tryFocusAnnotation(id: string, options: PdfAnnotationFocusOptions): boolean {
    this.applyRequestedCapability(id, options.forceReadonly === true);
    const lookupId = annotationFocusLookupId(id, options.editorUid);
    if (options.preserveSelection === true)
      return this.focusSelectedAnnotation(id, lookupId, {
        activation: options.activation,
        clientPosition: options.clientPosition,
        editableOnly: options.editableOnly === true,
        forceReadonly: options.forceReadonly === true,
        includeSelectedPeers: options.includeSelectedPeers === true,
      });
    const native = this.findReadyNativeEditorForAnnotation(id, options.editorUid, false);
    if (native !== null) return this.focusReadyNativeAnnotation(native, id, options);
    return options.editableOnly === true && options.forceReadonly !== true
      ? false
      : this.focusImportedAnnotation(id, options.clientPosition, options.activation);
  }

  private applyRequestedCapability(id: string, forceReadonly: boolean): void {
    if (!forceReadonly) {
      this.readonlyAnnotationIds.delete(id);
      return;
    }
    this.bindings.delete(id);
    this.readonlyAnnotationIds.add(id);
  }

  private focusReadyNativeAnnotation(
    native: ReadyNativeEditor,
    stableId: string,
    options: PdfAnnotationFocusOptions,
  ): boolean {
    if (options.forceReadonly === true)
      return this.focusReadonlyNativeAnnotation(native.editor, stableId, native.node, {
        activation: options.activation,
        clientPosition: options.clientPosition,
      });
    if (options.editableOnly === true && !isSupportedNativeEditor(native.editor)) return false;
    return this.focusWritableAnnotation(
      native,
      stableId,
      options.clientPosition,
      options.activation,
    );
  }

  private focusSelectedAnnotation(
    stableId: string,
    lookupId: string,
    request: SelectedAnnotationFocusRequest,
  ): boolean {
    const native = this.findReadyNativeEditorForAnnotation(stableId, lookupId, true);
    if (native === null) return false;
    if (request.forceReadonly)
      return this.focusReadonlyNativeAnnotation(native.editor, stableId, native.node, {
        activation: request.activation,
        clientPosition: request.clientPosition,
      });
    if (request.editableOnly && !isSupportedNativeEditor(native.editor)) return false;
    this.clearBindingsForEditor(native.editor);
    this.bindingIds.set(native.editor, stableId);
    return this.publishFocus(native.editor, {
      activation: request.activation,
      anchor: native.node.getBoundingClientRect(),
      clientPosition: request.clientPosition,
      includeSelectedPeers: request.includeSelectedPeers,
      isEditable: true,
      isSelected: true,
    });
  }

  private focusReadonlyNativeAnnotation(
    editor: PdfCommentEditor,
    stableId: string,
    node: HTMLElement,
    request: ReadonlyNativeFocusRequest,
  ): boolean {
    const position = firstClientPosition(node.getBoundingClientRect(), request.clientPosition);
    if (position === undefined) return false;
    this.activeFocusLease?.release();
    this.activeFocusActivation = request.activation;
    this.clearBindingsForEditor(editor);
    this.bindingIds.set(editor, stableId);
    this.activeSource = editor;
    this.activeSourceEditable = false;
    this.replaceActiveSelectedEditors([editor]);
    setFocusedCommentButton(editor);
    this.emitFocus({
      ...(request.activation === undefined ? {} : { activation: request.activation }),
      annotations: [
        this.annotationFromEditor(editor, editorComment(editor), {
          manager: null,
          writable: false,
        }),
      ],
      editable: false,
      position,
    });
    return true;
  }

  private findReadyNativeEditor(id: string, selectedOnly: boolean): ReadyNativeEditor | null {
    const manager = this.sidebarUiManager;
    if (manager?.getEditor === undefined) return null;
    for (const node of Array.from(
      this.host.querySelectorAll<HTMLElement>(NATIVE_EDITOR_SELECTOR),
    )) {
      if (!nativeEditorNodeIsEligible(node, selectedOnly)) continue;
      const domId = selectedEditorId(node);
      if (domId.length === 0) continue;
      const editor = manager.getEditor(domId);
      if (editor === undefined) continue;
      if (!readyEditorIncludes(editor, domId, id)) continue;
      return { editor, manager, node };
    }
    return null;
  }

  private findReadyNativeEditorForAnnotation(
    stableId: string,
    editorUid: string | undefined,
    selectedOnly: boolean,
  ): ReadyNativeEditor | null {
    const preferredId = annotationFocusLookupId(stableId, editorUid);
    const preferred = this.findReadyNativeEditor(preferredId, selectedOnly);
    if (preferred !== null || preferredId === stableId) return preferred;
    return this.findReadyNativeEditor(stableId, selectedOnly);
  }

  private focusImportedAnnotation(
    id: string,
    clientPosition?: { readonly x: number; readonly y: number },
    activation?: PdfAnnotationFocusActivation,
  ): boolean {
    const imported = Array.from(
      this.host.querySelectorAll<HTMLElement>('.annotationLayer [data-annotation-id]'),
    ).find((node) => node.dataset['annotationId'] === id);
    if (imported === undefined) return false;
    return this.focusImportedNode(imported, clientPosition, activation);
  }

  private focusWritableAnnotation(
    native: ReadyNativeEditor,
    stableId: string,
    clientPosition?: { readonly x: number; readonly y: number },
    activation?: PdfAnnotationFocusActivation,
  ): boolean {
    const { editor, manager, node } = native;
    const position = focusedEditorPosition(editor, node, clientPosition);
    if (position === undefined) return false;
    this.activeFocusLease?.release();
    this.clearBindingsForEditor(editor);
    this.bindingIds.set(editor, stableId);
    manager.setSelected(editor);
    const editable = isSupportedNativeEditor(editor);
    const annotation = this.annotationFromEditor(editor, editorComment(editor), {
      manager: writableManager(editable, manager),
      writable: editable,
    });
    if (editable) this.retainActiveBinding(editor, activation);
    else {
      this.activeSource = editor;
      this.activeFocusActivation = activation;
    }
    setFocusedCommentButton(editor);
    this.emitFocus({
      ...(activation === undefined ? {} : { activation }),
      annotations: [annotation],
      editable,
      position,
    });
    return true;
  }

  reserveNextDialog(seed: string, signal?: AbortSignal): PdfCommentDialogReservation {
    if (this.disposed) throw new DOMException('PDF comment bridge disposed.', 'InvalidStateError');
    if (this.nextDialogReservation !== null) {
      this.cancelReservation(
        this.nextDialogReservation,
        new DOMException('The PDF comment reservation was superseded.', 'AbortError'),
      );
    }
    const opened = deferred<DocumentAnnotation>();
    const closed = deferred<PdfCommentDialogCloseReason>();
    void opened.promise.catch(() => undefined);
    void closed.promise.catch(() => undefined);
    const owner = this.dialogElement.ownerDocument.defaultView;
    let timeoutId: number | null = null;
    const clearOpenTimeout = (): void => {
      if (timeoutId === null) return;
      owner?.clearTimeout(timeoutId);
      timeoutId = null;
    };
    const onAbort = (): void => {
      this.cancelReservation(reservation, abortReason(signal));
    };
    const reservation: PendingCommentDialogReservation = {
      active: false,
      isOpen: false,
      settled: false,
      seed,
      clearOpenTimeout,
      opened: opened.promise,
      closed: closed.promise,
      cleanup: () => {
        clearOpenTimeout();
        signal?.removeEventListener('abort', onAbort);
      },
      rejectClosed: closed.reject,
      rejectOpened: opened.reject,
      resolveOpened: opened.resolve,
      resolveClosed: closed.resolve,
    };
    this.nextDialogReservation = reservation;
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    if (!reservation.settled) {
      timeoutId =
        owner?.setTimeout(() => {
          this.cancelReservation(
            reservation,
            new DOMException('The PDF comment dialog did not open in time.', 'TimeoutError'),
          );
        }, COMMENT_DIALOG_RESERVATION_TIMEOUT_MS) ?? null;
    }
    return reservation;
  }

  // eslint-disable-next-line max-params -- exact upstream PDF.js callback signature
  async showDialog(
    uiManager: unknown,
    editor: PdfCommentEditor,
    posX: number,
    posY: number,
    _options?: { readonly height?: number | undefined },
  ): Promise<void> {
    const reservation = this.nextDialogReservation;
    try {
      if (this.disposed)
        throw new DOMException('PDF comment bridge disposed.', 'InvalidStateError');
      const manager = isPdfCommentUiManager(uiManager) ? uiManager : this.sidebarUiManager;
      this.nextDialogReservation = null;
      if (reservation !== null) {
        reservation.clearOpenTimeout();
        reservation.active = true;
        this.activeDialogReservation = reservation;
        this.commitReservedSelection(reservation, editor, manager);
        return;
      }
      this.publishFocus(editor, {
        anchor: { bottom: posY, left: posX },
        isEditable: true,
        isSelected: true,
      });
    } catch (cause) {
      const failure = asError(cause);
      if (reservation !== null) this.cancelReservation(reservation, failure);
      console.error('[abyss-documents] Failed to normalize PDF annotation comment', {
        cause: failure,
      });
    }
  }

  private commitReservedSelection(
    reservation: PendingCommentDialogReservation,
    editor: PdfCommentEditor,
    manager: PdfCommentUiManager | null,
  ): void {
    if (
      manager === null ||
      !isSupportedNativeEditor(editor) ||
      editor.editorType === 'freetext' ||
      !this.mutate('save-comment', () => {
        editor.comment = reservation.seed;
      })
    ) {
      throw new DOMException(
        'The PDF selection comment could not be persisted.',
        'InvalidStateError',
      );
    }
    const annotation = this.annotationFromEditor(editor, reservation.seed, {
      manager,
      writable: true,
    });
    this.retainActiveBinding(editor);
    reservation.isOpen = true;
    reservation.resolveOpened(annotation);
    this.closeReservation(reservation, 'external');
  }

  nativeEditorIds(uiManager?: unknown): ReadonlySet<string> {
    const ids = new Set<string>();
    const manager = isPdfCommentUiManager(uiManager) ? uiManager : this.sidebarUiManager;
    const selected = manager?.firstSelectedEditor;
    if (selected !== undefined) {
      const selectedId = editorRuntimeId(selected);
      if (selectedId.length > 0) ids.add(selectedId);
    }
    for (const node of Array.from(
      this.host.querySelectorAll<HTMLElement>(NATIVE_EDITOR_SELECTOR),
    )) {
      const id = node.id.trim();
      if (id.length === 0) continue;
      ids.add(id);
      const resolved = manager?.getEditor?.(id);
      if (resolved !== undefined) ids.add(editorRuntimeId(resolved));
    }
    return ids;
  }

  normalizeCreatedAnnotation(uiManager: unknown): DocumentAnnotation | null {
    const manager = isPdfCommentUiManager(uiManager) ? uiManager : this.sidebarUiManager;
    if (manager === null) return null;
    const editor =
      manager.firstSelectedEditor ??
      this.firstSelectedEditor(manager) ??
      this.uniqueSupportedNativeEditor(manager);
    if (editor === undefined || !isSupportedNativeEditor(editor)) return null;
    const annotation = this.annotationFromEditor(editor, editorComment(editor), {
      manager,
      writable: true,
    });
    this.retainActiveBinding(editor);
    return annotation;
  }

  normalizeSelectionHighlight(
    uiManager: unknown,
    existingIds: ReadonlySet<string> = new Set(),
    style?: ConvertibleAnnotationType,
  ): DocumentAnnotation | null {
    const manager = isPdfCommentUiManager(uiManager) ? uiManager : this.sidebarUiManager;
    if (manager === null) return null;
    const editor = this.createdSelectionHighlight(manager, existingIds);
    if (editor === undefined) return null;
    const color = selectionHighlightColor(editor);
    const id = editorPublicId(editor);
    if (color === null || id === undefined) return null;
    if (style !== undefined && style !== 'highlight') {
      if (editor.setAbyssTextStyle === undefined) throw new Error('Text markup style unavailable.');
      editor.setAbyssTextStyle(style, true);
    }
    manager.setSelected(editor);
    const annotation = this.annotationFromEditor(editor, editorPublicComment(editor), {
      manager,
      snapshot: { color, data: null, id },
      writable: true,
    });
    this.retainActiveBinding(editor);
    return annotation;
  }

  private createdSelectionHighlight(
    manager: PdfCommentUiManager,
    existingIds: ReadonlySet<string>,
  ): PdfCommentEditor | undefined {
    const candidates = new Map<string, PdfCommentEditor>();
    const selected = manager.firstSelectedEditor ?? this.firstSelectedEditor(manager);
    if (selected !== undefined) addSelectionHighlightCandidate(candidates, selected, existingIds);
    if (manager.getEditor === undefined)
      return candidates.size === 1 ? candidates.values().next().value : undefined;
    for (const node of Array.from(
      this.host.querySelectorAll<HTMLElement>(NATIVE_EDITOR_SELECTOR),
    )) {
      const id = node.id.trim();
      if (id.length === 0 || existingIds.has(id)) continue;
      const editor = manager.getEditor(id);
      if (editor !== undefined) addSelectionHighlightCandidate(candidates, editor, existingIds);
    }
    return candidates.size === 1 ? candidates.values().next().value : undefined;
  }

  private uniqueSupportedNativeEditor(manager: PdfCommentUiManager): PdfCommentEditor | undefined {
    if (manager.getEditor === undefined) return undefined;
    const candidates = new Map<string, PdfCommentEditor>();
    for (const node of Array.from(
      this.host.querySelectorAll<HTMLElement>(NATIVE_EDITOR_SELECTOR),
    )) {
      const id = node.id.trim();
      if (id.length === 0) continue;
      const editor = manager.getEditor(id);
      if (editor === undefined || !isSupportedNativeEditor(editor)) continue;
      candidates.set(editorRuntimeId(editor), editor);
    }
    return candidates.size === 1 ? candidates.values().next().value : undefined;
  }

  nativeEditorUidForAnnotation(annotationId: string): string | null {
    const id = annotationId.trim();
    const editor = this.bindingForAnnotation(id)?.editor;
    const uid = editor?.uid?.trim();
    return uid === undefined || uid.length === 0 ? null : uid;
  }

  updateAnnotations(update: PdfAnnotationUpdate): boolean {
    const bindings = this.resolveBindings(update.annotations);
    if (bindings?.length !== 1) return false;
    const binding = bindings[0];
    if (binding === undefined) return false;
    const style = update.textStyle;
    if (style !== undefined) return this.updateStyle(binding.editor, style);
    if (update.comment === undefined)
      return update.color === undefined || this.updateColors(bindings, update.color);
    if (binding.editor.editorType === 'freetext' || binding.editor.mode === 3) return false;
    return update.color === undefined
      ? this.updateComments(bindings, update.comment)
      : this.updateAnnotationAtomically(binding, update.color, update.comment);
  }

  private updateStyle(editor: PdfCommentEditor, style: ConvertibleAnnotationType): boolean {
    if (editor.abyssTextStyle == null || editor.setAbyssTextStyle === undefined) return false;
    return this.mutate('change-style', () => {
      editor.setAbyssTextStyle?.(style);
    });
  }

  private updateAnnotationAtomically(
    binding: NativeAnnotationBinding,
    color: string,
    comment: string,
  ): boolean {
    const parameter = annotationColorParameter(binding.editor);
    const previousColor = selectionHighlightColor(binding.editor);
    if (parameter === null || previousColor === null) return false;
    const previousComment = binding.editor.comment;
    let action: PdfCommentMutationFailure['action'] = 'change-color';
    this.nativeMutationDepth += 1;
    try {
      binding.manager.setSelected(binding.editor);
      binding.manager.updateParams(parameter, color);
      action = 'save-comment';
      binding.editor.comment = comment;
    } catch (cause) {
      try {
        binding.manager.setSelected(binding.editor);
        binding.manager.updateParams(parameter, previousColor);
      } catch {
        // The original mutation failure remains the actionable boundary.
      }
      try {
        binding.editor.comment = previousComment;
      } catch {
        // The original mutation failure remains the actionable boundary.
      }
      this.options.onFailure?.({ action, cause });
      return false;
    } finally {
      this.nativeMutationDepth -= 1;
    }
    this.options.onColorChange?.(color);
    this.options.onNativeMutation?.();
    return true;
  }

  private updateColors(bindings: readonly NativeAnnotationBinding[], color: string): boolean {
    const changes: Array<{
      readonly binding: NativeAnnotationBinding;
      readonly parameter: number;
    }> = [];
    for (const binding of bindings) {
      const parameter = annotationColorParameter(binding.editor);
      if (parameter === null) return false;
      changes.push({ binding, parameter });
    }
    for (const { binding, parameter } of changes) {
      if (
        !this.mutate('change-color', () => {
          binding.manager.setSelected(binding.editor);
          binding.manager.updateParams(parameter, color);
        })
      )
        return false;
    }
    this.options.onColorChange?.(color);
    return true;
  }

  private updateComments(bindings: readonly NativeAnnotationBinding[], comment: string): boolean {
    for (const { editor } of bindings) {
      if (
        !this.mutate('save-comment', () => {
          editor.comment = comment;
        })
      )
        return false;
    }
    return true;
  }

  deleteAnnotations(annotations: readonly DocumentAnnotation[]): boolean {
    const bindings = this.resolveBindings(annotations);
    if (bindings?.length !== 1) return false;
    return this.mutate('delete-annotation', () => {
      for (const { editor, manager } of bindings) {
        manager.setSelected(editor);
        manager.delete();
      }
    });
  }

  private resolveBindings(
    annotations: readonly DocumentAnnotation[],
  ): readonly NativeAnnotationBinding[] | null {
    const bindings = annotations.map((annotation) => {
      const id = stableAnnotationId(annotation);
      return id === null ? undefined : (this.bindingForAnnotation(id) ?? undefined);
    });
    return bindings.some((binding) => binding === undefined)
      ? null
      : (bindings as readonly NativeAnnotationBinding[]);
  }

  private bindingForAnnotation(id: string): NativeAnnotationBinding | null {
    if (this.readonlyAnnotationIds.has(id)) return null;
    const live = this.findReadyNativeEditor(id, false);
    if (live !== null) return this.rememberLiveBinding(id, live);
    const cached = this.bindings.get(id);
    return cached === undefined ? null : this.mountedCachedBinding(cached);
  }

  private mountedCachedBinding(cached: NativeAnnotationBinding): NativeAnnotationBinding | null {
    const manager = this.sidebarUiManager;
    if (manager === null || cached.manager !== manager) return null;
    const runtimeId = cached.editor.uid?.trim();
    if (runtimeId === undefined || runtimeId.length === 0) return null;
    const mounted = this.findReadyNativeEditor(runtimeId, false);
    return mounted?.editor === cached.editor ? cached : null;
  }

  private rememberLiveBinding(id: string, live: ReadyNativeEditor): NativeAnnotationBinding {
    this.clearBindingsForEditor(live.editor);
    this.bindings.set(id, live);
    this.bindingIds.set(live.editor, id);
    return live;
  }

  toggleCommentPopup(
    editor: PdfCommentEditor | null,
    isSelected = false,
    visibility?: boolean,
    isEditable = true,
  ): void {
    if (visibility === true && !isSelected) return;
    if (editor === null) {
      this.destroyPopup();
      return;
    }
    if (visibility === false) {
      this.destroyPopup();
      return;
    }
    this.publishFocus(editor, {
      activation: this.activeSource === editor ? this.activeFocusActivation : undefined,
      anchor: popupAnchor(editor)?.getBoundingClientRect(),
      includeSelectedPeers: isSelected,
      isEditable,
      isSelected,
    });
  }

  private publishFocus(
    editor: PdfCommentEditor,
    request: {
      readonly activation?: PdfAnnotationFocusActivation | undefined;
      readonly anchor?: Pick<DOMRect, 'bottom' | 'left'> | undefined;
      readonly clientPosition?: { readonly x: number; readonly y: number } | undefined;
      readonly includeSelectedPeers?: boolean | undefined;
      readonly isEditable: boolean;
      readonly isSelected: boolean;
    },
  ): boolean {
    const {
      activation,
      anchor,
      clientPosition,
      includeSelectedPeers = false,
      isEditable,
      isSelected,
    } = request;
    const position = firstClientPosition(anchor, clientPosition);
    if (position === undefined) return false;
    this.activeFocusLease?.release();
    this.activeFocusActivation = activation;
    this.popupDestroyRevision += 1;
    this.activeSourceEditable = isEditable;
    const manager = this.sidebarUiManager;
    const selected = this.selectedEditors(editor, isSelected, manager, includeSelectedPeers);
    const editable = isWritableFocus(selected, manager, isSelected, isEditable);
    const sources = selected.length > 0 ? selected : [editor];
    this.clearWritableBindings(editable, sources);
    const annotations = sources.map((source) =>
      this.annotationFromEditor(source, editorComment(source), {
        manager: editable ? manager : null,
        writable: editable,
      }),
    );
    if (editable && manager !== null) this.retainActiveBinding(editor, activation);
    else {
      this.activeSource = editor;
      this.activeFocusActivation = activation;
    }
    this.activeIncludesSelectedPeers = includeSelectedPeers;
    this.replaceActiveSelectedEditors(sources);
    editor.setCommentButtonStates?.({ hasPopup: true, selected: isSelected });
    const lease = editable ? this.createFocusLease() : undefined;
    this.emitFocus(annotationFocusEvent({ activation, annotations, editable, lease, position }));
    return true;
  }

  private selectedEditors(
    editor: PdfCommentEditor,
    isSelected: boolean,
    manager: PdfCommentUiManager | null,
    includeSelectedPeers: boolean,
  ): readonly PdfCommentEditor[] {
    if (!includeSelectedPeers || !isSelected || manager?.getEditor === undefined) return [editor];
    const selected = this.selectedEditorsFromDom(manager);
    const seen = new Set(selected);
    if (!seen.has(editor)) selected.unshift(editor);
    return selected;
  }

  private selectedEditorsFromDom(manager: PdfCommentUiManager): PdfCommentEditor[] {
    if (manager.getEditor === undefined) return [];
    const selected: PdfCommentEditor[] = [];
    const seen = new Set<PdfCommentEditor>();
    for (const node of Array.from(
      this.host.querySelectorAll<HTMLElement>(SELECTED_EDITOR_SELECTOR),
    )) {
      const id = selectedEditorId(node);
      const resolved = id.length === 0 ? undefined : manager.getEditor(id);
      if (resolved === undefined || seen.has(resolved)) continue;
      seen.add(resolved);
      selected.push(resolved);
    }
    return selected;
  }

  private firstSelectedEditor(manager: PdfCommentUiManager): PdfCommentEditor | undefined {
    if (manager.getEditor === undefined) return undefined;
    for (const node of Array.from(
      this.host.querySelectorAll<HTMLElement>(SELECTED_EDITOR_SELECTOR),
    )) {
      const id = selectedEditorId(node);
      const resolved = id.length === 0 ? undefined : manager.getEditor(id);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }

  private emitFocus(focus: PdfAnnotationFocus | null): void {
    this.hasPublishedFocus = focus !== null;
    for (const listener of [...this.focusListeners]) listener(focus);
  }

  destroyPopup(): void {
    if (this.activeDialogReservation !== null || this.nativeMutationDepth > 0) return;
    if (this.persistenceDepth > 0) {
      this.persistenceFocusInvalidated = true;
      return;
    }
    // PDF.js also destroys an absent popup while selecting a native editor.
    const hadPublishedFocus = this.hasPublishedFocus;
    const lease = this.activeFocusLease;
    if (lease !== null) {
      if (this.activeSourceIsMounted()) return;
      lease.release();
      if (hadPublishedFocus) this.emitFocus(null);
      return;
    }
    this.releasePopupState();
    if (hadPublishedFocus) this.emitFocus(null);
  }

  private releasePopupState(): void {
    this.hasPublishedFocus = false;
    this.popupDestroyRevision += 1;
    this.activeSource?.setCommentButtonStates?.({ hasPopup: false, selected: false });
    this.activeSource = null;
    this.activeSourceEditable = false;
    this.activeIncludesSelectedPeers = false;
    this.activeFocusActivation = undefined;
    this.activeSelectedEditors.splice(0);
  }

  private createFocusLease(): PdfAnnotationFocusLease {
    let active = true;
    const lease: PdfAnnotationFocusLease = {
      release: () => {
        if (!active) return;
        active = false;
        if (this.activeFocusLease !== lease) return;
        this.activeFocusLease = null;
        this.releasePopupState();
      },
    };
    this.activeFocusLease = lease;
    return lease;
  }

  private activeSourceIsMounted(): boolean {
    const source = this.activeSource;
    const manager = this.sidebarUiManager;
    if (source === null || manager === null) return false;
    if (!this.activeSourceEditable) return this.readonlySourceIsMounted(source);
    const runtimeId = source.uid?.trim();
    if (runtimeId === undefined || runtimeId.length === 0) return false;
    return this.findReadyNativeEditor(runtimeId, false)?.editor === source;
  }

  private readonlySourceIsMounted(source: PdfCommentEditor): boolean {
    const runtimeId = source.uid?.trim();
    if (runtimeId === undefined || runtimeId.length === 0) return true;
    const anchor = source.elementBeforePopup;
    return anchor instanceof ownerWindow(this.host).Element && this.host.contains(anchor);
  }

  private retainActiveBinding(
    editor: PdfCommentEditor,
    activation?: PdfAnnotationFocusActivation,
  ): void {
    this.activeSource = editor;
    this.activeSourceEditable = true;
    this.activeIncludesSelectedPeers = false;
    this.activeFocusActivation = activation;
    this.replaceActiveSelectedEditors([editor]);
  }

  private clearBindingsForEditor(editor: PdfCommentEditor): void {
    for (const [id, binding] of this.bindings) {
      if (binding.editor === editor) this.bindings.delete(id);
    }
  }

  private clearWritableBindings(editable: boolean, editors: readonly PdfCommentEditor[]): void {
    if (!editable) return;
    for (const editor of editors) this.clearBindingsForEditor(editor);
  }

  private replaceActiveSelectedEditors(editors: readonly PdfCommentEditor[]): void {
    this.activeSelectedEditors.splice(0, this.activeSelectedEditors.length, ...editors);
  }

  makeCommentColor(color: readonly number[] | null, opacity = 1): string | null {
    if (color === null || color.length < 3) return null;
    const [red = 0, green = 0, blue = 0] = color;
    return `rgb(${clampByte(red)} ${clampByte(green)} ${clampByte(blue)} / ${clampOpacity(opacity)})`;
  }

  setSidebarUiManager(uiManager: unknown): void {
    const manager = isPdfCommentUiManager(uiManager) ? uiManager : null;
    if (this.sidebarUiManager !== null && manager !== this.sidebarUiManager)
      this.releaseActiveFocus();
    this.sidebarUiManager = manager;
    for (const check of [...this.focusReadinessChecks]) check();
  }

  showSidebar(annotations: readonly unknown[]): void {
    this.comments.clear();
    for (const annotation of annotations) this.storeComment(annotation);
    this.dialogElement.dataset['sidebarVisible'] = 'true';
    this.updateCommentCount();
  }

  hideSidebar(): void {
    this.dialogElement.dataset['sidebarVisible'] = 'false';
  }

  removeComments(ids: readonly string[]): void {
    for (const id of ids) this.comments.delete(id);
    if (ids.includes(this.dialogElement.dataset['selectedCommentId'] ?? '')) {
      delete this.dialogElement.dataset['selectedCommentId'];
    }
    this.updateCommentCount();
  }

  selectComment(id: string): void {
    if (this.comments.has(id)) this.dialogElement.dataset['selectedCommentId'] = id;
  }

  addComment(annotation: unknown): void {
    this.storeComment(annotation);
    this.updateCommentCount();
  }

  updateComment(annotation: unknown): void {
    this.storeComment(annotation);
    this.updateCommentCount();
  }

  updatePopupColor(editor: PdfCommentEditor): void {
    if (this.activeSource !== editor || this.nativeMutationDepth > 0) return;
    this.publishFocus(editor, {
      activation: this.activeFocusActivation,
      anchor: popupAnchor(editor)?.getBoundingClientRect(),
      isEditable: true,
      isSelected: true,
    });
  }

  destroy(): void {
    if (this.disposed) return;
    this.resetManagerLifecycle(new DOMException('PDF comment manager destroyed.', 'AbortError'));
  }

  dispose(): boolean {
    if (this.disposed) return true;
    try {
      const failure = new DOMException('PDF comment bridge disposed.', 'AbortError');
      this.resetManagerLifecycle(failure);
      this.disposed = true;
      this.selectionObserver?.disconnect();
      this.selectionObserver = null;
      for (const check of [...this.focusReadinessChecks]) check();
      this.focusListeners.clear();
      this.dialogElement.remove();
      return true;
    } catch {
      return false;
    }
  }

  private resetManagerLifecycle(failure: Error): void {
    if (this.nextDialogReservation !== null)
      this.cancelReservation(this.nextDialogReservation, failure);
    if (this.activeDialogReservation !== null)
      this.cancelReservation(this.activeDialogReservation, failure);
    this.sidebarUiManager = null;
    this.comments.clear();
    this.updateCommentCount();
    delete this.dialogElement.dataset['selectedCommentId'];
    this.dialogElement.dataset['sidebarVisible'] = 'false';
    if (this.activeFocusLease === null) this.releasePopupState();
    else this.activeFocusLease.release();
    this.emitFocus(null);
    this.bindings.clear();
    this.readonlyAnnotationIds.clear();
    this.persistenceDepth = 0;
    this.persistenceFocusInvalidated = false;
    this.persistenceSelectedEditors.splice(0);
  }

  private closeReservation(
    reservation: PendingCommentDialogReservation,
    reason: PdfCommentDialogCloseReason,
  ): void {
    if (reservation.settled) return;
    reservation.settled = true;
    reservation.cleanup();
    if (this.activeDialogReservation === reservation) this.activeDialogReservation = null;
    reservation.resolveClosed(reason);
  }

  private cancelReservation(reservation: PendingCommentDialogReservation, cause: Error): void {
    if (reservation.settled) return;
    reservation.settled = true;
    reservation.cleanup();
    if (this.nextDialogReservation === reservation) this.nextDialogReservation = null;
    if (this.activeDialogReservation === reservation) this.activeDialogReservation = null;
    if (!reservation.isOpen) reservation.rejectOpened(cause);
    reservation.rejectClosed(cause);
  }

  private storeComment(value: unknown): void {
    if (!isCommentData(value)) return;
    if (value.popupRef === false || value.contentsObj?.str === '') this.comments.delete(value.id);
    else this.comments.set(value.id, value);
  }

  private updateCommentCount(): void {
    this.dialogElement.dataset['commentCount'] = String(this.comments.size);
  }

  private mutate(action: PdfCommentMutationFailure['action'], mutation: () => void): boolean {
    this.nativeMutationDepth += 1;
    try {
      mutation();
      this.options.onNativeMutation?.();
      return true;
    } catch (cause) {
      this.options.onFailure?.({ action, cause });
      return false;
    } finally {
      this.nativeMutationDepth -= 1;
    }
  }

  private annotationFromEditor(
    editor: PdfCommentEditor,
    comment: string,
    options: AnnotationProjectionOptions,
  ): DocumentAnnotation {
    const { manager, snapshot, writable } = options;
    const data = snapshot === undefined ? editorData(editor) : snapshot.data;
    const id =
      firstNonEmpty(
        this.bindingIds.get(editor),
        snapshot?.id,
        editor.annotationElementId ?? undefined,
        data?.id,
        editor.uid,
      ) ?? this.fallbackId(editor);
    const capability = writable
      ? ({ available: true } as const)
      : ({
          available: false,
          reason: {
            code: 'unsupported-annotation',
            message: annotationReadOnlyReason(editor),
          },
        } as const);
    const type = annotationType(editor);
    const commentCapability = type === 'free-text' ? NO_FREE_TEXT_COMMENT : capability;
    const annotation: DocumentAnnotation = {
      anchor: {
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 0, y: 0 } },
        kind: 'fixed-page',
        pageIndex: annotationPageIndex(editor),
      },
      author: '',
      capabilities: {
        color: capability,
        comment: commentCapability,
        conversions: nativeConversions(editor, capability),
        deletion: capability,
        geometry: capability,
        metadata: commentCapability,
      },
      color: projectedAnnotationColor(editor, snapshot),
      comment,
      createdAt: null,
      identity: { id: asAnnotationId(id), kind: 'stable' },
      links: [],
      modifiedAt: null,
      selectedText: null,
      tags: [],
      type,
    };
    if (writable && manager !== null) {
      this.bindings.set(id, { editor, manager });
      this.bindingIds.set(editor, id);
    }
    return mergeProjectedAnnotation(annotation, this.focusProjections.get(id));
  }

  private fallbackId(editor: PdfCommentEditor): string {
    const existing = this.fallbackIds.get(editor);
    if (existing !== undefined) return existing;
    const id = `pdf-comment-${String(++this.fallbackIdSequence)}`;
    this.fallbackIds.set(editor, id);
    return id;
  }
}

function nativeEditorNode(
  target: EventTarget | null,
  owner: { readonly Element: typeof Element },
): HTMLElement | null {
  if (!(target instanceof owner.Element)) return null;
  if (target.closest('a, button, input, select, textarea') !== null) return null;
  const node = target.closest<HTMLElement>(ANNOTATION_FOCUS_SELECTOR);
  if (node === null) return null;
  if (node.matches(NATIVE_EDITOR_SELECTOR) && node.closest('.annotationEditorLayer') === null)
    return null;
  return node;
}

function sameEditors(
  left: readonly PdfCommentEditor[],
  right: readonly PdfCommentEditor[],
): boolean {
  return left.length === right.length && left.every((editor, index) => editor === right[index]);
}

function editorComment(editor: PdfCommentEditor): string {
  return editorData(editor)?.contentsObj?.str ?? '';
}

function readyEditorIds(
  editor: PdfCommentEditor,
): { readonly annotation: string; readonly runtime: string } | null {
  // getData serializes native annotations; mounted identity lookup needs no snapshot.
  const nativeId = firstNonEmpty(editor.annotationElementId ?? undefined);
  const uid = firstNonEmpty(editor.uid);
  if (nativeId !== undefined && uid !== undefined) return { annotation: nativeId, runtime: uid };
  const data = editorData(editor);
  const annotation = firstNonEmpty(editor.annotationElementId ?? undefined, data?.id, editor.uid);
  const runtime = firstNonEmpty(editor.uid, data?.id, editor.annotationElementId ?? undefined);
  return annotation === undefined || runtime === undefined ? null : { annotation, runtime };
}

function editorIdsInclude(
  ids: { readonly annotation: string; readonly runtime: string },
  domId: string,
  requestedId: string,
): boolean {
  return domId === requestedId || ids.runtime === requestedId || ids.annotation === requestedId;
}

function readyEditorIncludes(
  editor: PdfCommentEditor,
  domId: string,
  requestedId: string,
): boolean {
  const ids = readyEditorIds(editor);
  return ids !== null && editorIdsInclude(ids, domId, requestedId);
}

function nativeEditorNodeIsEligible(node: HTMLElement, selectedOnly: boolean): boolean {
  return !selectedOnly || node.classList.contains('selectedEditor');
}

function editorData(editor: PdfCommentEditor): PdfCommentData | null {
  try {
    return editor.getData();
  } catch {
    return null;
  }
}

function editorRuntimeId(editor: PdfCommentEditor): string {
  return (
    firstNonEmpty(editor.uid, editor.annotationElementId ?? undefined) ??
    editorData(editor)?.id ??
    ''
  );
}

function writableManager(
  editable: boolean,
  manager: PdfCommentUiManager,
): PdfCommentUiManager | null {
  return editable ? manager : null;
}

function setFocusedCommentButton(editor: PdfCommentEditor): void {
  editor.setCommentButtonStates?.({ hasPopup: true, selected: true });
}

function focusedEditorPosition(
  editor: PdfCommentEditor,
  node: HTMLElement,
  clientPosition?: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } | undefined {
  const popup = popupAnchor(editor);
  return firstClientPosition(
    popup?.isConnected === true ? popup.getBoundingClientRect() : undefined,
    node.isConnected
      ? firstClientPosition(node.getBoundingClientRect(), clientPosition)
      : clientPosition,
  );
}

function firstClientPosition(
  primary:
    Pick<DOMRect, 'bottom' | 'left'> | { readonly x: number; readonly y: number } | undefined,
  fallback?: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } | undefined {
  let position = fallback;
  if (primary !== undefined)
    position = 'left' in primary ? { x: primary.left, y: primary.bottom } : primary;
  if (
    position === undefined ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    (position.x === 0 && position.y === 0)
  )
    return primary === undefined || fallback === position
      ? undefined
      : firstClientPosition(fallback);
  return position;
}

function readOnlyAnnotationFromNode(node: HTMLElement, id: string): DocumentAnnotation {
  const reason = {
    code: 'unsupported-annotation' as const,
    message: 'This imported annotation is read-only.',
  };
  const unavailable = { available: false as const, reason };
  const pageNumber = Number(node.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber']);
  const selectedText = node.textContent.trim();
  const type = annotationTypeFromNode(node);
  return {
    anchor: {
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'point', point: { x: 0, y: 0 } },
      kind: 'fixed-page',
      pageIndex: Number.isInteger(pageNumber) && pageNumber > 0 ? pageNumber - 1 : 0,
    },
    author: '',
    capabilities: {
      color: unavailable,
      comment: unavailable,
      conversions: { highlight: unavailable, underline: unavailable },
      deletion: unavailable,
      geometry: unavailable,
      metadata: unavailable,
    },
    color: null,
    comment: node.dataset['comment'] ?? '',
    createdAt: null,
    identity: { id: asAnnotationId(id), kind: 'stable' },
    links: [],
    modifiedAt: null,
    selectedText: selectedText.length === 0 ? null : selectedText,
    tags: [],
    type,
    ...(type === 'unsupported' ? { externalType: node.className } : {}),
  };
}

function mergeProjectedAnnotation(
  native: DocumentAnnotation,
  projected: DocumentAnnotation | undefined,
): DocumentAnnotation {
  if (projected === undefined) return native;
  return {
    ...native,
    anchor: projected.anchor,
    author: projected.author,
    color: native.color ?? projected.color,
    comment: native.comment.length > 0 ? native.comment : projected.comment,
    createdAt: projected.createdAt,
    links: native.links.length > 0 ? native.links : projected.links,
    modifiedAt: projected.modifiedAt,
    selectedText: native.selectedText ?? projected.selectedText,
    tags: native.tags.length > 0 ? native.tags : projected.tags,
    type: native.type === 'unsupported' ? projected.type : native.type,
  };
}

function annotationTypeFromNode(node: HTMLElement): DocumentAnnotation['type'] {
  if (node.matches('.underlineAnnotation')) return 'underline';
  if (node.matches('.textAnnotation')) return 'text-note';
  if (node.matches('.highlightAnnotation')) return 'highlight';
  if (node.matches('.inkAnnotation')) return 'ink';
  if (node.matches('.freeTextAnnotation')) return 'free-text';
  return 'unsupported';
}

function isWritableFocus(
  selected: readonly PdfCommentEditor[],
  manager: PdfCommentUiManager | null,
  isSelected: boolean,
  isEditable: boolean,
): boolean {
  return (
    isSelected &&
    isEditable &&
    manager !== null &&
    selected.length > 0 &&
    selected.every(isSupportedNativeEditor)
  );
}

function annotationReadOnlyReason(editor: PdfCommentEditor): string {
  const subtype = annotationDomSubtype(editor);
  if (subtype === 'underlineAnnotation') return 'Underline annotations are read-only.';
  if (subtype === 'textAnnotation') return 'Text Note annotations are read-only.';
  return isSupportedNativeEditor(editor)
    ? 'This annotation is read-only.'
    : 'Unsupported annotation.';
}

function selectedEditorId(node: HTMLElement): string {
  const elementId = node.id.trim();
  if (elementId.length > 0) return elementId;
  return node.dataset['annotationId']?.trim() ?? '';
}

function importedAnnotationId(node: HTMLElement, fallback: string): string {
  const annotationId = node.dataset['annotationId']?.trim();
  return annotationId ?? fallback;
}

function stableAnnotationId(annotation: DocumentAnnotation): string | null {
  return annotation.identity.kind === 'stable' ? String(annotation.identity.id) : null;
}

function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string | undefined {
  return values.map((value) => value?.trim() ?? '').find((value) => value.length > 0);
}

function annotationDomSubtype(editor: PdfCommentEditor): string | undefined {
  const anchor = popupAnchor(editor);
  const annotation =
    anchor?.closest(
      '.underlineAnnotation, .textAnnotation, .highlightAnnotation, .inkAnnotation, .freeTextAnnotation',
    ) ??
    anchor?.previousElementSibling?.closest(
      '.underlineAnnotation, .textAnnotation, .highlightAnnotation, .inkAnnotation, .freeTextAnnotation',
    );
  for (const subtype of ANNOTATION_DOM_SUBTYPES) {
    if (annotation?.classList.contains(subtype) === true) return subtype;
  }
  return undefined;
}

const ANNOTATION_DOM_SUBTYPES = [
  'underlineAnnotation',
  'textAnnotation',
  'highlightAnnotation',
  'inkAnnotation',
  'freeTextAnnotation',
] as const;

function popupAnchor(editor: PdfCommentEditor): Element | null {
  return editor.elementBeforePopup ?? null;
}

function annotationColorParameter(editor: PdfCommentEditor): number | null {
  const type = editor.mode;
  if (type === 9 && editor.editorType === 'highlight')
    return PDFJS_ANNOTATION_EDITOR_PARAMS_TYPE.HIGHLIGHT_COLOR;
  if (type === 15 && editor.editorType === 'ink')
    return PDFJS_ANNOTATION_EDITOR_PARAMS_TYPE.INK_COLOR;
  if (type === 3 && editor.editorType === 'freetext')
    return PDFJS_ANNOTATION_EDITOR_PARAMS_TYPE.FREETEXT_COLOR;
  return null;
}

function isSupportedNativeEditor(editor: PdfCommentEditor): boolean {
  return (
    typeof editor.uid === 'string' &&
    typeof editor.select === 'function' &&
    Array.isArray(editor.propertiesToUpdate) &&
    ((editor.mode === 3 && editor.editorType === 'freetext') ||
      (editor.mode === 9 && editor.editorType === 'highlight') ||
      (editor.mode === 15 && editor.editorType === 'ink'))
  );
}

function addSelectionHighlightCandidate(
  candidates: Map<string, PdfCommentEditor>,
  editor: PdfCommentEditor,
  existingIds: ReadonlySet<string>,
): void {
  const id = editorRuntimeId(editor);
  if (
    id.length === 0 ||
    firstNonEmpty(editor.annotationElementId ?? undefined) !== undefined ||
    existingIds.has(id) ||
    editor.mode !== 9 ||
    editor.editorType !== 'highlight' ||
    !isSupportedNativeEditor(editor) ||
    selectionHighlightColor(editor) === null
  )
    return;
  candidates.set(id, editor);
}

function editorPublicId(editor: PdfCommentEditor): string | undefined {
  return firstNonEmpty(editor.annotationElementId ?? undefined, editor.uid);
}

function editorPublicComment(editor: PdfCommentEditor): string {
  const comment = editor.comment;
  if (typeof comment === 'string') return comment;
  if (typeof comment !== 'object' || comment === null) return '';
  const text = (comment as { readonly text?: unknown }).text;
  return typeof text === 'string' ? text : '';
}

function selectionHighlightColor(editor: PdfCommentEditor): string | null {
  const nonHcm = editor.getNonHCMColor?.() ?? null;
  if (nonHcm !== null && nonHcm.length >= 3) return rgbToHex(nonHcm);
  return normalizedHexColor(editor.color);
}

function projectedAnnotationColor(
  editor: PdfCommentEditor,
  snapshot: AnnotationProjectionOptions['snapshot'],
): string | null {
  if (snapshot !== undefined) return snapshot.color;
  return selectionHighlightColor(editor);
}

function normalizedHexColor(color: string | undefined): string | null {
  const value = color?.trim();
  return value !== undefined && /^#[\da-f]{6}$/iu.test(value) ? value.toLowerCase() : null;
}

function rgbToHex(color: ArrayLike<number> | undefined): string {
  const red = color?.[0] ?? 0;
  const green = color?.[1] ?? 0;
  const blue = color?.[2] ?? 0;
  return `#${[red, green, blue]
    .map((value) => clampByte(value).toString(16).padStart(2, '0'))
    .join('')}`;
}

function annotationPageIndex(editor: PdfCommentEditor): number {
  const value = Number(
    popupAnchor(editor)?.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber'],
  );
  return Number.isInteger(value) && value > 0 ? value - 1 : 0;
}

function nativeConversions(
  editor: PdfCommentEditor,
  capability: DocumentAnnotation['capabilities']['color'],
): DocumentAnnotation['capabilities']['conversions'] {
  if (editor.abyssTextStyle != null)
    return { highlight: capability, underline: capability, strikeout: capability };
  const unavailable = {
    available: false,
    reason: { code: 'lossy-conversion', message: 'Only text markup can change style.' },
  } as const;
  return { highlight: unavailable, underline: unavailable };
}

function annotationType(editor: PdfCommentEditor): DocumentAnnotation['type'] {
  if (editor.abyssTextStyle != null) return editor.abyssTextStyle;
  const subtype = annotationDomSubtype(editor);
  if (subtype === 'underlineAnnotation') return 'underline';
  if (subtype === 'textAnnotation') return 'text-note';
  if (editor.mode === 9 || editor.editorType === 'highlight') return 'highlight';
  if (editor.mode === 15 || editor.editorType === 'ink') return 'ink';
  if (editor.mode === 3 || editor.editorType === 'freetext') return 'free-text';
  return 'unsupported';
}

function annotationFocusLookupId(stableId: string, editorUid: string | undefined): string {
  const normalized = editorUid?.trim();
  return normalized === undefined || normalized.length === 0 ? stableId : normalized;
}

function isPdfCommentUiManager(value: unknown): value is PdfCommentUiManager {
  if (typeof value !== 'object' || value === null) return false;
  const manager = value as Partial<PdfCommentUiManager>;
  return (
    typeof manager.delete === 'function' &&
    typeof manager.setSelected === 'function' &&
    typeof manager.updateParams === 'function'
  );
}

function isCommentData(value: unknown): value is PdfCommentData & { readonly id: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly id?: unknown }).id === 'string'
  );
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampOpacity(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly reject: (cause?: unknown) => void;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (cause?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (typeof reason === 'object' && reason !== null && 'name' in reason && 'message' in reason) {
    return reason as Error;
  }
  return new DOMException('The PDF annotation interaction was cancelled.', 'AbortError');
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
