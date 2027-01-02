import { isComposing } from '@ui-sdk/core';
import { Component, Platform, setIcon } from 'obsidian';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import type { DocumentLocation, SearchHit } from '../document-core/document.js';
import {
  AnnotationsPanel,
  type AnnotationPanelActivation,
  type AnnotationsPanelOptions,
} from './annotations-panel.js';
import { DocumentSearch } from './document-search.js';
import { OutlinePanel } from './outline-panel.js';
import { ownerWindow } from './owner-dom.js';
import { PagePreviews, type PagePreviewOptions } from './page-previews.js';
import { RovingButtons } from './roving-buttons.js';
import {
  SearchPanel,
  type SearchNavigationKind,
  type SearchPanelCallbacks,
} from './search-panel.js';

import { SIDEBAR_TABS, type ReaderSidebarTab } from './reader-features.js';
export type { ReaderSidebarTab } from './reader-features.js';

const SIDEBAR_INSTANCE_COUNTS = new WeakMap<Document, number>();

export interface ReaderSidebarCallbacks {
  readonly previews?: PagePreviewOptions | undefined;
  readonly canCopyText?: boolean;
  readonly annotationReadOnly?: boolean;
  readonly annotationColorMeanings?: Readonly<Record<string, string>>;
  readonly annotationColorNames?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly beforeHideAnnotations?: () => boolean;
  readonly onAnnotationNavigate?: (location: DocumentLocation) => void;
  readonly beforeAnnotationSelect?: () => boolean;
  readonly onAnnotationSelect?: (activation: AnnotationPanelActivation) => void;
  readonly renderAreaThumbnail?: AnnotationsPanelOptions['renderAreaThumbnail'];
  readonly onAreaImage?: AnnotationsPanelOptions['onAreaImage'];
  readonly onAnnotationCopy?: AnnotationsPanelOptions['onCopy'];
  readonly onAnnotationActivate?: (activation: AnnotationPanelActivation) => void;
  readonly onAnnotationTransfer?: (annotation: DocumentAnnotation, transfer: DataTransfer) => void;
  readonly onAnnotationTransferFailure?: (annotation: DocumentAnnotation, cause: unknown) => void;
  readonly onTabChange: (tab: ReaderSidebarTab) => void;
  readonly onOutlineNavigate: (location: DocumentLocation, label: string) => void;
  readonly onSearchNavigate: (hit: SearchHit, index: number, kind: SearchNavigationKind) => void;
  readonly searchPath?: () => string | undefined;
  readonly onSearchQuery: (query: string) => void;
}

interface ReaderSidebarOptions {
  readonly pages?: boolean;
  readonly mobile?: boolean;
  readonly hasOpenOverlay?: () => boolean;
  readonly tabs?: readonly ReaderSidebarTab[];
}

export class ReaderSidebar {
  private readonly listeners = new Component();
  readonly root: HTMLElement;
  readonly previews: PagePreviews | undefined;
  readonly outlinePanel: OutlinePanel | undefined;
  readonly documentSearch: DocumentSearch | undefined;
  readonly searchPanel: SearchPanel | undefined;
  readonly annotationsPanel: AnnotationsPanel | undefined;

  activeTab: ReaderSidebarTab = 'outline';
  isOpen = false;

  private readonly tabs: ReadonlyArray<(typeof SIDEBAR_TABS)[number]>;
  private readonly focus: RovingButtons<ReaderSidebarTab> | undefined;
  private readonly tabButtons = new Map<ReaderSidebarTab, HTMLButtonElement>();
  private readonly panelHost: HTMLElement;
  private readonly idPrefix: string;

