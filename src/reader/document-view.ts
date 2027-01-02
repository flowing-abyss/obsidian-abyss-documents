import { isComposing } from '@ui-sdk/core';
import {
  Component,
  FileView,
  Notice,
  Scope,
  type Menu,
  type TFile,
  type WorkspaceLeaf,
} from 'obsidian';
import {
  DocumentImportError,
  DocumentImportOffer,
  type DocumentImportProgress,
} from '../document-core/errors.js';
import { isPassage } from '../document-core/passage.js';
import type { ReadingPreferences } from '../document-core/reading.js';
import { createTextButton } from '../ui/text-button.js';
import { parseAnnotationHref } from './annotation-transfer.js';
import { ownerWindow } from './owner-dom.js';
import type {
  AnnotationLoadTestFault,
  AnnotationLoadTestSnapshot,
  AnnotationSaveLifecycleSnapshot,
  ReaderLink,
} from './reader-controller.js';

export const DOCUMENT_VIEW_TYPE = 'abyss-document-view';
export const ANNOTATION_LINK_RESOLVED_EVENT = 'abyss-documents:annotation-link-resolved';

declare global {
  interface DocumentEventMap {
    'abyss-documents:annotation-link-resolved': CustomEvent<{
      path: string;
      subpath: string;
    }>;
  }
}

function passageLink(info: Record<string, unknown>): { reference: ReaderLink } | null {
  const { hybridSearchPassage, hybridSearchPath, hybridSearchSnippet, subpath } = info;
  if (!isPassage(hybridSearchPassage) || typeof hybridSearchPath !== 'string') return null;
  const fallback = typeof subpath === 'string' ? parseAnnotationHref(subpath) : null;
  const id = hybridSearchPassage.annotation ?? fallback?.id;
  return {
    reference: {
      hybridSearchPassage,
      hybridSearchPath,
      ...(id === undefined ? {} : { id }),
      ...(/\.pdf$/iu.test(hybridSearchPath) ? { page: hybridSearchPassage.section + 1 } : {}),
      ...(typeof hybridSearchSnippet === 'string' ? { hybridSearchSnippet } : {}),
    },
  };
}

function abortedLink(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'AbortError';
}

function sectionIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export interface ReaderViewController {
  annotationLoadTestSnapshot?(): AnnotationLoadTestSnapshot;
  annotationSaveLifecycleSnapshot(): AnnotationSaveLifecycleSnapshot | null;
  setAnnotationLoadTestFault?(fault: AnnotationLoadTestFault | null): void;
  open(file: TFile, host: HTMLElement): Promise<void>;
  prepareFileRefresh?(file: TFile): () => Promise<void>;
  setReadingActive?(active: boolean): void;
  fileRenamed?(file: TFile): void;
  close(): Promise<void>;
  supportsTab?(tab: 'outline' | 'search'): boolean;
  showOutline(): void;
  searchDocument(): void;
  refreshReadingSettings(field?: keyof ReadingPreferences | 'translation'): void;
  resolveAnnotationLink(reference: ReaderLink): Promise<boolean>;
  setTranslationActive?(active: boolean): void;
  setReadingMode?(enabled: boolean): void;
  checkpointReadingPosition?(): void;
  canSaveDocument?(): boolean;
  savesPositionOnly?(): boolean;
  editsText?(): boolean;
  saveDocument(includePosition?: boolean, source?: 'view'): Promise<void>;
}

export interface AbyssDocumentViewServices {
  displayName?: (file: TFile) => string;
  createController: (leaf: WorkspaceLeaf) => ReaderViewController;
}

export interface AnnotationSaveLifecycleViewBoundary {
  annotationSaveLifecycleSnapshot(): AnnotationSaveLifecycleSnapshot | null;
}

// A leaf may detach without awaiting onUnloadFile. Publish its close before
// the controller starts draining editors, well before a vault write is queued.
// Peer refreshes bypass this barrier so they can finish inside a save broadcast.
const closingFiles = new WeakMap<TFile, Set<Promise<void>>>();

