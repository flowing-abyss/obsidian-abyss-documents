import { isComposing } from '@ui-sdk/core';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import type { AnnotationTargets, DocumentViewport } from '../document-core/document.js';
import type { ReaderLayout } from '../document-core/reading.js';
import type { AnnotationPaletteEntry, WritableAnnotationTool } from '../settings.js';
import { FocusReturn, PoliteAnnouncer } from './a11y.js';
import {
  AnnotationEditorPopover,
  type AnnotationEditorCloseContext,
  type AnnotationEditorCloseReason,
  type AnnotationEditorPopoverRequest,
  type AnnotationEditorTarget,
} from './annotation-editor-popover.js';
import type {
  AnnotationInteractionHost,
  QuickHighlightState,
} from './annotation-interaction-controller.js';
import { AnnotationToolbar, type AnnotationToolbarIntent } from './annotation-toolbar.js';
import type {
  AnnotationCardAction,
  ResolvedAnnotationPanelActivation,
} from './annotations-panel.js';
import { documentSearchProvider } from './document-search.js';
import type { AnnotationSuggestionProvider } from './link-suggestions.js';
import { PageTurns } from './page-turns.js';
import { type ReaderFeatures } from './reader-features.js';
import type { ObsidianTheme } from './reading-profiles.js';
import type { SelectionTranslation } from './selection-translation.js';
import { ReaderSidebar, type ReaderSidebarCallbacks, type ReaderSidebarTab } from './sidebar.js';
import { ReaderToolbar, type ReaderToolbarIntent } from './toolbar.js';

export type ReaderShellIntent =
  | ReaderToolbarIntent
  | AnnotationToolbarIntent
  | { readonly type: 'open-sidebar'; readonly tab: ReaderSidebarTab };

export interface ReaderShellOptions {
  readonly annotationSuggestions?: AnnotationSuggestionProvider;
  readonly sidebarWidth?: number;
  readonly sourcePath?: string;
}

const DEFAULT_SIDEBAR_WIDTH = 320;
const MINIMUM_SIDEBAR_WIDTH = 240;
const MAXIMUM_SIDEBAR_WIDTH = 480;

interface AnnotationEditorOpenOptions {
  readonly preserveResolvedRow?: boolean;
  readonly sidebarInvokerRowId?: string | undefined;
}

interface AnnotationEditorLifecycle {
  readonly generation: number;
  readonly selectedRowId?: string | undefined;
  readonly sidebarInvoker?: HTMLButtonElement | undefined;
}

export class ReaderShell implements AnnotationInteractionHost {
  readonly root: HTMLElement;
  readonly documentHost: HTMLElement;
  readonly toolbar: ReaderToolbar;

  private annotationToolbarValue: AnnotationToolbar | null = null;

  private readonly cleanups: Array<() => void> = [];
  private readonly annotationEditorCloseListeners = new Set<() => void>();
  private readonly annotationEditor: AnnotationEditorPopover;
  private readonly announcer: PoliteAnnouncer;
  private readonly body: HTMLElement;
  private readonly focusReturn = new FocusReturn();
  private readonly intentHandler: (intent: ReaderShellIntent) => void;
  private toolRequest = 0;
  private annotationEditorGeneration = 0;
  private editorRowId: string | undefined;
  private quickHighlightState: QuickHighlightState = { armed: false, color: '#ffd400' };
  private targets: AnnotationTargets | undefined;
  private currentLayout: ReaderLayout = { pages: 'single', scrolling: 'continuous' };
  private sidebarValue: ReaderSidebar | null = null;
  private nativeCover: HTMLElement | null = null;
  private stopOverlays: (() => void) | undefined;
  private destroyed = false;

