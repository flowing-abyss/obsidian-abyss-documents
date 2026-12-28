import { FileView, Notice, Scope, type Menu, type TFile, type WorkspaceLeaf } from 'obsidian';
import type { ReadingPreferences } from '../document-core/reading.js';
import { createTextButton } from '../ui/text-button.js';
import { parseAnnotationHref, type AnnotationHrefReference } from './annotation-transfer.js';
import { ownerWindow } from './owner-dom.js';
import type {
  AnnotationLoadTestFault,
  AnnotationLoadTestSnapshot,
  AnnotationSaveLifecycleSnapshot,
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

export interface ReaderViewController {
  annotationLoadTestSnapshot?(): AnnotationLoadTestSnapshot;
  annotationSaveLifecycleSnapshot(): AnnotationSaveLifecycleSnapshot | null;
  setAnnotationLoadTestFault?(fault: AnnotationLoadTestFault | null): void;
  open(file: TFile, host: HTMLElement): Promise<void>;
  refreshChangedFile?(file: TFile): Promise<void>;
  fileRenamed?(file: TFile): void;
  close(): Promise<void>;
  supportsTab?(tab: 'outline' | 'search'): boolean;
  showOutline(): void;
  searchDocument(): void;
  refreshReadingSettings(field?: keyof ReadingPreferences | 'translation'): void;
  resolveAnnotationLink(reference: AnnotationHrefReference): Promise<boolean>;
  setTranslationActive?(active: boolean): void;
  setReadingMode?(enabled: boolean): void;
  checkpointReadingPosition?(): void;
  canSaveDocument?(): boolean;
  savesPositionOnly?(): boolean;
  saveDocument(): Promise<void>;
}

export interface AbyssDocumentViewServices {
  createController: (leaf: WorkspaceLeaf) => ReaderViewController;
}

export interface AnnotationSaveLifecycleViewBoundary {
  annotationSaveLifecycleSnapshot(): AnnotationSaveLifecycleSnapshot | null;
}

// A leaf may detach without awaiting onUnloadFile. Publish its close before
// the controller starts draining editors, well before a vault write is queued.
// Peer refreshes bypass this barrier so they can finish inside a save broadcast.
const closingFiles = new WeakMap<TFile, Set<Promise<void>>>();

export class AbyssDocumentView extends FileView {
  private readonly controller: ReaderViewController;
  private loadGeneration = 0;
  private openedGeneration = -1;
  private lastOpenFailureNoticeKey: string | null = null;
  private pendingAnnotationReference: {
    reference: AnnotationHrefReference;
    subpath: string;
  } | null = null;

  constructor(leaf: WorkspaceLeaf, services: AbyssDocumentViewServices) {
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
        console.error('[abyss-documents] Failed to contain PDF save boundary', { cause });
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
    this.controller.setTranslationActive?.(active);
    this.registerEvent(
      workspace.on('active-leaf-change', (leaf) => {
        const wasActive = active;
        active = leaf === this.leaf;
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
        const timer = win.setTimeout(() => {
          cancel = undefined;
          if (this.loadGeneration !== generation || this.file !== file) return;
          const refresh = this.controller.refreshChangedFile?.(file);
          refresh?.catch((cause: unknown) => {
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
    const book = this.file.extension.toLowerCase() !== 'pdf';
    if (this.supportsTab('search'))
      menu.addItem((item) =>
        item
          .setTitle(book ? 'Search book' : 'Search PDF')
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
    const saveLabel = book ? 'Save position and notes in this book' : 'Save PDF';
    if (this.controller.canSaveDocument?.() === true)
      menu.addItem((item) =>
        item
          .setTitle(
            this.controller.savesPositionOnly?.() === true ? 'Save reading position' : saveLabel,
          )
          .setIcon('save')
          .onClick(() => this.saveAtBoundary()),
      );
    if (
      this.contentEl.doc.body.hasClass('is-mobile') &&
      typeof this.contentEl.showPopover === 'function'
    )
      menu.addItem((item) =>
        item
          .setTitle('Reading mode')
          .setIcon('book-open')
          .onClick(() => this.controller.setReadingMode?.(true)),
      );
    this.app.workspace.trigger('file-menu', menu, this.file, source, this.leaf);
  }

  override getDisplayText(): string {
    return this.file?.basename ?? 'Document';
  }

  override async onLoadFile(file: TFile): Promise<void> {
    const generation = ++this.loadGeneration;
    await super.onLoadFile(file);
    const pending = closingFiles.get(file);
    if (pending !== undefined) await Promise.allSettled(pending);
    await this.openAtBoundary(file, generation);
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
      await this.controller.saveDocument();
    } catch (cause) {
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
      const reason = cause instanceof Error ? cause.message : 'Unknown failure.';
      const noticeKey = `${file.path}\u0000${reason}`;
      if (noticeKey !== this.lastOpenFailureNoticeKey) {
        new Notice(`Could not open ${file.name}. ${reason}`);
        this.lastOpenFailureNoticeKey = noticeKey;
      }
      console.error('[abyss-documents] Failed to open document', { path: file.path, cause });
      this.renderOpenFailure(reason);
      return;
    }
    if (generation !== this.loadGeneration) return;
    this.openedGeneration = generation;
    this.focusDocument();
    await this.resolvePendingAnnotation();
  }

  private captureAnnotationReference(state: unknown): void {
    if (typeof state !== 'object' || state === null) return;
    const subpath = (state as Record<string, unknown>)['subpath'];
    if (typeof subpath !== 'string') return;
    const reference = parseAnnotationHref(subpath);
    this.pendingAnnotationReference = reference === null ? null : { reference, subpath };
  }

  private async resolvePendingAnnotation(): Promise<void> {
    const pending = this.pendingAnnotationReference;
    const file = this.file;
    const generation = this.loadGeneration;
    if (pending === null || file === null || this.openedGeneration !== generation) return;
    this.pendingAnnotationReference = null;
    const isCurrent = (): boolean => generation === this.loadGeneration && this.file === file;
    let resolved: boolean;
    try {
      resolved = await this.controller.resolveAnnotationLink(pending.reference);
    } catch (cause) {
      if (!isCurrent() || (cause instanceof DOMException && cause.name === 'AbortError')) return;
      console.error('[abyss-documents] Could not resolve annotation link', {
        path: file.path,
        cause,
      });
      new Notice(`Could not open the annotation in ${file.name}. Reopen the link to retry.`);
      return;
    }
    if (!resolved || !isCurrent()) return;
    const event = new (ownerWindow(this.contentEl).CustomEvent)(ANNOTATION_LINK_RESOLVED_EVENT, {
      bubbles: true,
      detail: { path: file.path, subpath: pending.subpath },
    });
    this.contentEl.dispatchEvent(event);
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
