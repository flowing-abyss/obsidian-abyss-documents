import { isComposing } from '@ui-sdk/core';
import { setIcon, type IconName, type Menu } from 'obsidian';
import {
  DEFAULT_READER_LAYOUT,
  adjacentPage,
  type ReaderLayout,
  type ReaderScale,
  type ReadingProfileId,
} from '../document-core/reading.js';
import type { AnnotationPaletteEntry, PageColors } from '../settings.js';
import type { AnnotationToolbar } from './annotation-toolbar.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { shouldRestoreMenuTriggerFocus } from './menu-focus.js';
import { ownerWindow } from './owner-dom.js';
import { ALL_READER_FEATURES, type ReaderFeatures } from './reader-features.js';
import { ReaderMenus } from './reader-menus.js';
import { PROFILE_OPTIONS, resolveReadingProfile } from './reading-profiles.js';
import { RovingButtons } from './roving-buttons.js';
import { applyInputHints } from './text-editing-guard.js';

function sidebarIcon({ tabs }: ReaderFeatures): IconName {
  return tabs.length === 1 && tabs[0] === 'search' ? 'search' : 'panel-left';
}

export type ReaderToolbarIntent =
  | {
      readonly type: 'edit-preferences';
      readonly section: 'palette' | 'custom' | 'tools' | 'annotationFormat' | 'translation';
    }
  | { readonly type: 'ocr' }
  | { readonly type: 'text-edit' }
  | { readonly type: 'toggle-image-inversion' }
  | { readonly type: 'toggle-sidebar'; readonly focus?: boolean }
  | { readonly type: 'go-to-page'; readonly pageIndex: number }
  | { readonly type: 'go-to-fraction'; readonly fraction: number }
  | { readonly type: 'previous-page' }
  | { readonly type: 'next-page' }
  | { readonly type: 'export-annotations' }
  | { readonly type: 'zoom-step'; readonly direction: -1 | 1 }
  | { readonly type: 'set-scale'; readonly scale: ReaderScale }
  | { readonly type: 'set-profile'; readonly profile: ReadingProfileId }
  | { readonly type: 'set-layout'; readonly layout: ReaderLayout };

interface FitChoice {
  readonly label: string;
  readonly value: ReaderScale;
}

const ZOOM_SECTION = 'abyss-documents-zoom';
const FIT_CHOICES: readonly FitChoice[] = [
  { label: 'Fit width', value: 'page-width' },
  { label: 'Fit page', value: 'page-fit' },
  { label: 'Fit height', value: 'page-height' },
];

const COMPACT_TOOLBAR_WIDTH = 760;
export class ReaderToolbar {
  private available = ALL_READER_FEATURES;
  private focus: RovingButtons<string> | undefined;
  private annotations: AnnotationToolbar | undefined;
  private readonly navigation: HTMLElement;
  private readonly zoom: HTMLElement;
  private readonly overflow: HTMLButtonElement;
  readonly annotationHost: HTMLElement;
  readonly root: HTMLElement;
  readonly sidebarButton: HTMLButtonElement;

  private readonly cleanups: Array<() => void> = [];
  private readonly menus: ReaderMenus;
  private readonly nextButton: HTMLButtonElement;
  private readonly pageInput: HTMLInputElement;
  private readonly pageTotal: HTMLElement;
  private readonly previousButton: HTMLButtonElement;

  private preferences?: { custom: PageColors; palette: readonly AnnotationPaletteEntry[] };
  private currentLayout: ReaderLayout = DEFAULT_READER_LAYOUT;
  private currentPageIndex = 0;
  imagesInverted: boolean | undefined;
  private currentProfile: ReadingProfileId = 'default';
  private preferredFit: ReaderScale = 'page-width';
  private currentScale: ReaderScale = 'page-width';
  private destroyed = false;
  private pageCount = 0;
  private progress?: HTMLButtonElement;
  private editButton?: HTMLButtonElement;