  constructor(
    host: HTMLElement,
    onIntent: (intent: ReaderShellIntent) => void = () => undefined,
    options: ReaderShellOptions = {},
  ) {
    this.intentHandler = onIntent;
    this.root = host.createDiv({ cls: 'abyss-documents' });
    this.root.dataset['abyssDocument'] = '';
    this.root.dataset['readingProfile'] = 'default';
    this.root.style.setProperty(
      '--abyss-reader-sidebar-width',
      `${boundedSidebarWidth(options.sidebarWidth)}px`,
    );
    this.announcer = new PoliteAnnouncer(this.root);

    const toolbarHost = this.root.createDiv({
      attr: {
        'aria-label': 'Document controls',
        'data-region': 'toolbar',
        role: 'toolbar',
      },
    });
    this.toolbar = new ReaderToolbar(toolbarHost, onIntent);
    this.bindSingleSearchMenu();

    this.body = this.root.createDiv({ cls: 'abyss-reader-body' });
    this.documentHost = this.body.createDiv({ attr: { 'data-region': 'document' } });
    this.documentHost.tabIndex = -1;
    this.annotationEditor = new AnnotationEditorPopover(
      this.root,
      options.annotationSuggestions ?? null,
      options.sourcePath ?? '',
    );
    const turns = new PageTurns(
      this.documentHost,
      (target, event) => this.touchTurnEnabled(target, event),
      {
        paged: () =>
          this.currentLayout.scrolling === 'page-by-page' &&
          (this.annotationToolbar?.tool ?? 'select') === 'select',
        tool: () => this.annotationToolbar?.tool ?? 'select',
        reading: () => this.root.hasAttribute('popover'),
        hideControlsOrReveal: () => {
          return this.toggleReadingControls();
        },
        turn: (side) => {
          this.turnFromEdge(side);
        },
        doubleTap: () => {
          this.setReadingMode(!this.root.hasAttribute('popover'));
        },
      },
    );
    this.cleanups.push(() => {
      turns.unload();
    });
    if (host.doc.body.hasClass('is-mobile')) this.observeKeyboardInset(host);
    const onKeyDown = (event: KeyboardEvent): void => {
      this.handleReaderShortcut(event);
    };
    const onEscape = (event: KeyboardEvent): void => {
      this.handleEscape(event);
    };
    this.root.addEventListener('keydown', onKeyDown, true);
    this.root.addEventListener('keydown', onEscape);
    this.cleanups.push(() => {
      this.root.removeEventListener('keydown', onKeyDown, true);
      this.root.removeEventListener('keydown', onEscape);
    });
  }

  private bindSingleSearchMenu(): void {
    const button = this.toolbar.sidebarButton;
    const show = (event: MouseEvent): void => {
      const { tabs } = this.features;
      if (tabs.length !== 1 || tabs[0] !== 'search') return;
      const provider = documentSearchProvider(this.root);
      if (provider === undefined) return;
      this.intentHandler({ type: 'open-sidebar', tab: 'search' });
      this.sidebar?.documentSearch?.menu(event, provider);
    };
    button.addEventListener('contextmenu', show);
    this.cleanups.push(() => {
      button.removeEventListener('contextmenu', show);
    });
  }

  private observeKeyboardInset(host: HTMLElement): void {
    const owner = host.win as Window & {
      ResizeObserver?: typeof ResizeObserver;
      MutationObserver: typeof MutationObserver;
    };
    const update = (): void => {
      const style = owner.getComputedStyle(host);
      const keyboard = parseFloat(style.getPropertyValue('--keyboard-height'));
      const bounds = host.getBoundingClientRect();
      // Obsidian can shrink the workspace AND pad the leaf for the same IME.
      // Reclaim only space that is already reserved below this leaf.
      const reserved = Math.max(0, owner.innerHeight - bounds.bottom);
      const duplicate = Math.min(keyboard, reserved);
      const padding = style.paddingBottom === '' ? 0 : parseFloat(style.paddingBottom);
      this.root.style.setProperty('--abyss-reserved', `${reserved + padding}px`);
      if (!Number.isFinite(duplicate) || duplicate <= 0 || padding < keyboard - 1) {
        this.root.style.removeProperty('min-height');
        return;
      }
      const available = bounds.height - parseFloat(style.paddingTop) - padding + duplicate;
      this.root.style.minHeight = `${Math.max(0, available)}px`;
    };
    if (typeof owner.ResizeObserver === 'function') {
      const observer = new owner.ResizeObserver(update);
      observer.observe(host);
      this.cleanups.push(() => {
        observer.disconnect();
      });
    } else {
      const observer = new owner.MutationObserver(update);
      observer.observe(host.doc.documentElement, { attributes: true, attributeFilter: ['style'] });
      this.cleanups.push(() => {
        observer.disconnect();
      });
    }
    update();
  }

  configureSurface(features: ReaderFeatures, targets: AnnotationTargets | undefined): void {
    this.targets = targets;
    this.toolbar.setFeatures(features);
    this.annotationEditor.setAnnotationTargets(
      targets,
      features.reflow === true ? this.documentHost : undefined,
    );
  }

  get features(): ReaderFeatures {
    return this.toolbar.features;
  }