// The host can replace the FileView during openFile. Only the expected mount
// in the initiating leaf can take over the final verification.
interface OpeningCopy {
  file: TFile;
  operation: AbortController;
  view?: AbyssDocumentView;
  failure?: { reason: string; generation: number };
}
interface ImportFailure {
  offer: DocumentImportOffer;
  pending: OpeningCopy | undefined;
  stage: string;
  status: HTMLElement;
  cause: unknown;
  aborted: boolean;
}
const openingCopies = new WeakMap<WorkspaceLeaf, OpeningCopy>();
const OPENING_COPY = 'Opening…';

function showOpeningCopy(host: HTMLElement, signal: AbortSignal): () => void {
  const status = host.createDiv({ cls: 'abyss-conversion-opening', attr: { role: 'status' } });
  status.textContent = OPENING_COPY;
  const clear = (): void => {
    signal.removeEventListener('abort', clear);
    status.remove();
  };
  signal.addEventListener('abort', clear, { once: true });
  return clear;
}

interface ImportControls {
  choice: HTMLSelectElement;
  convert: HTMLButtonElement;
  cancel: HTMLButtonElement;
  progress: HTMLProgressElement;
  status: HTMLElement;
  setBusy: (busy: boolean) => void;
}

function importControls(
  surface: HTMLElement,
  panel: Component,
  offer: DocumentImportOffer,
): ImportControls {
  surface.createEl('h3', { cls: 'abyss-conversion-title', text: offer.message });
  surface.createDiv({ text: offer.description });
  const note = surface.createDiv({ cls: 'abyss-conversion-note' });
  const status = surface.createDiv({ attr: { role: 'status' } });
  const actions = surface.createDiv({ cls: 'abyss-conversion-actions' });
  const choice = actions.createEl('select', {
    cls: 'dropdown',
    attr: { 'aria-label': 'Original file' },
  });
  choice.createEl('option', { value: 'keep', text: 'Keep original' });
  choice.createEl('option', { value: 'replace', text: 'Replace original' });
  const convert = createTextButton(actions, 'convert', 'Convert');
  convert.addClass('mod-cta');
  convert.title = `Save as ${offer.destination}`;
  const progress = actions.createEl('progress', {
    cls: 'abyss-conversion-progress',
    attr: { 'aria-label': 'Conversion progress' },
  });
  const cancel = createTextButton(actions, 'cancel', 'Cancel');
  actions.append(convert, progress, cancel);
  const describe = (): void => {
    const original = offer.path.slice(offer.path.lastIndexOf('/') + 1);
    note.textContent =
      choice.value === 'replace'
        ? `“${original}” moves to local trash after the verified copy opens.`
        : '';
    convert.setAttribute('aria-description', `${convert.title}. ${note.textContent}`.trim());
  };
  panel.registerDomEvent(choice, 'change', describe);
  const setBusy = (busy: boolean): void => {
    const focused = actions.contains(surface.doc.activeElement);
    choice.disabled = convert.disabled = busy;
    choice.hidden = convert.hidden = busy;
    cancel.hidden = progress.hidden = !busy;
    if (!busy) {
      choice.value = 'keep';
      describe();
    }
    if (focused && surface.isConnected) (busy ? cancel : choice).focus({ preventScroll: true });
  };
  setBusy(false);
  return { choice, convert, cancel, progress, status, setBusy };
}

function showImportProgress(
  status: HTMLElement,
  progress: HTMLProgressElement,
  update: DocumentImportProgress,
): void {
  if (update.stage === 'converting') {
    progress.max = update.total;
    progress.value = update.processed;
    status.textContent = `Converting… ${Math.floor((100 * update.processed) / update.total)}%`;
    return;
  }
  progress.removeAttribute('value');
  status.textContent = {
    reading: 'Reading…',
    verifying: 'Verifying…',
    saving: 'Saving…',
    opening: OPENING_COPY,
  }[update.stage];
}