  constructor(
    host: HTMLElement,
    private readonly onIntent: (intent: ReaderToolbarIntent) => void,
  ) {
    this.root = host;
    this.root.addClass('abyss-reader-toolbar');
    this.menus = new ReaderMenus(this.root);
    const left = this.root.createDiv({
      cls: 'abyss-reader-toolbar-zone',
      attr: { 'data-toolbar-zone': 'left' },
    });
    const center = this.root.createDiv({
      cls: 'abyss-reader-toolbar-zone',
      attr: { 'data-toolbar-zone': 'center' },
    });
    const right = this.root.createDiv({
      cls: 'abyss-reader-toolbar-zone',
      attr: { 'data-toolbar-zone': 'right' },
    });

    this.sidebarButton = this.iconButton('sidebar', 'Toggle sidebar', 'panel-left', left);
    this.sidebarButton.setAttribute('aria-pressed', 'false');
    this.listen(this.sidebarButton, 'click', (event) => {
      const { tabs } = this.available;
      if (event.detail > 0 && tabs.length === 1 && tabs[0] === 'previews')
        this.onIntent({ type: 'toggle-sidebar', focus: false });
      else this.onIntent({ type: 'toggle-sidebar' });
    });

    const navigation = center.createDiv({ cls: 'abyss-reader-toolbar-navigation' });
    this.navigation = navigation;
    this.previousButton = this.iconButton(
      'previous-page',
      'Previous page',
      'chevron-left',
      navigation,
    );
    this.listen(this.previousButton, 'click', () => {
      this.onIntent({ type: 'previous-page' });
    });

    this.pageInput = navigation.createEl('input', {
      cls: 'abyss-reader-toolbar-page-field',
      attr: {
        'aria-label': 'Current page',
        'data-control': 'page-field',
        min: '1',
        step: '1',
      },
      type: 'number',
    });
    applyInputHints(this.pageInput, 'numeric');
    this.listen(this.pageInput, 'click', () => {
      if (this.pageInput.value === this.pageInput.defaultValue) this.pageInput.select();
    });
    this.listen(this.pageInput, 'keydown', (event) => {
      this.onPageKeyDown(event);
    });
    this.listen(this.pageInput, 'blur', () => {
      this.restorePageField();
    });

    this.pageTotal = navigation.createSpan({
      cls: 'abyss-reader-toolbar-page-total',
      attr: { 'aria-label': 'Total pages', 'data-control': 'page-total' },
    });
    this.nextButton = this.iconButton('next-page', 'Next page', 'chevron-right', navigation);
    this.listen(this.nextButton, 'click', () => {
      this.onIntent({ type: 'next-page' });
    });

    this.zoom = this.createZoom(left);

    this.annotationHost = right.createDiv({ cls: 'abyss-reader-toolbar-annotations' });

    const menuIcon = host.doc.body.hasClass('is-mobile') ? 'ellipsis' : 'ellipsis-vertical';
    const overflow = this.iconButton('overflow', 'More options', menuIcon, right);
    this.overflow = overflow;
    this.menus.bind(overflow, (menu) => {
      this.addOverflowChoices(menu);
    });
    this.refreshPageState();
    this.bindFocus();
    this.observeWidth(host);
  }

  private observeWidth(host: HTMLElement): void {
    const Resize = (host.win as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    if (Resize !== undefined) {
      const observer = new Resize(() => {
        this.annotations?.refreshShortcuts();
        this.focus?.refresh();
      });
      observer.observe(host);
      this.cleanups.push(() => {
        observer.disconnect();
      });
    }
  }

  attachAnnotations(toolbar: AnnotationToolbar): void {
    this.annotations = toolbar;
    toolbar.onToolChange = () => {
      this.focus?.refresh();
    };
    this.bindFocus();
  }

  private bindFocus(): void {
    this.focus?.unload();
    const controls = new Map<string, HTMLButtonElement | HTMLInputElement>();
    for (const element of this.root.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
      'button,input',
    )) {
      const key =
        element.dataset['control'] ??
        element.dataset['annotationGroup'] ??
        element.dataset['annotationTool'];
      if (key !== undefined) controls.set(key, element);
    }
    this.focus = new RovingButtons(this.root, controls, 'toolbar');
  }

  get features(): ReaderFeatures {
    return this.available;
  }