  get sidebar(): ReaderSidebar | null {
    return this.sidebarValue;
  }

  get annotationToolbar(): AnnotationToolbar | null {
    return this.annotationToolbarValue;
  }

  get translation(): SelectionTranslation {
    return this.annotationEditor.translation;
  }

  observeReadOnlySelection(observer: NonNullable<DocumentViewport['selectionObserver']>): void {
    const palette: readonly AnnotationPaletteEntry[] = [];
    this.cleanups.push(
      observer.onSelection((selection) => {
        if (selection === null || !this.translation.enabled) {
          this.annotationEditor.closeTranslationOnly();
          return;
        }
        const opened = this.openAnnotationEditor({
          target: { kind: 'selection', selection, translationOnly: true },
          palette,
          resolveAnchor:
            observer.resolveAnchor !== undefined
              ? () => observer.resolveAnchor?.(selection.token) ?? null
              : undefined,
          onClose: () => observer.release?.(selection.token),
          onUpdate: () => false,
          onCreate: () => 'dismissed',
          onDelete: () => false,
        });
        // Selecting a translation replaces the native document range.
        if (opened) observer.retain?.(selection.token);
      }),
    );
  }

  get annotationEditorOpen(): boolean {
    return this.annotationEditor.isOpen;
  }

  get annotationEditorPendingChanges(): boolean {
    return this.annotationEditor.hasPendingChanges;
  }

  setLayout(layout: ReaderLayout): void {
    this.currentLayout = { ...layout };
    this.toolbar.setLayout(layout);
  }

  configureAnnotationToolbar(
    palette: readonly AnnotationPaletteEntry[],
    readOnlyReason: string | null,
    support: boolean | { eraser: boolean; penStyle: boolean } = false,
    tools?: readonly WritableAnnotationTool[],
  ): AnnotationToolbar {
    const penStyle = this.annotationToolbarValue?.penStyle;
    const shape = this.annotationToolbarValue?.shape;
    this.annotationToolbarValue?.destroy();
    this.annotationToolbarValue = new AnnotationToolbar(
      this.toolbar.annotationHost,
      palette,
      (intent) => {
        this.handleAnnotationToolbarIntent(intent);
      },
      {
        tools,
        readOnlyReason,
        supportsEraser: typeof support === 'boolean' ? support : support.eraser,
        supportsPenStyle: typeof support === 'boolean' || support.penStyle,
        penStyle,
        shape,
      },
    );
    this.toolbar.attachAnnotations(this.annotationToolbarValue);
    this.applyQuickHighlightState();
    return this.annotationToolbarValue;
  }

  private handleAnnotationToolbarIntent(intent: AnnotationToolbarIntent): void {
    if (intent.type !== 'set-annotation-tool') {
      this.intentHandler(intent);
      return;
    }
    const request = ++this.toolRequest;
    if (!this.closeAnnotationEditor('click-away')) return;
    // Keep subsequent shortcuts in the document even if the previous comment is still saving.
    this.readingViewport.focus({ preventScroll: true });
    if (!this.annotationEditorPendingChanges) {
      this.intentHandler(intent);
      return;
    }
    const toolbar = this.annotationToolbar;
    const generation = this.annotationEditorGeneration;
    this.flushAnnotationEditor()
      .then((saved) => {
        if (
          request !== this.toolRequest ||
          toolbar !== this.annotationToolbar ||
          generation !== this.annotationEditorGeneration
        )
          return;
        if (saved) this.intentHandler(intent);
        else this.announce('Could not save the comment. The tool has not changed.');
      })
      .catch((cause: unknown) => {
        console.error('[abyss-documents] Could not finish the comment before switching tools', {
          cause,
        });
        this.announce('Could not save the comment. The tool has not changed.');
      });
  }

  setQuickHighlightState(state: QuickHighlightState): void {
    this.quickHighlightState = state;
    this.applyQuickHighlightState();
  }

