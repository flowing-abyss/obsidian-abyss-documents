import type { IconName, Menu } from 'obsidian';
import type { AnnotationTool } from '../document-core/annotation-interaction.js';
import type { AnnotationPaletteEntry } from '../settings.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { ownerWindow } from './owner-dom.js';
import { ReaderMenus } from './reader-menus.js';

export type AnnotationToolbarIntent =
  | { readonly type: 'set-annotation-tool'; readonly tool: 'select' }
  | {
      readonly type: 'set-annotation-tool';
      readonly tool: WritableAnnotationTool;
      readonly color: string;
    }
  | {
      readonly type: 'set-annotation-color';
      readonly tool: WritableAnnotationTool;
      readonly color: string;
    }
  | { readonly type: 'undo-annotation' }
  | { readonly type: 'redo-annotation' };

type WritableAnnotationTool = Exclude<AnnotationTool, 'select'>;

interface ToolChoice {
  readonly icon: IconName;
  readonly label: string;
  readonly tool: 'freetext' | 'ink';
}

const HIGHLIGHT = { icon: 'highlighter', label: 'Sticky Highlight', tool: 'highlight' } as const;
const TOOLS: readonly ToolChoice[] = [
  { icon: 'pen-tool', label: 'Ink', tool: 'ink' },
  { icon: 'type', label: 'Text', tool: 'freetext' },
];

export class AnnotationToolbar {
  readonly root: HTMLElement;
  onToolChange: (() => void) | undefined;

  private readonly cleanups: Array<() => void> = [];
  private readonly menus: ReaderMenus;
  private readonly palette: readonly AnnotationPaletteEntry[];
  private readonly toolColors: Record<WritableAnnotationTool, string>;

  private currentTool: AnnotationTool = 'select';
  private destroyed = false;

  constructor(
    host: HTMLElement,
    palette: readonly AnnotationPaletteEntry[],
    private readonly readOnlyReason: string | null,
    private readonly onIntent: (intent: AnnotationToolbarIntent) => void,
  ) {
    this.palette = palette;
    const defaultColor = palette[0]?.color ?? '#ffd400';
    this.toolColors = {
      freetext: defaultColor,
      highlight: defaultColor,
      ink: defaultColor,
    };
    this.root = ownerWindow(host).createDiv();
    this.root.className = 'abyss-annotation-toolbar';
    this.root.dataset['region'] = 'annotation-toolbar';
    this.root.dataset['annotationMode'] = 'select';
    this.root.setAttribute('role', 'group');
    this.root.setAttribute('aria-label', 'Annotation tools');
    if (readOnlyReason !== null) this.root.setAttribute('aria-description', readOnlyReason);
    host.append(this.root);
    this.menus = new ReaderMenus(this.root);
    this.createSelectControl();
    this.createQuickControl(readOnlyReason);
    this.addToolControls(readOnlyReason);
    this.refreshToolPresentations();
  }

  private createSelectControl(): void {
    const select = this.iconButton('Select', 'mouse-pointer-2');
    select.dataset['annotationTool'] = 'select';
    select.setAttribute('aria-pressed', 'true');
    this.listen(select, 'click', () => {
      this.chooseTool('select');
    });
  }

  private createQuickControl(readOnlyReason: string | null): HTMLButtonElement {
    const quick = this.root.createDiv({
      cls: ['abyss-reader-split-control', 'abyss-reader-quick-control'],
      attr: {
        'aria-label': 'Sticky Highlight',
        'data-control-group': 'quick-highlight',
        role: 'group',
      },
    });
    const quickButton = this.iconButton(HIGHLIGHT.label, HIGHLIGHT.icon, quick);
    quickButton.dataset['annotationTool'] = 'highlight';
    quickButton.addClass('abyss-reader-split-main');
    quickButton.disabled = readOnlyReason !== null;
    quickButton.setAttribute('aria-pressed', 'false');
    this.addToolColorMarker(quickButton);
    const populate = (menu: Menu): void => {
      this.populatePalette(menu, 'highlight');
    };
    this.menus.bindPrimary(quickButton, populate, () => {
      this.chooseTool(this.currentTool === 'highlight' ? 'select' : 'highlight');
    });
    const quickMenu = this.iconButton('Sticky Highlight colors', 'chevron-down', quick);
    quickMenu.dataset['control'] = 'quick-highlight-menu';
    quickMenu.addClass('abyss-reader-split-menu');
    quickMenu.disabled = readOnlyReason !== null;
    this.menus.bind(quickMenu, populate);
    return quickButton;
  }

  private addToolControls(readOnlyReason: string | null): void {
    for (const choice of TOOLS) {
      const split = this.root.createDiv({
        cls: ['abyss-reader-split-control', 'abyss-reader-annotation-tool-control'],
        attr: {
          'aria-label': `${choice.label} colors`,
          'data-control-group': `${choice.tool}-annotation`,
          role: 'group',
        },
      });
      const button = this.iconButton(choice.label, choice.icon, split);
      button.dataset['annotationTool'] = choice.tool;
      button.addClass('abyss-reader-split-main');
      button.disabled = readOnlyReason !== null;
      button.setAttribute('aria-pressed', 'false');
      this.addToolColorMarker(button);
      this.listen(button, 'click', () => {
        this.chooseTool(this.currentTool === choice.tool ? 'select' : choice.tool);
      });
      const disclosure = this.iconButton(`${choice.label} colors`, 'chevron-down', split);
      disclosure.dataset['control'] = `${choice.tool}-color-menu`;
      disclosure.addClass('abyss-reader-split-menu');
      disclosure.disabled = readOnlyReason !== null;
      this.menus.bind(disclosure, (menu) => {
        this.populatePalette(menu, choice.tool);
      });
    }
  }