  private configureTextEdit(enabled: boolean): void {
    if (this.editButton !== undefined) {
      this.editButton.hidden = !enabled;
      return;
    }
    if (!enabled) return;
    const button = this.iconButton('text-edit', 'Edit text', 'pencil', this.root);
    this.overflow.before(button);
    this.editButton = button;
    this.listen(button, 'click', () => {
      this.onIntent({ type: 'text-edit' });
    });
    this.bindFocus();
  }

  setEditing(enabled: boolean): void {
    this.editButton?.setAttribute('aria-pressed', String(enabled));
  }

  private configureProgress(): void {
    const book = this.available.layout;
    const font = book || this.available.textEdit === true;
    if (!book) this.currentScale = 1;
    const label = book ? 'book' : 'document';
    this.previousButton.hidden = this.nextButton.hidden = !book;
    this.root.dataset['reflow'] = '';
    this.pageInput.hidden = this.pageTotal.hidden = true;
    this.progress = this.valueButton(this.navigation, 'progress', 'Reading progress', '0%');
    if (this.available.savesPosition === true)
      this.progress.setAttribute(
        'aria-description',
        `Anyone with the saved ${label} can read your position and notes.`,
      );
    this.menus.bind(this.progress, (menu) => {
      for (const [title, icon, fraction] of [
        [`Beginning of ${label}`, 'chevrons-left', 0],
        [`End of ${label}`, 'chevrons-right', 1],
      ] as const) {
        menu.addItem((item) =>
          item
            .setTitle(title)
            .setIcon(icon)
            .onClick(() => {
              this.onIntent({ type: 'go-to-fraction', fraction });
            }),
        );
      }
    });
    this.nextButton.before(this.progress);
    if (font)
      for (const [id, label, icon] of [
        ['zoom-out', 'Decrease font size', 'a-arrow-down'],
        ['zoom-in', 'Increase font size', 'a-arrow-up'],
      ] as const) {
        const button = this.zoom.querySelector<HTMLButtonElement>(`[data-control="${id}"]`);
        if (button === null) continue;
        updateIconButtonLabel(button, label);
        setIcon(button, icon);
      }
    const reset = this.valueButton(
      this.zoom,
      'reset-font',
      font ? 'Reset font size' : 'Reset zoom',
      '100%',
    );
    this.listen(reset, 'click', () => {
      this.onIntent({ type: 'set-scale', scale: 1 });
    });
    this.zoom.querySelector('[data-control=fit]')?.replaceWith(reset);
    this.bindFocus();
    this.refreshPageState();
  }
  setFeatures(features: ReaderFeatures): void {
    this.available = features;
    this.configureTextEdit(features.textEdit === true);
    this.sidebarButton.hidden = features.tabs.length === 0;
    setIcon(this.sidebarButton, sidebarIcon(features));
    this.navigation.hidden = !(features.pages || features.reflow === true);
    if (features.reflow === true && this.progress === undefined) {
      this.configureProgress();
    }
    this.zoom.hidden = !features.zoom;
    this.annotationHost.hidden = !features.annotationTools;
    this.updateOverflow(features);
    this.root.hidden =
      this.sidebarButton.hidden &&
      this.navigation.hidden &&
      this.annotationHost.hidden &&
      this.overflow.hidden === true &&
      features.textEdit !== true;
    this.focus?.refresh();
  }

  restoreOptionsFocus(): void {
    if (
      !this.destroyed &&
      this.overflow.isConnected &&
      shouldRestoreMenuTriggerFocus(this.overflow)
    )
      this.overflow.focus({ preventScroll: true });
  }

  setPreferences(custom: PageColors, palette: readonly AnnotationPaletteEntry[]): void {
    this.preferences = { custom, palette };
    this.setFeatures(this.available);
  }

  private canEditAnnotationPreferences(features: ReaderFeatures): boolean {
    return features.writable && features.customizeTools !== false && this.preferences !== undefined;
  }

  private hasDocumentActions(features: ReaderFeatures): boolean {
    return (
      features.ocr === true ||
      features.exportAnnotations ||
      (this.preferences !== undefined && (features.writable || features.translation === true))
    );
  }