  openAnnotationEditor(
    request: AnnotationEditorPopoverRequest,
    options: AnnotationEditorOpenOptions = {},
  ): boolean {
    const annotation = editorTargetAnnotation(request.target);
    this.synchronizeAnnotationSelection(annotation, options);
    const generation = this.annotationEditorGeneration + 1;
    const lifecycle = this.captureAnnotationEditorLifecycle(
      annotation !== undefined || options.sidebarInvokerRowId !== undefined,
      options.sidebarInvokerRowId,
      generation,
    );
    const focusReturnTargetOwned = this.ownsSidebarFocusTransfer(lifecycle.sidebarInvoker);
    const opened = this.annotationEditor.open(
      {
        ...request,
        onClose: (reason, context) => {
          this.handleAnnotationEditorClose(request, lifecycle, reason, context);
        },
      },
      {
        dock: this.editorDock(lifecycle.sidebarInvoker),
        focusReturnTarget: lifecycle.sidebarInvoker,
        focusReturnTargetOwned,
      },
    );
    if (opened) {
      this.annotationEditorGeneration = generation;
      this.editorRowId = options.sidebarInvokerRowId;
      this.sidebarValue?.annotationsPanel?.setInlineEditor(
        lifecycle.sidebarInvoker?.dataset['annotationRowId'],
      );
    }
    return opened;
  }

  private editorDock(invoker?: HTMLButtonElement): HTMLElement | undefined {
    const sidebar = this.sidebarValue;
    if (invoker === undefined || sidebar?.isOpen !== true || sidebar.activeTab !== 'annotations')
      return undefined;
    return invoker.closest<HTMLElement>('.abyss-annotation-card-row') ?? undefined;
  }

  applySidebarAction(rowId: string, action: AnnotationCardAction): void {
    if (this.editorRowId === rowId && this.annotationEditor.isOpen)
      this.annotationEditor.applyCardAction(action);
  }

  private synchronizeAnnotationSelection(
    annotation: DocumentAnnotation | undefined,
    options: AnnotationEditorOpenOptions,
  ): void {
    if (annotation === undefined || options.preserveResolvedRow === true) return;
    const id =
      annotation.identity.kind === 'stable'
        ? annotation.identity.id
        : annotation.identity.fingerprint;
    this.sidebarValue?.annotationsPanel?.selectAnnotation(id, false);
  }

  private captureAnnotationEditorLifecycle(
    captureSelectedRow: boolean,
    sidebarInvokerRowId: string | undefined,
    generation: number,
  ): AnnotationEditorLifecycle {
    const selectedRow = captureSelectedRow
      ? (this.selectedAnnotationCard() ?? undefined)
      : undefined;
    const selectedRowId = selectedRow?.dataset['annotationRowId'];
    const sidebarInvoker =
      selectedRowId !== undefined && selectedRowId === sidebarInvokerRowId
        ? selectedRow
        : undefined;
    return { generation, selectedRowId, sidebarInvoker };
  }