export class AbyssDocumentView extends FileView {
  private importPanel: Component | null = null;
  private importOperation: AbortController | null = null;
  private readonly controller: ReaderViewController;
  private loadGeneration = 0;
  private openedGeneration = -1;
  private lastOpenFailureNoticeKey: string | null = null;
  private pendingAnnotationReference: {
    reference: ReaderLink;
    subpath?: string;
  } | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly services: AbyssDocumentViewServices,
  ) {
    super(leaf);
    this.controller = services.createController(leaf);
    const owner = this.contentEl.doc;
    this.contentEl.addClass('abyss-documents');
    this.registerDomEvent(owner, 'visibilitychange', () => {
      this.controller.setTranslationActive?.(
        !owner.hidden && this.app.workspace.getActiveViewOfType(AbyssDocumentView) === this,
      );
      if (owner.hidden) this.controller.checkpointReadingPosition?.();
    });
    this.register(() => {
      this.stopImport();
    });
    this.watchTabChanges();
    this.watchFileChanges();
    this.scope = new Scope(this.app.scope);
    this.scope.register(['Mod'], 'f', () => {
      if (!this.supportsTab('search')) return true;
      this.controller.searchDocument();
      return false;
    });
    this.scope.register(['Mod'], 's', () => {
      if (this.controller.canSaveDocument?.() === false) return true;
      this.saveAtBoundary().catch((cause: unknown) => {
        console.error('[abyss-documents] Failed to contain document save boundary', { cause });
      });
      return false;
    });
    this.registerDomEvent(this.contentEl, 'click', (event) => {
      const target = event.target;
      if (
        !(target instanceof ownerWindow(this.contentEl).Element) ||
        target.closest('[data-action="retry"]') === null
      )
        return;
      const file = this.file;
      if (file !== null) {
        const generation = ++this.loadGeneration;
        this.openAtBoundary(file, generation).catch((cause: unknown) => {
          console.error('[abyss-documents] Failed to handle PDF retry', {
            path: file.path,
            cause,
          });
        });
      }
    });
  }

  private watchTabChanges(): void {
    const workspace = this.app.workspace;
    let active = workspace.getMostRecentLeaf() === this.leaf;
    this.controller.setReadingActive?.(active);
    this.controller.setTranslationActive?.(active);
    this.registerEvent(
      workspace.on('active-leaf-change', (leaf) => {
        const wasActive = active;
        active = leaf === this.leaf;
        this.controller.setReadingActive?.(active);
        this.controller.setTranslationActive?.(active);
        if (active && !wasActive) this.focusDocument();
        if (wasActive && !active) {
          this.controller.setReadingMode?.(false);
          this.controller.checkpointReadingPosition?.();
        }
      }),
    );
  }

  private focusDocument(): void {
    const doc = this.contentEl.doc;
    if (this.app.workspace.getMostRecentLeaf() !== this.leaf || doc.hidden) return;
    const active = doc.activeElement;
    if (active !== null && active !== doc.body && active !== this.contentEl) return;
    this.contentEl
      .querySelector<HTMLElement>('[data-document-viewport]')
      ?.focus({ preventScroll: true });
  }

  private watchFileChanges(): void {
    let cancel: (() => void) | undefined;
    this.register(() => cancel?.());
    this.registerEvent(
      this.app.vault.on('rename', (changed) => {
        if (this.file?.path === changed.path) this.controller.fileRenamed?.(this.file);
      }),
    );
    this.registerEvent(
      this.app.vault.on('modify', (changed) => {
        const file = this.file;
        if (file?.path !== changed.path) return;
        cancel?.();
        const generation = this.loadGeneration;
        const win = ownerWindow(this.contentEl);
        const refresh = this.controller.prepareFileRefresh?.(file);
        const timer = win.setTimeout(() => {
          cancel = undefined;
          if (this.loadGeneration !== generation || this.file !== file) return;
          refresh?.().catch((cause: unknown) => {
            console.error('[abyss-documents] Failed to process document update', {
              path: file.path,
              cause,
            });
          });
        }, 300);
        cancel = () => {
          win.clearTimeout(timer);
        };
      }),
    );
  }

  override getViewType(): string {
    return DOCUMENT_VIEW_TYPE;
  }

  override onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);
    if (source !== 'more-options' || this.file === null) return;
    if (this.importPanel === null)
      this.addReaderActions(menu, this.file.extension.toLowerCase() !== 'pdf');
    this.app.workspace.trigger('file-menu', menu, this.file, source, this.leaf);
  }

  private addReaderActions(menu: Menu, book: boolean): void {
    if (this.supportsTab('search'))
      menu.addItem((item) =>
        item
          .setTitle(book ? 'Search document' : 'Search PDF')
          .setIcon('search')
          .onClick(() => {
            this.searchDocument();
          }),
      );
    if (this.supportsTab('outline'))
      menu.addItem((item) =>
        item
          .setTitle('Show outline')
          .setIcon('list-tree')
          .onClick(() => {
            this.showOutline();
          }),
      );
    if (this.controller.canSaveDocument?.() === true)
      menu.addItem((item) =>
        item
          .setTitle(this.saveLabel(book))
          .setIcon('save')
          .onClick(() => this.saveAtBoundary()),
      );
    if (
      this.controller.editsText?.() !== true &&
      this.contentEl.doc.body.hasClass('is-mobile') &&
      typeof this.contentEl.showPopover === 'function'
    )
      menu.addItem((item) =>
        item
          .setTitle('Reading mode')
          .setIcon('book-open')
          .onClick(() => this.controller.setReadingMode?.(true)),
      );
  }

  private saveLabel(book: boolean): string {
    if (this.controller.editsText?.() === true) return 'Save text';
    if (this.controller.savesPositionOnly?.() === true) return 'Save reading position';
    return book ? 'Save position and notes in this document' : 'Save PDF';
  }

  override getDisplayText(): string {
    return this.file == null
      ? 'Document'
      : (this.services.displayName?.(this.file) ?? this.file.basename);
  }

  override async onLoadFile(file: TFile): Promise<void> {
    this.stopImport();
    const pendingCopy = openingCopies.get(this.leaf);
    let clearOpening: (() => void) | undefined;
    if (pendingCopy !== undefined) {
      if (pendingCopy.file !== file || pendingCopy.view !== undefined)
        pendingCopy.operation.abort();
      else {
        pendingCopy.view = this;
        this.importOperation = pendingCopy.operation;
        if (!pendingCopy.operation.signal.aborted)
          clearOpening = showOpeningCopy(this.contentEl, pendingCopy.operation.signal);
      }
    }
    const generation = ++this.loadGeneration;
    try {
      await super.onLoadFile(file);
      const pending = closingFiles.get(file);
      if (pending !== undefined) await Promise.allSettled(pending);
      await this.openAtBoundary(file, generation);
    } finally {
      clearOpening?.();
    }
  }

  override async setState(
    state: Record<string, unknown>,
    result: { history: boolean },
  ): Promise<void> {
    if (state['file'] !== this.file?.path) this.pendingAnnotationReference = null;
    this.captureAnnotationReference(state);
    await super.setState(state, result);
  }

  override setEphemeralState(state: unknown): void {
    super.setEphemeralState(state);
    this.captureAnnotationReference(state);
    void this.resolvePendingAnnotation().catch((cause: unknown) => {
      console.error('[abyss-documents] Failed to contain PDF annotation link resolution', {
        cause,
      });
    });
  }

  override async onUnloadFile(file: TFile): Promise<void> {
    this.stopImport();
    ++this.loadGeneration;
    const closing = this.controller.close();
    const pending = closingFiles.get(file) ?? new Set<Promise<void>>();
    closingFiles.set(file, pending);
    pending.add(closing);
    try {
      await closing;
    } finally {
      pending.delete(closing);
      if (pending.size === 0) closingFiles.delete(file);
    }
    this.lastOpenFailureNoticeKey = null;
    this.clearOpenFailure();
    await super.onUnloadFile(file);
  }

  supportsTab(tab: 'outline' | 'search'): boolean {
    return this.controller.supportsTab?.(tab) ?? true;
  }

  showOutline(): void {
    this.controller.showOutline();
  }

  searchDocument(): void {
    this.controller.searchDocument();
  }

  annotationSaveLifecycleSnapshot(): AnnotationSaveLifecycleSnapshot | null {
    return this.controller.annotationSaveLifecycleSnapshot();
  }

  annotationLoadTestSnapshot(): AnnotationLoadTestSnapshot {
    if (this.controller.annotationLoadTestSnapshot === undefined)
      throw new DOMException('Annotation load test telemetry is unavailable.', 'NotSupportedError');
    return this.controller.annotationLoadTestSnapshot();
  }

  setAnnotationLoadTestFault(fault: AnnotationLoadTestFault | null): void {
    if (this.controller.setAnnotationLoadTestFault === undefined)
      throw new DOMException('Annotation load test faults are unavailable.', 'NotSupportedError');
    this.controller.setAnnotationLoadTestFault(fault);
  }

  refreshReadingSettings(field?: keyof ReadingPreferences | 'translation'): void {
    this.controller.refreshReadingSettings(field);
  }

  private async saveAtBoundary(): Promise<void> {
    try {
      await this.controller.saveDocument(true, 'view');
    } catch (cause) {
      // Text failures are already reported by the scheduler. Resolving a
      // conflict by reloading also ends that save without a new write.
      if (this.controller.editsText?.() === true) return;
      const path = this.file?.path ?? null;
      console.error('[abyss-documents] Failed to save PDF annotations', { path, cause });
    }
  }

  private async openAtBoundary(file: TFile, generation: number): Promise<void> {
    if (generation !== this.loadGeneration) return;
    this.clearOpenFailure();
    try {
      await this.controller.open(file, this.contentEl);
      this.lastOpenFailureNoticeKey = null;
    } catch (cause) {
      if (generation !== this.loadGeneration || this.file !== file) return;
      this.handleOpenFailure(file, cause);
      return;
    }
    if (generation !== this.loadGeneration) return;
    this.openedGeneration = generation;
    this.focusDocument();
    await this.resolvePendingAnnotation();
  }

  private handleOpenFailure(file: TFile, cause: unknown): void {
    const reason = cause instanceof Error ? cause.message : 'Unknown failure.';
    const pendingCopy = openingCopies.get(this.leaf);
    if (pendingCopy?.file === file && pendingCopy.view === this) {
      pendingCopy.failure = { reason, generation: this.loadGeneration };
      return;
    }
    if (cause instanceof DocumentImportOffer) {
      this.renderImport(cause);
      return;
    }
    const noticeKey = `${file.path}\u0000${reason}`;
    if (noticeKey !== this.lastOpenFailureNoticeKey) {
      new Notice(`Could not open ${file.name}. ${reason}`);
      this.lastOpenFailureNoticeKey = noticeKey;
    }
    console.error('[abyss-documents] Failed to open document', { path: file.path, cause });
    this.renderOpenFailure(reason);
  }

  private captureAnnotationReference(state: unknown): void {
    if (typeof state !== 'object' || state === null) return;
    const info = state as Record<string, unknown>;
    const { subpath, hybridSearchSnippet, hybridSearchSection } = info;
    if (info['hybridSearchPassage'] !== undefined) {
      this.pendingAnnotationReference = passageLink(info);
      return;
    }
    if (subpath === undefined && sectionIndex(hybridSearchSection))
      this.pendingAnnotationReference = { reference: { hybridSearchSection } };
    if (typeof subpath !== 'string') return;
    const reference = parseAnnotationHref(subpath);
    this.pendingAnnotationReference =
      reference === null
        ? null
        : {
            reference:
              typeof hybridSearchSnippet === 'string'
                ? { ...reference, hybridSearchSnippet }
                : reference,
            subpath,
          };
  }

  private isCurrentFile(reference: ReaderLink, file: TFile): boolean {
    return reference.hybridSearchPath === undefined || reference.hybridSearchPath === file.path;
  }

  private async resolvePendingAnnotation(): Promise<void> {
    const pending = this.pendingAnnotationReference;
    const file = this.file;
    const generation = this.loadGeneration;
    if (pending === null || file === null || this.openedGeneration !== generation) return;
    this.pendingAnnotationReference = null;
    if (!this.isCurrentFile(pending.reference, file)) return;
    const isCurrent = (): boolean => generation === this.loadGeneration && this.file === file;
    let resolved: boolean;
    try {
      resolved = await this.controller.resolveAnnotationLink(pending.reference);
    } catch (cause) {
      if (!isCurrent() || abortedLink(cause)) return;
      console.error('[abyss-documents] Could not resolve annotation link', {
        path: file.path,
        cause,
      });
      new Notice(`Could not open the annotation in ${file.name}. Reopen the link to retry.`);
      return;
    }
    if (resolved && isCurrent()) this.acknowledgeLink(file, pending.subpath);
  }

  private acknowledgeLink(file: TFile, subpath: string | undefined): void {
    if (subpath === undefined) return;
    const event = new (ownerWindow(this.contentEl).CustomEvent)(ANNOTATION_LINK_RESOLVED_EVENT, {
      bubbles: true,
      detail: { path: file.path, subpath },
    });
    this.contentEl.dispatchEvent(event);
  }

  private stopImport(): void {
    this.importOperation?.abort();
    this.importOperation = null;
    if (this.importPanel !== null) this.removeChild(this.importPanel);
    this.importPanel = null;
  }

  private renderImport(offer: DocumentImportOffer): void {
    const panel = this.addChild(new Component());
    this.importPanel = panel;
    const host = this.contentEl.createDiv({ attr: { 'data-reader-import': '' } });
    panel.register(() => {
      host.remove();
    });
    const surface = host.createEl('section', { cls: 'abyss-conversion' });
    const controls = importControls(surface, panel, offer);
    const { convert, cancel, setBusy } = controls;
    let operation: AbortController | null = null;
    const dismiss = (): void => {
      if (operation === null) this.leaf.detach();
      else operation.abort();
    };
    panel.registerDomEvent(cancel, 'click', dismiss);
    panel.registerDomEvent(this.contentEl, 'keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    });
    panel.registerDomEvent(convert, 'click', () => {
      if (operation !== null) return;
      const current = new AbortController();
      operation = this.importOperation = current;
      setBusy(true);
      this.runImport(offer, current, controls)
        .finally(() => {
          if (this.importOperation === current) this.importOperation = null;
          operation = null;
          setBusy(false);
        })
        .catch((cause: unknown) => {
          console.error('[abyss-documents] Failed to report conversion result', { cause });
        });
    });
  }

  // The initiating view can unload before the replacement exists. This listener
  // belongs to the operation through the entire leaf transition and verification.
  private watchImport(operation: AbortController): Component {
    const watcher = new Component();
    watcher.load();
    watcher.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        if (leaf !== this.leaf) operation.abort();
      }),
    );
    return watcher;
  }

  private requireActiveImport(operation: AbortController, view: AbyssDocumentView): void {
    operation.signal.throwIfAborted();
    if (
      this.leaf.view !== view ||
      this.app.workspace.getActiveViewOfType(AbyssDocumentView) !== view
    )
      throw new Error('The active document changed.');
  }

  private async runImport(
    offer: DocumentImportOffer,
    operation: AbortController,
    { choice, status, progress }: ImportControls,
  ): Promise<void> {
    const trash = choice.value === 'replace';
    const report = (update: DocumentImportProgress): void => {
      if (this.importOperation === operation && !operation.signal.aborted)
        showImportProgress(status, progress, update);
    };
    report({ stage: 'reading' });
    let pending: OpeningCopy | undefined;
    const watcher = this.watchImport(operation);
    let stage = 'open the copy';
    try {
      const copy = await offer.run(operation.signal, ownerWindow(this.contentEl), report);
      pending = { file: copy.file, operation };
      this.requireActiveImport(operation, this);
      if (this.file?.path !== offer.path) throw new Error('The active document changed.');
      report({ stage: 'opening' });
      this.importOperation = null;
      openingCopies.set(this.leaf, pending);
      const mounted = await this.openCopy(pending);
      if (trash) {
        stage = 'move the original to local trash';
        this.requireActiveImport(operation, mounted);
        await copy.trashOriginal(operation.signal);
      }
    } catch (cause) {
      this.reportImport({
        offer,
        pending,
        stage,
        status,
        cause,
        aborted: operation.signal.aborted,
      });
    } finally {
      watcher.unload();
      if (pending?.view?.importOperation === operation) pending.view.importOperation = null;
      if (openingCopies.get(this.leaf) === pending) openingCopies.delete(this.leaf);
    }
  }

  private async openCopy(pending: OpeningCopy): Promise<AbyssDocumentView> {
    await this.leaf.openFile(pending.file);
    pending.operation.signal.throwIfAborted();
    const view = pending.view;
    if (
      view === undefined ||
      this.leaf.view !== view ||
      view.file !== pending.file ||
      view.openedGeneration !== view.loadGeneration
    )
      throw new Error(pending.failure?.reason ?? 'The new document did not open.');
    return view;
  }

  private reportImport(error: ImportFailure): void {
    const { offer, pending, status, cause, aborted } = error;
    const { message, cancelled } = this.importMessage(error);
    if (this.contentEl.contains(status)) status.textContent = message;
    else if (!cancelled && !this.renderCopyFailure(pending, message)) new Notice(message);
    if (!aborted)
      console.error('[abyss-documents] Document conversion failed', {
        path: offer.path,
        destination: offer.destination,
        cause,
      });
  }

  private renderCopyFailure(pending: OpeningCopy | undefined, message: string): boolean {
    if (pending === undefined) return false;
    const view = pending.view;
    if (
      view === undefined ||
      this.leaf.view !== view ||
      view.file !== pending.file ||
      view.loadGeneration !== pending.failure?.generation
    )
      return false;
    view.renderOpenFailure(message);
    return true;
  }

  private importMessage({ aborted, pending, offer, cause, stage }: ImportFailure): {
    message: string;
    cancelled: boolean;
  } {
    const reason = cause instanceof Error ? cause.message : 'Conversion failed.';
    if (pending !== undefined)
      return {
        message: `Created ${offer.destination}. Kept ${offer.path}. Could not ${stage}. ${pending.failure?.reason ?? reason}`,
        cancelled: false,
      };
    const cancelled = aborted && !(cause instanceof DocumentImportError && cause.creationStarted);
    return { cancelled, message: cancelled ? 'Conversion cancelled. Original kept.' : reason };
  }

  private renderOpenFailure(reason: string): void {
    const documentHost =
      this.contentEl.querySelector<HTMLElement>('[data-region="document"]') ?? this.contentEl;
    const owner = ownerWindow(this.contentEl);
    const surface = owner.createDiv();
    surface.dataset['readerError'] = 'open';
    surface.setAttribute('role', 'alert');

    const message = owner.createEl('p');
    message.textContent = reason;
    const retry = createTextButton(surface, 'retry', 'Retry');
    surface.append(message, retry);
    documentHost.append(surface);
  }

  private clearOpenFailure(): void {
    this.contentEl.querySelector('[data-reader-error="open"]')?.remove();
  }
}