  constructor(
    host: HTMLElement,
    private readonly callbacks: ReaderSidebarCallbacks,
    options: ReaderSidebarOptions = {},
  ) {
    this.listeners.load();
    const owner = ownerWindow(host);
    this.idPrefix = nextSidebarIdPrefix(host.doc);
    this.root = owner.createEl('aside');
    this.root.className = 'abyss-reader-sidebar';
    if (options.mobile ?? Platform.isMobile) this.root.addClass('is-mobile');
    this.root.dataset['region'] = 'sidebar';
    this.root.setAttribute('aria-label', 'Document sidebar');
    this.root.hidden = true;
    this.root.setAttribute('aria-hidden', 'true');

    this.tabs = SIDEBAR_TABS.filter(
      ({ id }) =>
        (id !== 'previews' || callbacks.previews !== undefined) &&
        (options.tabs?.includes(id) ?? true),
    );
    this.focus = this.createHeader();
    this.panelHost = owner.createDiv();
    this.panelHost.className = 'abyss-reader-sidebar-panels';
    this.root.append(this.panelHost);
    host.append(this.root);

    this.previews = this.createPreviews(callbacks.previews);
    if (this.supports('outline'))
      this.outlinePanel = new OutlinePanel(this.panelHost, (location, label) => {
        callbacks.onOutlineNavigate(location, label);
        if (location.coordinateSpace === 'text' && this.root.hasClass('is-mobile')) this.close();
        else this.dismissOverlay();
      });
    if (this.supports('annotations'))
      this.annotationsPanel = new AnnotationsPanel(this.panelHost, {
        ...annotationPanelOptions(callbacks),
        pages: options.pages ?? true,
        afterNavigate: () => {
          this.dismissOverlay();
        },
      });
    const searchCallbacks: SearchPanelCallbacks = {
      onClose: () => {
        this.close();
      },
      onNavigate: (hit, index, kind) => {
        callbacks.onSearchNavigate(hit, index, kind);
        if (kind === 'direct') this.dismissOverlay();
      },
      onQuery: (query) => {
        if (this.documentSearch?.request(query) !== true) callbacks.onSearchQuery(query);
      },
    };
    if (this.supports('search'))
      this.searchPanel = new SearchPanel(this.panelHost, searchCallbacks, options.pages);
    this.documentSearch = this.bindDocumentSearch(callbacks);
    this.bindPanels();
    this.bindDismissal(host, options);
    this.activateTab(this.tabs[0]?.id ?? 'outline');
  }