  private selectedAnnotationCard(): HTMLButtonElement | null | undefined {
    return this.sidebarValue?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[aria-current="true"]',
    );
  }

  private ownsSidebarFocusTransfer(sidebarInvoker: HTMLButtonElement | undefined): boolean {
    if (sidebarInvoker === undefined) return false;
    const active = this.root.doc.activeElement;
    return (
      active === sidebarInvoker ||
      (active !== null &&
        (this.documentHost.contains(active) || this.annotationEditor.element.contains(active)))
    );
  }

  private handleAnnotationEditorClose(
    request: AnnotationEditorPopoverRequest,
    lifecycle: AnnotationEditorLifecycle,
    reason: AnnotationEditorCloseReason,
    context?: AnnotationEditorCloseContext,
  ): void {
    const focusAtCloseStart = this.root.doc.activeElement;
    try {
      if (context === undefined) request.onClose(reason);
      else request.onClose(reason, context);
    } finally {
      this.releaseAnnotationEditorLifecycle(lifecycle, reason, focusAtCloseStart, context);
      for (const listener of this.annotationEditorCloseListeners) listener();
    }
  }

  private releaseAnnotationEditorLifecycle(
    lifecycle: AnnotationEditorLifecycle,
    reason: AnnotationEditorCloseReason,
    focusAtCloseStart: Element | null,
    context: AnnotationEditorCloseContext | undefined,
  ): void {
    if (this.annotationEditorGeneration !== lifecycle.generation) return;
    const panel = this.sidebarValue?.annotationsPanel;
    const restore = this.ownsSidebarFocusReturn(lifecycle, reason, focusAtCloseStart, context);
    panel?.setInlineEditor();
    if (restore) {
      panel?.restoreInlineFocus();
    } else if (
      reason === 'external' &&
      lifecycle.sidebarInvoker !== undefined &&
      !lifecycle.sidebarInvoker.isConnected
    )
      panel?.focusRovingAnnotation();
  }

  private ownsSidebarFocusReturn(
    lifecycle: AnnotationEditorLifecycle,
    reason: AnnotationEditorCloseReason,
    focusAtCloseStart: Element | null,
    context: AnnotationEditorCloseContext | undefined,
  ): boolean {
    const contextFocusTarget = context?.focusTarget;
    const currentSelected = this.selectedAnnotationCard();
    return (
      reason === 'escape' &&
      this.root.doc.activeElement === focusAtCloseStart &&
      this.sidebarValue?.isOpen === true &&
      lifecycle.sidebarInvoker?.isConnected === true &&
      allowsSidebarFocusReturn(contextFocusTarget, lifecycle.sidebarInvoker) &&
      currentSelected === lifecycle.sidebarInvoker
    );
  }

  onAnnotationEditorClose(listener: () => void): () => void {
    this.annotationEditorCloseListeners.add(listener);
    return () => {
      this.annotationEditorCloseListeners.delete(listener);
    };
  }

  resolveAnnotationActivation(rowId: string): ResolvedAnnotationPanelActivation | null {
    return this.sidebarValue?.annotationsPanel?.resolveActivation(rowId) ?? null;
  }

  closeAnnotationEditor(reason?: AnnotationEditorCloseReason): boolean {
    return this.annotationEditor.close(reason);
  }

  async flushAnnotationEditor(retryAfter?: () => Promise<boolean>): Promise<boolean> {
    const generation = this.annotationEditorGeneration;
    if (await this.annotationEditor.flushPendingChanges()) return true;
    if (retryAfter === undefined || !(await retryAfter())) return false;
    if (generation !== this.annotationEditorGeneration || !this.annotationEditor.isOpen)
      return false;
    return this.annotationEditor.flushPendingChanges();
  }

  updateAnnotationEditorTarget(target: AnnotationEditorTarget): boolean {
    return this.annotationEditor.updateTarget(target);
  }

  invalidateAnnotationEditorGeometry(): void {
    this.annotationEditor.invalidateGeometry();
  }

  retryAnnotationEditorUpdates(): boolean {
    return this.annotationEditor.retryPendingUpdates();
  }

  get obsidianTheme(): ObsidianTheme {
    return this.root.doc.body.hasClass('theme-dark') ? 'dark' : 'light';
  }

  onThemeChange(listener: (theme: ObsidianTheme) => void): () => void {
    if (this.destroyed) return () => undefined;
    let theme = this.obsidianTheme;
    const OwnerMutationObserver = (
      this.root.win as Window & { MutationObserver: typeof MutationObserver }
    ).MutationObserver;
    const observer = new OwnerMutationObserver(() => {
      const nextTheme = this.obsidianTheme;
      if (nextTheme === theme) return;
      theme = nextTheme;
      listener(theme);
    });
    const options: MutationObserverInit = { attributeFilter: ['class'], attributes: true };
    observer.observe(this.root.doc.body, options);
    observer.observe(this.root.doc.documentElement, options);
    const cleanup = (): void => {
      observer.disconnect();
      const index = this.cleanups.indexOf(cleanup);
      if (index >= 0) this.cleanups.splice(index, 1);
    };
    this.cleanups.push(cleanup);
    return cleanup;
  }

  openSidebar(
    tab: ReaderSidebarTab,
    callbacks: ReaderSidebarCallbacks,
    focus = true,
  ): ReaderSidebar {
    this.root.removeAttribute('data-reading-controls');
    if (this.sidebarValue?.isOpen !== true) this.captureSidebarInvoker();
    this.sidebarValue ??= new ReaderSidebar(
      this.body,
      {
        ...callbacks,
        beforeHideAnnotations: () =>
          !this.annotationEditor.element.hasAttribute('data-docked') ||
          this.closeAnnotationEditor(),
        onClose: () => {
          this.setSidebarPressed(false);
          this.focusReturn.restore();
          this.announce('Document sidebar closed');
          callbacks.onClose();
        },
      },
      {
        tabs: this.features.tabs,
        pages: this.features.pages,
        hasOpenOverlay: () => this.annotationEditor.isOpen || hasOpenReaderMenu(this.root),
      },
    );
    if (this.sidebarValue.root.nextElementSibling !== this.documentHost)
      this.body.insertBefore(this.sidebarValue.root, this.documentHost);
    this.sidebarValue.open(tab, focus);
    this.setSidebarPressed(true);
    this.announce(`${sidebarLabel(tab)} sidebar opened`);
    return this.sidebarValue;
  }

  closeSidebar(): void {
    this.sidebarValue?.close();
  }

  announce(message: string): void {
    this.announcer.announce(message);
  }

  destroy(): boolean {
    if (this.destroyed) return true;
    if (!this.annotationEditor.destroy()) return false;
    this.destroyed = true;
    this.stopOverlays?.();
    this.nativeCover?.remove();
    for (const cleanup of [...this.cleanups]) cleanup();
    this.annotationEditorCloseListeners.clear();
    this.sidebarValue?.destroy();
    this.sidebarValue = null;
    this.focusReturn.clear();
    this.announcer.destroy();
    this.annotationToolbarValue?.destroy();
    this.annotationToolbarValue = null;
    this.toolbar.destroy();
    this.root.remove();
    return true;
  }

  private setSidebarPressed(pressed: boolean): void {
    this.root
      .querySelector('[data-control="sidebar"]')
      ?.setAttribute('aria-pressed', String(pressed));
  }

  private applyQuickHighlightState(): void {
    const toolbar = this.annotationToolbarValue;
    if (toolbar === null) return;
    toolbar.setColor(this.quickHighlightState.color);
    if (this.quickHighlightState.armed) toolbar.setTool('highlight');
    else if (toolbar.tool === 'highlight') toolbar.setTool('select');
  }

  private handleEscape(event: KeyboardEvent): void {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      isComposing(event) ||
      this.annotationEditor.isOpen ||
      hasOpenReaderMenu(this.root) ||
      (!this.quickHighlightState.armed && !this.root.hasAttribute('popover'))
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (this.quickHighlightState.armed)
      this.intentHandler({ type: 'set-annotation-tool', tool: 'select' });
    else this.setReadingMode(false);
  }

  private handleReaderShortcut(event: KeyboardEvent): void {
    if (this.handleDocumentShortcut(event)) return;
    if (this.handleNavigationShortcut(event)) return;
    if ((!event.ctrlKey && !event.metaKey) || event.altKey) return;
    const key = event.key.toLocaleLowerCase();
    if (key === 'f' && this.features.tabs.includes('search')) {
      event.preventDefault();
      event.stopPropagation();
      this.intentHandler({ type: 'open-sidebar', tab: 'search' });
      return;
    }
    this.handleHistoryShortcut(key, event);
  }

  private handleDocumentShortcut(event: KeyboardEvent): boolean {
    const { key } = event;
    const toolShortcut = /^[1-9]$/u.test(key);
    if (
      (!toolShortcut && !/^[=-]$/u.test(key)) ||
      this.root.hasAttribute('aria-busy') ||
      !this.readingKey(event, toolShortcut) ||
      !this.documentFocused(event, toolShortcut)
    )
      return false;
    if (!toolShortcut) {
      if (!this.features.zoom) return false;
      this.focusReadingViewport();
      this.intentHandler({ type: 'zoom-step', direction: key === '=' ? 1 : -1 });
    } else if (!this.chooseToolShortcut(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  private chooseToolShortcut(event: KeyboardEvent): boolean {
    return (
      !event.repeat &&
      this.features.writable &&
      this.annotationToolbar?.chooseShortcut(event.key) === true
    );
  }

  private documentFocused(event: KeyboardEvent, toolShortcut: boolean): boolean {
    const active = this.root.doc.activeElement;
    if (active === null || active !== event.target || !this.documentHost.contains(active))
      return false;
    return (
      this.allowsDocumentShortcut(active, toolShortcut) &&
      this.targets?.isDrawing?.() !== true &&
      this.root.doc.getSelection()?.isCollapsed !== false
    );
  }

  private allowsDocumentShortcut(active: Element, toolShortcut: boolean): boolean {
    // A selected PDF.js drawing can hold focus without accepting text input.
    return (
      this.targets?.isSelectedEditor(active) !== true ||
      (toolShortcut && this.targets.isFocusSink(active))
    );
  }

  private handleHistoryShortcut(key: string, event: KeyboardEvent): void {
    if (!this.features.writable || key !== 'z' || isTextEditingTarget(event.target, this.root))
      return;
    event.preventDefault();
    event.stopPropagation();
    this.intentHandler({ type: event.shiftKey ? 'redo-annotation' : 'undo-annotation' });
  }

  private toggleReadingControls(): boolean {
    if (this.annotationEditor.isOpen) return false;
    if (this.sidebar?.isOpen !== true) return !this.root.toggleAttribute('data-reading-controls');
    this.closeSidebar();
    return false;
  }

  readingTap(count: 1 | 2): void {
    if (this.annotationEditor.isOpen || hasOpenReaderMenu(this.root)) return;
    const reading = this.root.hasAttribute('popover');
    if (count === 2) this.setReadingMode(!reading);
    else if (reading) this.toggleReadingControls();
  }

  setReadingMode(enabled: boolean): void {
    const root = this.root;
    if (enabled === root.hasAttribute('popover')) return;
    if (enabled) {
      if (!this.enterReadingMode()) return;
    } else {
      this.stopOverlays?.();
      this.stopOverlays = undefined;
      root.removeAttribute('data-reading-controls');
      this.closeSidebar();
      this.nativeCover?.remove();
      this.nativeCover = null;
      if (root.isConnected) root.hidePopover();
      root.removeAttribute('popover');
    }
    this.announce(
      enabled ? 'Reading mode. Tap for tools, double tap to exit.' : 'Reading mode off',
    );
  }

  private enterReadingMode(): boolean {
    const root = this.root;
    if (
      !root.isConnected ||
      !root.doc.body.hasClass('is-mobile') ||
      typeof root.showPopover !== 'function'
    )
      return false;
    this.closeSidebar();
    // The top layer covers the workspace without moving the live PDF or its selection.
    root.setAttribute('popover', 'manual');
    root.showPopover();
    this.stopOverlays = observeReadingOverlays(root);
    // Obsidian 1.16 detects overlays above native mobile bars only on direct body children.
    if (root.doc.body.hasClass('has-native-chrome'))
      this.nativeCover = root.doc.body.createDiv({
        cls: 'abyss-documents abyss-reader-cover',
        attr: { 'aria-hidden': 'true', 'data-covers-native-chrome': 'true' },
      });
    return true;
  }

  private touchTurnEnabled(target: Element, event: PointerEvent): boolean {
    return (
      this.features.pages &&
      (this.currentLayout.scrolling === 'page-by-page' ||
        this.root.doc.body.hasClass('is-mobile')) &&
      !this.annotationEditor.isOpen &&
      (this.root.doc.body.hasClass('is-mobile') ||
        (this.annotationToolbar?.tool ?? 'select') === 'select') &&
      !hasOpenReaderMenu(this.root) &&
      !this.tappedAnnotation(target, event)
    );
  }

  private tappedAnnotation(target: Element, event: PointerEvent): boolean {
    return (
      (event.type === 'pointerup' || (this.annotationToolbar?.tool ?? 'select') !== 'select') &&
      this.targets?.isInteractiveMark?.(target, event.clientX, event.clientY) === true
    );
  }

  private get readingViewport(): HTMLElement {
    return (
      this.documentHost.querySelector<HTMLElement>('[data-document-viewport]') ?? this.documentHost
    );
  }

  // Zooming or turning a page can detach the focused text layer before the next key.
  private focusReadingViewport(): HTMLElement {
    const viewport = this.readingViewport;
    const active = this.root.doc.activeElement;
    if (active !== viewport && this.documentHost.contains(active))
      viewport.focus({ preventScroll: true });
    return viewport;
  }

  private handleNavigationShortcut(event: KeyboardEvent): boolean {
    const { key } = event;
    const axis = this.navigationAxis(key);
    if (
      axis === null ||
      !(this.features.pages || this.features.reflow === true) ||
      !this.readingKey(event)
    )
      return false;
    event.preventDefault();
    event.stopPropagation();
    const viewport = this.focusReadingViewport();
    if (axis === 'vertical') {
      // Native key repeat advances the same scroll container across page boundaries.
      viewport.scrollTop += key === 'ArrowDown' ? 40 : -40;
      return true;
    }
    this.turnFromEdge(key === 'ArrowLeft' ? -1 : 1);
    return true;
  }

  private turnFromEdge(side: -1 | 1): void {
    const next = this.features.rtl === true ? side === -1 : side === 1;
    this.intentHandler({ type: next ? 'next-page' : 'previous-page' });
  }

  private navigationAxis(key: string): 'horizontal' | 'vertical' | null {
    if (key === 'ArrowLeft' || key === 'ArrowRight') return 'horizontal';
    if (this.currentLayout.scrolling === 'continuous' && (key === 'ArrowDown' || key === 'ArrowUp'))
      return 'vertical';
    return null;
  }

  private readingKey(event: KeyboardEvent, toolShortcut = false): boolean {
    if (
      event.defaultPrevented ||
      isComposing(event) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    )
      return false;
    return (
      this.editorAllowsShortcut(toolShortcut) &&
      !hasOpenReaderMenu(this.root) &&
      this.navigationTarget(event.target)
    );
  }

  private editorAllowsShortcut(toolShortcut: boolean): boolean {
    if (!this.annotationEditor.isOpen) return true;
    return (
      toolShortcut &&
      (this.annotationToolbar?.tool ?? 'select') !== 'select' &&
      this.annotationEditor.isFloatingAnnotation
    );
  }

  private navigationTarget(target: EventTarget | null): boolean {
    const owner = this.root.ownerDocument.defaultView;
    if (owner === null || !(target instanceof owner.Element)) return false;
    return (
      target.closest(
        '[data-region="sidebar"], [data-region="toolbar"], button, a[href], [role="button"], [role="slider"], [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable]:not([contenteditable=false])',
      ) === null && !isTextEditingTarget(target, this.root)
    );
  }

  private captureSidebarInvoker(): void {
    const active = this.root.doc.activeElement;
    const invoker =
      active !== null && this.root.contains(active) && 'focus' in active
        ? (active as HTMLElement)
        : this.toolbar.sidebarButton;
    this.focusReturn.capture(this.root.hasAttribute('popover') ? this.readingViewport : invoker);
  }
}

function editorTargetAnnotation(
  target: AnnotationEditorPopoverRequest['target'],
): DocumentAnnotation | undefined {
  if (target.kind === 'selection') return undefined;
  if (target.kind === 'multiple') return target.annotations[0];
  return target.annotation;
}

function allowsSidebarFocusReturn(
  contextFocusTarget: HTMLElement | undefined,
  sidebarInvoker: HTMLButtonElement | undefined,
): boolean {
  if (contextFocusTarget?.isConnected !== true) return true;
  return sidebarInvoker?.isSameNode(contextFocusTarget) === true;
}

// Native menus and dialogs are siblings of the workspace. A z-index cannot
// lift them over the browser's top layer while the document is fullscreen.
function observeReadingOverlays(root: HTMLElement): () => void {
  const owner = root.win as Window & typeof globalThis;
  const promoted = new Map<HTMLElement, boolean>();
  const restore = (node: Node): void => {
    if (node instanceof owner.HTMLElement && promoted.has(node)) {
      node.removeAttribute('popover');
      node.removeClass('abyss-reading-overlay');
      if (promoted.get(node) === false) node.removeClass('abyss-documents');
      promoted.delete(node);
    }
  };
  const observer = new owner.MutationObserver((records) => {
    for (const record of records) {
      record.removedNodes.forEach(restore);
      for (const node of record.addedNodes) {
        if (
          !(node instanceof owner.HTMLElement) ||
          !node.isConnected ||
          !node.matches('.menu,.menu-bg,.modal-container,.suggestion-container') ||
          node.hasAttribute('popover')
        )
          continue;
        promoted.set(node, node.hasClass('abyss-documents'));
        node.addClass('abyss-documents', 'abyss-reading-overlay');
        node.setAttribute('popover', 'manual');
        node.showPopover();
      }
    }
  });
  const body = root.doc.body;
  observer.observe(body, { childList: true });
  return () => {
    observer.disconnect();
    for (const node of promoted.keys()) restore(node);
  };
}

function hasOpenReaderMenu(root: HTMLElement): boolean {
  const trigger = root.querySelector<HTMLElement>(
    '[aria-haspopup="menu"][aria-expanded="true"]:not([disabled])',
  );
  if (trigger === null) return false;
  return Array.from(root.ownerDocument.querySelectorAll<HTMLElement>('.menu')).some((menu) => {
    if (menu.hidden !== false) return false;
    const style = menu.win.getComputedStyle(menu);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
      return false;
    const bounds = menu.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0;
  });
}

function isTextEditingTarget(target: EventTarget | null, root: HTMLElement): boolean {
  const owner = root.ownerDocument.defaultView;
  if (owner === null || !(target instanceof owner.Element)) return false;
  return target.closest('input, textarea, select, [contenteditable="true"]') !== null;
}

function boundedSidebarWidth(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAXIMUM_SIDEBAR_WIDTH, Math.max(MINIMUM_SIDEBAR_WIDTH, Math.round(value)));
}

function sidebarLabel(tab: ReaderSidebarTab): string {
  if (tab === 'previews') return 'Pages';
  if (tab === 'outline') return 'Outline';
  if (tab === 'annotations') return 'Annotations';
  return 'Search';
}