  private updateOverflow(features: ReaderFeatures): void {
    const persistent = features.layout || features.appearance || this.hasDocumentActions(features);
    this.overflow.hidden = !(persistent || features.zoom || features.writable);
    if (persistent) delete this.overflow.dataset['overflow'];
    else if (features.zoom && features.writable) this.overflow.dataset['overflow'] = 'both';
    else this.overflow.dataset['overflow'] = features.zoom ? 'zoom' : 'tools';
  }

  setPageCount(pageCount: number): void {
    this.pageCount = Number.isFinite(pageCount) ? Math.max(0, Math.floor(pageCount)) : 0;
    this.currentPageIndex = this.clampPageIndex(this.currentPageIndex);
    this.refreshPageState();
  }

  setCurrentPage(pageIndex: number): void {
    this.currentPageIndex = this.clampPageIndex(pageIndex);
    this.refreshPageState();
  }

  setProfile(profile: ReadingProfileId): void {
    this.currentProfile = profile;
  }

  get scale(): ReaderScale {
    return this.currentScale;
  }

  setScale(scale: ReaderScale): void {
    this.currentScale = scale;
    if (this.available.reflow === true)
      this.zoom.querySelector('[data-control=reset-font]')?.replaceChildren(scaleLabel(scale));
  }

  setLayout(layout: ReaderLayout): void {
    this.currentLayout = { ...layout };
    this.refreshPageState();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.focus?.unload();
    this.focus = undefined;
    this.menus.unload();
  }

  private createZoom(left: HTMLElement): HTMLElement {
    const zoom = left.createDiv({ cls: 'abyss-reader-toolbar-zoom' });

    const zoomOut = this.iconButton('zoom-out', 'Zoom out', 'minus', zoom);
    this.listen(zoomOut, 'click', () => {
      this.onIntent({ type: 'zoom-step', direction: -1 });
    });
    this.createFitControl(zoom);
    const zoomIn = this.iconButton('zoom-in', 'Zoom in', 'plus', zoom);
    this.listen(zoomIn, 'click', () => {
      this.onIntent({ type: 'zoom-step', direction: 1 });
    });

    return zoom;
  }

  private valueButton(
    parent: HTMLElement,
    control: string,
    label: string,
    text: string,
  ): HTMLButtonElement {
    const button = parent.createEl('button', {
      cls: ['clickable-icon', 'abyss-reader-toolbar-button', 'abyss-reader-value'],
      type: 'button',
      attr: { 'data-control': control, 'data-toolbar-control': '' },
      text,
    });
    updateIconButtonLabel(button, label);
    return button;
  }

  private createFitControl(parent: HTMLElement): void {
    const fit = this.iconButton('fit', 'Fit width', 'scan-line', parent);
    fit.addClass('abyss-reader-fit-control');
    fit.setAttribute('aria-description', 'Right-click, hold or press Down for fit options');
    this.menus.bindPrimary(
      fit,
      (menu) => {
        this.addFitChoices(menu);
      },
      () => {
        this.onIntent({
          type: 'set-scale',
          scale: this.preferredFit,
        });
      },
    );
  }

  private iconButton(
    control: string,
    label: string,
    icon: IconName,
    parent: HTMLElement = this.root,
  ): HTMLButtonElement {
    return createIconButton(parent, {
      classes: ['abyss-reader-toolbar-button'],
      control,
      icon,
      label,
    });
  }