  private bindDocumentSearch(callbacks: ReaderSidebarCallbacks): DocumentSearch | undefined {
    const button = this.tabButtons.get('search');
    if (
      button !== undefined &&
      this.searchPanel !== undefined &&
      callbacks.searchPath !== undefined
    ) {
      const search = new DocumentSearch(
        this.searchPanel,
        callbacks.searchPath,
        callbacks.onSearchQuery,
        () => {
          this.selectTab('search', true);
        },
      );
      this.listeners.registerDomEvent(button, 'contextmenu', (event) => {
        search.menu(event);
      });
      this.listeners.register(() => {
        search.dispose();
      });
      return search;
    }
    return undefined;
  }
  private bindDismissal(host: HTMLElement, options: ReaderSidebarOptions): void {
    if (this.root.hasClass('is-mobile')) {
      const dismiss = host.createDiv({ cls: 'abyss-sidebar-dismiss' });
      this.listeners.registerDomEvent(dismiss, 'click', () => {
        this.close();
      });
      this.listeners.register(() => {
        dismiss.remove();
      });
    }
    this.listeners.registerDomEvent(this.root, 'keydown', (event) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        isComposing(event) ||
        options.hasOpenOverlay?.() === true
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
    });
  }

  private supports(tab: ReaderSidebarTab): boolean {
    return this.tabs.some(({ id }) => id === tab);
  }

  private createPreviews(previews: PagePreviewOptions | undefined): PagePreviews | undefined {
    if (!this.supports('previews') || previews === undefined) return undefined;
    return new PagePreviews(this.panelHost, {
      ...previews,
      navigate: (index) => {
        previews.navigate(index);
        this.dismissOverlay();
      },
    });
  }

  private bindPanels(): void {
    for (const { id, label } of this.tabs) {
      const panel = this.panel(id);
      if (panel === undefined) continue;
      if (this.focus === undefined) {
        panel.tabIndex = -1;
        panel.setAttribute('role', 'region');
        panel.setAttribute('aria-label', label);
        continue;
      }
      panel.id = this.panelId(id);
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', this.tabId(id));
    }
  }

  get tabLabels(): readonly string[] {
    return this.tabs.map((tab) => tab.label);
  }

  open(tab: ReaderSidebarTab, focus = true): void {
    if (this.panel(tab) === undefined) return;
    const changed = this.isOpen && tab !== this.activeTab;
    this.isOpen = true;
    this.root.hidden = false;
    this.root.removeAttribute('aria-hidden');
    if (changed) this.selectTab(tab, false);
    else this.activateTab(tab);
    if (!focus || tab !== this.activeTab) return;
    this.focusTab(tab);
  }

  private focusTab(tab: ReaderSidebarTab): void {
    if (tab === 'search') this.searchPanel?.focus();
    else {
      const target =
        this.tabButtons.get(tab) ??
        this.previews?.root.querySelector<HTMLButtonElement>('[tabindex="0"]') ??
        this.panel(tab);
      target?.focus({ preventScroll: true });
    }
  }

  updateColorLabels(
    labels: Pick<ReaderSidebarCallbacks, 'annotationColorMeanings' | 'annotationColorNames'>,
  ): void {
    this.annotationsPanel?.setColorLabels(
      labels.annotationColorMeanings ?? {},
      labels.annotationColorNames ?? {},
    );
  }

  private dismissOverlay(): void {
    if (
      !this.root.hasClass('is-mobile') &&
      this.root.win.getComputedStyle(this.root).position === 'absolute'
    )
      this.close();
  }

  close(): void {
    if (!this.isOpen || this.callbacks.beforeHideAnnotations?.() === false) return;
    this.isOpen = false;
    this.root.hidden = true;
    this.root.setAttribute('aria-hidden', 'true');
    this.previews?.setVisible(false);
    this.callbacks.onClose();
  }

  destroy(): void {
    this.isOpen = false;
    this.listeners.unload();
    this.focus?.unload();
    this.previews?.unload();
    this.outlinePanel?.destroy();
    this.searchPanel?.destroy();
    this.annotationsPanel?.destroy();
    this.root.remove();
  }

  private tabButton({ id: tab, label, icon }: (typeof SIDEBAR_TABS)[number]): HTMLButtonElement {
    const button = ownerWindow(this.root).createEl('button');
    button.type = 'button';
    button.className = 'abyss-reader-sidebar-tab';
    button.dataset['sidebarTab'] = tab;
    button.dataset['tab'] = tab;
    button.setAttribute('role', 'tab');
    button.id = this.tabId(tab);
    button.setAttribute('aria-controls', this.panelId(tab));
    const glyph = button.createSpan({
      cls: 'abyss-reader-tab-icon',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(glyph, icon);
    button.createSpan({ cls: 'abyss-reader-tab-label', text: label });
    button.setAttribute('aria-label', label);
    this.tabButtons.set(tab, button);
    return button;
  }

  private createHeader(): RovingButtons<ReaderSidebarTab> | undefined {
    if (this.tabs.length < 2) return undefined;
    const header = this.root.createDiv({ cls: 'abyss-reader-sidebar-header' });
    const tabs = header.createDiv({ cls: 'abyss-reader-sidebar-tabs' });
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Document sidebar');
    for (const tab of this.tabs) tabs.append(this.tabButton(tab));
    const focus = new RovingButtons(tabs, this.tabButtons, 'tabs', (tab) => {
      this.selectTab(tab, false);
    });
    for (const [tab, button] of this.tabButtons) {
      focus.registerDomEvent(button, 'click', () => {
        this.selectTab(tab, true);
      });
    }
    return focus;
  }

  private activateTab(tab: ReaderSidebarTab): void {
    this.activeTab = tab;
    this.focus?.select(tab);
    for (const [id, button] of this.tabButtons) {
      const active = id === tab;
      button.setAttribute('aria-selected', String(active));
      const panel = this.panel(id);
      if (panel !== undefined) panel.hidden = !active;
    }
    if (this.isOpen) this.refreshTab(tab);
  }
  private refreshTab(tab: ReaderSidebarTab): void {
    this.previews?.setVisible(tab === 'previews');
    if (tab === 'outline') this.outlinePanel?.revealCurrent();
    if (tab === 'annotations') this.annotationsPanel?.refreshViewport();
    if (tab === 'search') this.searchPanel?.refreshViewport();
  }

  private panel(tab: ReaderSidebarTab): HTMLElement | undefined {
    if (tab === 'previews') return this.previews?.root;
    if (tab === 'annotations') return this.annotationsPanel?.root;
    if (tab === 'outline') return this.outlinePanel?.root;
    return this.searchPanel?.root;
  }

  private selectTab(tab: ReaderSidebarTab, focusPanel: boolean): void {
    if (tab !== 'annotations' && this.callbacks.beforeHideAnnotations?.() === false) return;
    this.activateTab(tab);

    if (focusPanel && tab === 'search') this.searchPanel?.focus();
    this.callbacks.onTabChange(tab);
  }

  private tabId(tab: ReaderSidebarTab): string {
    return `${this.idPrefix}-tab-${tab}`;
  }

  private panelId(tab: ReaderSidebarTab): string {
    return `${this.idPrefix}-panel-${tab}`;
  }
}

function applyImageOptions(
  options: AnnotationsPanelOptions,
  callbacks: ReaderSidebarCallbacks,
): void {
  if (callbacks.renderAreaThumbnail !== undefined)
    Object.assign(options, { renderAreaThumbnail: callbacks.renderAreaThumbnail });
  if (callbacks.onAreaImage !== undefined)
    Object.assign(options, { onAreaImage: callbacks.onAreaImage });
}

function annotationPanelOptions(callbacks: ReaderSidebarCallbacks): AnnotationsPanelOptions {
  const options: AnnotationsPanelOptions = {
    canCopyText: callbacks.canCopyText === true,
    readOnly: callbacks.annotationReadOnly === true,
    onNavigate: callbacks.onAnnotationNavigate ?? (() => undefined),
  };
  applyImageOptions(options, callbacks);
  if (callbacks.onAnnotationCopy !== undefined)
    Object.assign(options, { onCopy: callbacks.onAnnotationCopy });
  if (callbacks.onAnnotationActivate !== undefined)
    Object.assign(options, { onActivate: callbacks.onAnnotationActivate });
  if (callbacks.beforeAnnotationSelect !== undefined)
    Object.assign(options, { beforeSelect: callbacks.beforeAnnotationSelect });
  if (callbacks.onAnnotationSelect !== undefined)
    Object.assign(options, { onSelect: callbacks.onAnnotationSelect });
  if (callbacks.annotationColorMeanings !== undefined)
    Object.assign(options, { colorMeanings: callbacks.annotationColorMeanings });
  if (callbacks.annotationColorNames !== undefined)
    Object.assign(options, { colorNames: callbacks.annotationColorNames });
  if (callbacks.onAnnotationTransfer !== undefined)
    Object.assign(options, { onTransfer: callbacks.onAnnotationTransfer });
  if (callbacks.onAnnotationTransferFailure !== undefined)
    Object.assign(options, { onTransferFailure: callbacks.onAnnotationTransferFailure });
  return options;
}

function nextSidebarIdPrefix(doc: Document): string {
  const instance = (SIDEBAR_INSTANCE_COUNTS.get(doc) ?? 0) + 1;
  SIDEBAR_INSTANCE_COUNTS.set(doc, instance);
  return `abyss-reader-sidebar-${instance}`;
}