  addCompactChoices(menu: Menu): void {
    if (this.destroyed || this.readOnlyReason !== null) return;
    const visible = this.currentTool === 'select' ? 'highlight' : this.currentTool;
    menu.addItem((item) =>
      item.setTitle('Tools').setIsLabel(true).setSection('abyss-documents-tools'),
    );
    for (const choice of [HIGHLIGHT, ...TOOLS]) {
      if (choice.tool === visible) continue;
      menu.addItem((item) => {
        item
          .setTitle(choice.label)
          .setIcon(choice.icon)
          .setSection('abyss-documents-tools')
          .onClick(() => {
            this.chooseTool(choice.tool);
          });
      });
    }
    menu.addSeparator();
  }

  get tool(): AnnotationTool {
    return this.currentTool;
  }

  get color(): string {
    return this.toolColors.highlight;
  }

  colorFor(tool: WritableAnnotationTool): string {
    return this.toolColors[tool];
  }

  setTool(tool: AnnotationTool): void {
    this.currentTool = tool;
    this.root.dataset['annotationMode'] = tool === 'highlight' ? 'sticky-highlight' : tool;
    for (const button of Array.from(
      this.root.querySelectorAll<HTMLElement>('[data-annotation-tool]'),
    )) {
      const active = button.dataset['annotationTool'] === tool;
      button.setAttribute('aria-pressed', String(active));
      button.closest('.abyss-reader-split-control')?.toggleAttribute('data-active-split', active);
    }
    this.refreshToolPresentations();
    this.onToolChange?.();
  }

  setColor(color: string): void;
  setColor(tool: WritableAnnotationTool, color: string): void;
  setColor(toolOrColor: string, nextColor?: string): void {
    const tool = nextColor === undefined ? 'highlight' : (toolOrColor as WritableAnnotationTool);
    const color = nextColor ?? toolOrColor;
    this.toolColors[tool] = color;
    this.refreshToolPresentation(tool);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.onToolChange = undefined;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.menus.unload();
    this.root.remove();
  }

  private chooseTool(tool: AnnotationTool): void {
    if (tool === 'select') {
      this.onIntent({ type: 'set-annotation-tool', tool });
      return;
    }
    this.onIntent({ color: this.toolColors[tool], type: 'set-annotation-tool', tool });
  }

  private chooseColor(tool: WritableAnnotationTool, color: string): void {
    this.onIntent({ type: 'set-annotation-color', tool, color });
  }

  private refreshToolPresentations(): void {
    for (const tool of ['highlight', 'ink', 'freetext'] as const)
      this.refreshToolPresentation(tool);
  }

  private refreshToolPresentation(tool: WritableAnnotationTool): void {
    const button = this.root.querySelector<HTMLButtonElement>(`[data-annotation-tool="${tool}"]`);
    if (button === null) return;
    const currentColor = this.toolColors[tool];
    const entry = this.palette.find(
      ({ color }) => color.toLocaleLowerCase() === currentColor.toLocaleLowerCase(),
    );
    const semantic = entry === undefined ? currentColor : paletteLabel(entry);
    const label = [HIGHLIGHT, ...TOOLS].find((choice) => choice.tool === tool)?.label ?? tool;
    updateIconButtonLabel(button, `${label}, ${semantic}`);
    button.style.setProperty('--abyss-annotation-tool-color', currentColor);
  }

  private addToolColorMarker(button: HTMLButtonElement): void {
    const marker = ownerWindow(this.root).createSpan();
    marker.className = 'abyss-reader-tool-color';
    marker.setAttribute('aria-hidden', 'true');
    button.append(marker);
  }

  private populatePalette(menu: Menu, tool: WritableAnnotationTool): void {
    for (const entry of this.palette) {
      menu.addItem((item) => {
        item
          .setTitle(this.paletteMenuTitle(entry))
          .setChecked(entry.color.toLocaleLowerCase() === this.toolColors[tool].toLocaleLowerCase())
          .onClick(() => {
            this.chooseColor(tool, entry.color);
          });
      });
    }
  }

  private paletteMenuTitle(entry: AnnotationPaletteEntry): DocumentFragment {
    const owner = ownerWindow(this.root);
    const title = owner.createFragment();
    const swatch = owner.createSpan();
    swatch.className = 'abyss-documents abyss-documents-menu-color';
    swatch.setCssProps({ '--abyss-documents-menu-color': entry.color });
    swatch.setAttribute('aria-hidden', 'true');
    const label = owner.createSpan();
    label.textContent = paletteLabel(entry);
    title.append(swatch, label);
    return title;
  }

  private iconButton(
    label: string,
    icon: IconName,
    parent: HTMLElement = this.root,
  ): HTMLButtonElement {
    return createIconButton(parent, {
      classes: ['abyss-annotation-tool'],
      icon,
      label,
    });
  }

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void {
    target.addEventListener(type, listener);
    this.cleanups.push(() => {
      target.removeEventListener(type, listener);
    });
  }
}

function paletteLabel(entry: AnnotationPaletteEntry): string {
  const meaning = entry.meaning.trim();
  return meaning.length > 0 ? `${entry.name}, ${meaning}` : entry.name;
}