  private listen<K extends keyof HTMLElementEventMap>(
    element: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void {
    element.addEventListener(type, listener);
    this.cleanups.push(() => {
      element.removeEventListener(type, listener);
    });
  }

  private onPageKeyDown(event: KeyboardEvent): void {
    if (isComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.restorePageField();
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const value = this.pageInput.value.trim();
    if (!/^\d+$/u.test(value) || this.pageCount === 0) {
      this.restorePageField();
      return;
    }
    const pageNumber = Number(value);
    if (!Number.isSafeInteger(pageNumber)) {
      this.restorePageField();
      return;
    }
    const pageIndex = Math.min(this.pageCount - 1, Math.max(0, pageNumber - 1));
    if (this.root.doc.body.hasClass('is-mobile')) this.pageInput.blur();
    this.pageInput.value = String(pageIndex + 1);
    this.onIntent({ type: 'go-to-page', pageIndex });
  }

  setProgress(fraction: number, chapter: string): void {
    if (this.progress === undefined) return;
    const rounded = Math.round(fraction * 100);
    const value = `${String(fraction < 1 ? Math.min(99, rounded) : 100)}%`;
    const label = [chapter, `Reading progress ${value}`, 'Jump to beginning or end']
      .filter(Boolean)
      .join(' · ');
    if (this.progress.getAttribute('aria-label') === label) return;
    this.progress.textContent = value;
    updateIconButtonLabel(this.progress, label);
  }
  private restorePageField(): void {
    this.pageInput.value = this.pageCount === 0 ? '' : String(this.currentPageIndex + 1);
    this.pageInput.defaultValue = this.pageInput.value;
  }

  private refreshPageState(): void {
    this.restorePageField();
    const active = this.root.doc.activeElement;
    this.pageInput.style.setProperty(
      '--abyss-page-digits',
      String(Math.max(3, String(this.pageCount).length)),
    );
    if (this.available.reflow === true) {
      this.previousButton.disabled = this.nextButton.disabled = false;
      this.focus?.refresh();
      return;
    }
    this.pageInput.disabled = this.pageCount === 0;
    this.pageInput.max = String(this.pageCount);
    this.pageTotal.textContent = `/ ${this.pageCount}`;
    this.previousButton.disabled =
      adjacentPage(this.currentLayout, this.currentPageIndex, -1, this.pageCount) === null;
    this.nextButton.disabled =
      adjacentPage(this.currentLayout, this.currentPageIndex, 1, this.pageCount) === null;
    this.focus?.refresh();
    if (
      (active === this.previousButton || active === this.nextButton) &&
      active.matches(':disabled') &&
      !this.pageInput.disabled
    )
      this.pageInput.focus({ preventScroll: true });
  }

  private clampPageIndex(pageIndex: number): number {
    if (this.pageCount === 0 || !Number.isFinite(pageIndex)) return 0;
    return Math.min(this.pageCount - 1, Math.max(0, Math.floor(pageIndex)));
  }

  private addFitChoices(menu: Menu): void {
    for (const choice of FIT_CHOICES) {
      menu.addItem((item) => {
        item
          .setTitle(choice.label)
          .setSection(ZOOM_SECTION)
          .setChecked(choice.value === this.currentScale)
          .onClick(() => {
            this.preferredFit = choice.value;
            const button = this.zoom.querySelector<HTMLButtonElement>('[data-control="fit"]');
            if (button !== null) updateIconButtonLabel(button, choice.label);
            this.onIntent({ type: 'set-scale', scale: choice.value });
          });
      });
    }
  }

  private addOverflowChoices(menu: Menu): void {
    if (this.available.zoom && this.isCompact()) this.addCompactZoomChoices(menu);
    if (this.canEditAnnotationPreferences(this.available)) {
      const { title, preview } = this.previewTitle('tools', 'Customize tools…');
      setIcon(preview, 'sliders-horizontal');
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setSection('abyss-documents-customize')
          .onClick(() => {
            this.onIntent({ type: 'edit-preferences', section: 'tools' });
          }),
      );
      menu.addSeparator();
    }
    if (this.available.writable && this.isNarrowAnnotationToolbar())
      this.annotations?.addCompactChoices(menu);
    this.addReadingChoices(menu);
  }

  private addReadingChoices(menu: Menu): void {
    if (this.available.layout) this.addLayoutChoices(menu);
    if (this.available.appearance) {
      if (this.available.layout) menu.addSeparator();
      this.addAppearanceChoices(menu);
    }
    this.addDocumentActions(menu);
  }

  private addDocumentActions(menu: Menu): void {
    if (!this.hasDocumentActions(this.available)) return;
    const { layout, appearance, writable, exportAnnotations, translation } = this.available;
    if (layout || appearance) menu.addSeparator();
    const add = (
      section: 'translation' | 'palette' | 'annotationFormat',
      title: DocumentFragment,
    ): void => {
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setSection('abyss-documents-actions')
          .onClick(() => {
            this.onIntent({ type: 'edit-preferences', section });
          }),
      );
    };
    if (this.preferences !== undefined) {
      if (translation === true) {
        const { title, preview } = this.previewTitle('translation', 'Translation…');
        setIcon(preview, 'languages');
        add('translation', title);
      }
      if (writable) add('palette', this.paletteTitle(this.preferences.palette));
      if (writable || exportAnnotations) {
        const { title, preview } = this.previewTitle('format', 'Annotation format…');
        setIcon(preview, 'text-quote');
        add('annotationFormat', title);
      }
    }
    this.addOcrChoice(menu);
    if (exportAnnotations) this.addExportChoice(menu);
  }

  private addOcrChoice(menu: Menu): void {
    if (this.available.ocr === true) {
      const { title, preview } = this.previewTitle('ocr', 'OCR…');
      setIcon(preview, 'scan-text');
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setSection('abyss-documents-actions')
          .onClick(() => {
            this.onIntent({ type: 'ocr' });
          }),
      );
    }
  }

  private paletteTitle(palette: readonly AnnotationPaletteEntry[]): DocumentFragment {
    const { title, preview } = this.previewTitle('palette', 'Annotation colors…');
    for (const entry of palette.slice(0, 4)) {
      preview
        .createSpan({ cls: 'abyss-option-dot' })
        .setCssProps({ '--abyss-swatch': entry.color });
    }
    return title;
  }

  private previewTitle(
    kind: string,
    label: string,
  ): { title: DocumentFragment; preview: HTMLElement } {
    const owner = ownerWindow(this.root);
    const title = owner.createFragment();
    const row = owner.createSpan();
    row.className = 'abyss-documents abyss-option';
    const preview = row.createSpan({
      cls: 'abyss-option-preview',
      attr: { 'aria-hidden': 'true', 'data-preview': kind },
    });
    row.createSpan({ text: label });
    title.append(row);
    return { title, preview };
  }

  private addCompactZoomChoices(menu: Menu): void {
    const font =
      this.available.reflow === true && (this.available.layout || this.available.textEdit === true);
    menu.addItem((item) =>
      item
        .setSection(ZOOM_SECTION)
        .setTitle(`${font ? 'Font size' : 'Zoom'} · ${scaleLabel(this.currentScale)}`)
        .setIsLabel(true),
    );
    menu.addItem((item) => {
      item
        .setSection(ZOOM_SECTION)
        .setTitle(font ? 'Decrease font size' : 'Zoom out')
        .setIcon('minus')
        .onClick(() => {
          this.onIntent({ type: 'zoom-step', direction: -1 });
        });
    });
    menu.addItem((item) => {
      item
        .setSection(ZOOM_SECTION)
        .setTitle(font ? 'Reset font size' : 'Reset zoom')
        .setIcon('rotate-ccw')
        .setChecked(this.currentScale === 1)
        .onClick(() => {
          this.onIntent({ type: 'set-scale', scale: 1 });
        });
    });
    menu.addItem((item) => {
      item
        .setSection(ZOOM_SECTION)
        .setTitle(font ? 'Increase font size' : 'Zoom in')
        .setIcon('plus')
        .onClick(() => {
          this.onIntent({ type: 'zoom-step', direction: 1 });
        });
    });
    if (this.available.reflow === true) {
      menu.addSeparator();
      return;
    }
    menu.addItem((item) => item.setSection(ZOOM_SECTION).setTitle('Fit').setIsLabel(true));
    this.addFitChoices(menu);
    menu.addSeparator();
  }

  private addLayoutChoices(menu: Menu): void {
    const section = 'abyss-documents-layout';
    const group = (title: string): void => {
      menu.addItem((item) => item.setTitle(title).setIsLabel(true).setSection(section));
    };
    const choice = (title: string, kind: string, layout: ReaderLayout): void => {
      const sample = this.previewTitle(kind, title);
      sample.preview.createSpan({ cls: 'abyss-option-page' });
      if (kind === 'page-by-page')
        setIcon(sample.preview.createSpan({ cls: 'abyss-turn-icon' }), 'arrow-right');
      else if (kind !== 'single') sample.preview.createSpan({ cls: 'abyss-option-page' });
      menu.addItem((item) =>
        item
          .setTitle(sample.title)
          .setSection(section)
          .setChecked(
            layout.pages === this.currentLayout.pages &&
              layout.scrolling === this.currentLayout.scrolling,
          )
          .onClick(() => {
            this.onIntent({ type: 'set-layout', layout });
          }),
      );
    };
    if (this.available.reflow !== true || this.currentLayout.scrolling !== 'continuous') {
      group('Layout');
      choice('Single page', 'single', { ...this.currentLayout, pages: 'single' });
      choice(this.available.reflow === true ? 'Automatic spread' : 'Two pages', 'facing', {
        ...this.currentLayout,
        pages: 'facing',
      });
    }
    group('Scrolling');
    choice('Page by page', 'page-by-page', { ...this.currentLayout, scrolling: 'page-by-page' });
    choice('Continuous scrolling', 'continuous', {
      ...this.currentLayout,
      scrolling: 'continuous',
    });
  }

  private profileTitle(id: ReadingProfileId): DocumentFragment {
    const label =
      PROFILE_OPTIONS[id] + (id === 'custom' && this.preferences !== undefined ? '…' : '');
    const { title, preview } = this.previewTitle('theme', label);
    const theme = this.root.doc.body.hasClass('theme-dark') ? 'dark' : 'light';
    const colors = (id === 'custom' ? this.preferences?.custom : undefined) ??
      resolveReadingProfile(id, theme).pageColors ?? {
        background: '#ffffff',
        foreground: '#181818',
      };
    preview.setCssProps({ '--abyss-paper': colors.background, '--abyss-ink': colors.foreground });
    return title;
  }

  private addAppearanceChoices(menu: Menu): void {
    menu.addItem((item) =>
      item.setTitle('Appearance').setIsLabel(true).setSection('abyss-documents-appearance'),
    );
    for (const id of Object.keys(PROFILE_OPTIONS) as ReadingProfileId[]) {
      menu.addItem((item) => {
        item
          .setTitle(this.profileTitle(id))
          .setSection('abyss-documents-appearance')
          .setChecked(id === this.currentProfile)
          .onClick(() => {
            if (id === 'custom' && this.preferences !== undefined)
              this.onIntent({ type: 'edit-preferences', section: 'custom' });
            else this.onIntent({ type: 'set-profile', profile: id });
          });
      });
    }
    if (this.imagesInverted !== undefined) {
      const { title, preview } = this.previewTitle('inversion', 'Invert images');
      menu.addSeparator();
      setIcon(preview, this.imagesInverted ? 'toggle-right' : 'toggle-left');
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setSection('abyss-documents-images')
          .setChecked(this.imagesInverted === true)
          .onClick(() => {
            this.onIntent({ type: 'toggle-image-inversion' });
          }),
      );
    }
  }

  private addExportChoice(menu: Menu): void {
    const { title, preview } = this.previewTitle('export', 'Export annotations…');
    setIcon(preview, 'download');
    menu.addItem((item) => {
      item
        .setTitle(title)
        .setSection('abyss-documents-actions')
        .onClick(() => {
          this.onIntent({ type: 'export-annotations' });
        });
    });
  }

  private isCompact(): boolean {
    const width = this.root.getBoundingClientRect().width;
    return width > 0 && width <= COMPACT_TOOLBAR_WIDTH;
  }

  private isNarrowAnnotationToolbar(): boolean {
    if (this.annotations?.compact === true) return true;
    const width = this.root.getBoundingClientRect().width;
    return (
      (width > 0 && width <= 600) ||
      (typeof this.root.win.matchMedia === 'function' &&
        this.root.win.matchMedia('(pointer: coarse)').matches)
    );
  }
}

function scaleLabel(scale: ReaderScale): string {
  if (typeof scale === 'number') {
    return `${Math.round(scale * 100)}%`;
  }
  if (scale === 'page-fit') return 'Fit page';
  if (scale === 'page-height') return 'Fit height';
  return 'Fit width';
}
