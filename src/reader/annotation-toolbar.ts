import { setIcon, type IconName, type Menu } from 'obsidian';
import type { AnnotationTool } from '../document-core/annotation-interaction.js';
import {
  ANNOTATION_TOOLS,
  DEFAULT_TOOLS,
  SHAPES,
  isShape,
  type AnnotationPaletteEntry,
  type ShapeTool,
  type WritableAnnotationTool,
} from '../settings.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { ownerWindow } from './owner-dom.js';
import { ReaderMenus } from './reader-menus.js';

export type AnnotationToolbarIntent =
  | { readonly type: 'set-annotation-tool'; readonly tool: 'select' }
  | {
      readonly type: 'set-annotation-tool';
      readonly erase?: true;
      readonly tool: WritableAnnotationTool;
      readonly color: string;
    }
  | {
      readonly type: 'set-annotation-color';
      readonly tool: WritableAnnotationTool;
      readonly color: string;
    }
  | ({ readonly type: 'set-pen-style' } & PenStyle)
  | { readonly type: 'undo-annotation' }
  | { readonly type: 'redo-annotation' };

interface PenStyle {
  readonly thickness: number;
  readonly opacity: number;
}

interface AnnotationToolbarOptions {
  readonly tools?: readonly WritableAnnotationTool[] | undefined;
  readonly readOnlyReason?: string | null;
  readonly supportsEraser?: boolean;
  readonly supportsPenStyle?: boolean;
  readonly penStyle?: PenStyle | undefined;
  readonly shape?: ShapeTool | undefined;
}

export class AnnotationToolbar {
  readonly root: HTMLElement;
  onToolChange: (() => void) | undefined;

  private readonly menus: ReaderMenus;
  private readonly choices: ReadonlyArray<(typeof ANNOTATION_TOOLS)[number]>;
  private readonly toolColors = new Map<WritableAnnotationTool, string>();
  private style: PenStyle;
  private readonly shapes: ReadonlyArray<(typeof SHAPES)[number]>;
  private shapeButton?: HTMLButtonElement;
  private selectedShape: ShapeTool | undefined;

  get shape(): ShapeTool | undefined {
    return this.selectedShape;
  }

  private currentTool: AnnotationTool = 'select';
  private erasing = false;
  private destroyed = false;

  constructor(
    host: HTMLElement,
    private readonly palette: readonly AnnotationPaletteEntry[],
    private readonly onIntent: (intent: AnnotationToolbarIntent) => void,
    private readonly options: AnnotationToolbarOptions = {},
  ) {
    const { tools = DEFAULT_TOOLS, readOnlyReason = null } = options;
    this.style = options.penStyle ?? { thickness: 1, opacity: 100 };
    this.choices = tools.flatMap((id) => ANNOTATION_TOOLS.filter(({ tool }) => tool === id));
    this.shapes = SHAPES.filter(({ tool }) => tools.includes(tool));
    this.selectedShape =
      this.shapes.find(({ tool }) => tool === options.shape)?.tool ?? this.shapes[0]?.tool;
    this.root = ownerWindow(host).createDiv();
    this.root.className = 'abyss-annotation-toolbar';
    this.root.toggleAttribute(
      'data-many-tools',
      this.choices.length - Math.max(0, this.shapes.length - 1) > 6,
    );
    this.root.dataset['region'] = 'annotation-toolbar';
    this.root.setAttribute('role', 'group');
    this.root.setAttribute('aria-label', 'Annotation tools');
    if (readOnlyReason !== null) this.root.setAttribute('aria-description', readOnlyReason);
    host.append(this.root);
    this.menus = new ReaderMenus(this.root);
    this.createSelectControl();
    this.addToolControls(readOnlyReason);
    this.setTool('select');
  }

  get compact(): boolean {
    return (
      this.root.win
        .getComputedStyle(this.root)
        .getPropertyValue('--abyss-inactive-tool-display')
        .trim() === 'none'
    );
  }

  refreshShortcuts(): void {
    if (this.options.readOnlyReason != null || this.destroyed) return;
    const compact = this.compact;
    let slot = 0;
    for (const button of this.toolButtons()) {
      const shortcut =
        compact && button.hasAttribute('data-inactive-tool') ? undefined : String(++slot);
      if (button.dataset['toolShortcut'] === shortcut) continue;
      const keys = (button.getAttribute('aria-keyshortcuts') ?? '').replace(/^\d+\s*/u, '');
      if (shortcut === undefined) delete button.dataset['toolShortcut'];
      else button.dataset['toolShortcut'] = shortcut;
      button.setAttribute('aria-keyshortcuts', [shortcut, keys].join(' ').trim());
      updateIconButtonLabel(button, button.getAttribute('aria-label') ?? '');
    }
  }

  private toolButtons(): HTMLButtonElement[] {
    return Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-annotation-tool]'));
  }

  chooseShortcut(key: string): boolean {
    const button = this.toolButtons().find(
      (candidate) => candidate.dataset['toolShortcut'] === key,
    );
    const tool = button?.dataset['annotationTool'] as AnnotationTool | undefined;
    if (this.destroyed || button?.disabled !== false || tool === undefined || !this.hasTool(tool))
      return false;
    this.chooseTool(tool);
    return true;
  }

  private createSelectControl(): void {
    const select = this.iconButton('Select', 'mouse-pointer-2');
    select.dataset['annotationTool'] = 'select';
    this.menus.registerDomEvent(select, 'click', () => {
      this.chooseTool('select');
    });
  }

  private addToolControls(readOnlyReason: string | null): void {
    for (const choice of this.choices) {
      if (isShape(choice.tool) && choice.tool !== this.selectedShape) continue;
      const button = this.iconButton(choice.label, choice.icon);
      button.dataset['annotationTool'] = choice.tool;
      button.disabled = readOnlyReason !== null;
      button.setAttribute(
        'aria-description',
        choice.tool === 'ink' && this.options.supportsPenStyle !== false
          ? 'Right-click, hold or press Down for colors, thickness and opacity'
          : 'Right-click, hold or press Down for colors',
      );
      this.addToolColorMarker(button);
      if (isShape(choice.tool)) {
        this.bindShapes(button);
        continue;
      }
      this.menus.bindPrimary(
        button,
        (menu) => {
          this.populatePalette(menu, choice.tool);
        },
        () => {
          this.chooseTool(this.currentTool === choice.tool ? 'select' : choice.tool);
        },
      );
    }
  }

  private bindShapes(button: HTMLButtonElement): void {
    this.shapeButton = button;
    button.dataset['annotationGroup'] = 'shapes';
    button.setAttribute(
      'aria-description',
      'Right-click, hold or press Down for shapes and colors',
    );
    this.menus.bindPrimary(
      button,
      (menu) => {
        const active = this.selectedShape;
        if (active === undefined) return;
        if (this.shapes.length > 1) {
          for (const { icon, label, tool } of this.shapes)
            menu.addItem((item) =>
              item
                .setTitle(label)
                .setIcon(icon)
                .setChecked(tool === active)
                .onClick(() => {
                  this.chooseTool(tool);
                }),
            );
          menu.addSeparator();
        }
        this.populatePalette(menu, active);
      },
      () => {
        const active = this.selectedShape;
        if (active !== undefined) this.chooseTool(this.currentTool === active ? 'select' : active);
      },
    );
  }

  private reflectShape(tool: AnnotationTool): void {
    const button = this.shapeButton;
    if (button === undefined || this.selectedShape === tool) return;
    const shape = this.shapes.find((choice) => choice.tool === tool);
    if (shape === undefined) return;
    this.selectedShape = shape.tool;
    button.dataset['annotationTool'] = shape.tool;
    button.replaceChildren();
    setIcon(button, shape.icon);
    this.addToolColorMarker(button);
  }

  private get compactTool(): WritableAnnotationTool | undefined {
    if (this.currentTool !== 'select' && this.hasTool(this.currentTool)) return this.currentTool;
    const first = this.choices[0]?.tool;
    return first !== undefined && isShape(first) ? this.selectedShape : first;
  }

  addCompactChoices(menu: Menu): void {
    if (this.destroyed || this.options.readOnlyReason != null || this.choices.length < 2) return;
    menu.addItem((item) =>
      item.setTitle('Tools').setIsLabel(true).setSection('abyss-documents-tools'),
    );
    for (const choice of this.choices) {
      if (choice.tool === this.compactTool) continue;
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

  hasTool(tool: AnnotationTool): boolean {
    return tool === 'select' || this.choices.some((choice) => choice.tool === tool);
  }

  get penStyle(): PenStyle {
    return this.style;
  }

  setPenStyle(thickness: number, opacity: number): void {
    this.style = { thickness, opacity };
  }

  get tool(): AnnotationTool {
    return this.currentTool;
  }

  get color(): string {
    return this.colorFor('highlight');
  }

  colorFor(tool: WritableAnnotationTool): string {
    return this.toolColors.get(tool) ?? this.palette[0]?.color ?? '#ffd400';
  }

  setTool(tool: AnnotationTool, erase = false): void {
    this.erasing = tool === 'ink' && erase;
    this.currentTool = tool;
    this.reflectShape(tool);
    this.root.dataset['annotationMode'] = tool === 'highlight' ? 'sticky-highlight' : tool;
    this.root
      .closest('[data-abyss-document]')
      ?.toggleAttribute('data-select-tool', tool === 'select');
    for (const button of this.toolButtons()) {
      const key = button.dataset['annotationTool'];
      button.setAttribute('aria-pressed', String(key === tool));
      button.toggleAttribute('data-inactive-tool', key !== 'select' && key !== this.compactTool);
    }
    this.refreshShortcuts();
    this.refreshToolPresentations();
    this.onToolChange?.();
  }

  setColor(color: string): void;
  setColor(tool: WritableAnnotationTool, color: string): void;
  setColor(toolOrColor: string, nextColor?: string): void {
    const tool = nextColor === undefined ? 'highlight' : (toolOrColor as WritableAnnotationTool);
    const color = nextColor ?? toolOrColor;
    this.toolColors.set(tool, color);
    this.refreshToolPresentation(tool);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.onToolChange = undefined;
    this.menus.unload();
    this.root.remove();
  }

  private chooseTool(tool: AnnotationTool): void {
    // More may still be open in a second reader when its toolbar is rebuilt.
    if (this.destroyed) return;
    if (tool === 'select') {
      this.onIntent({ type: 'set-annotation-tool', tool });
      return;
    }
    this.onIntent({ color: this.colorFor(tool), type: 'set-annotation-tool', tool });
  }

  private chooseColor(tool: WritableAnnotationTool, color: string): void {
    this.onIntent({ type: 'set-annotation-color', tool, color });
  }

  private refreshToolPresentations(): void {
    for (const { tool } of this.choices) this.refreshToolPresentation(tool);
  }

  private refreshToolPresentation(tool: WritableAnnotationTool): void {
    const button = this.root.querySelector<HTMLButtonElement>(`[data-annotation-tool="${tool}"]`);
    if (button === null) return;
    if (tool === 'ink') this.updateInkIcon(button);
    if (tool === 'ink' && this.erasing) {
      updateIconButtonLabel(button, 'Eraser');
      return;
    }
    this.updateColorLabel(button, tool);
  }
  private updateInkIcon(button: HTMLButtonElement): void {
    if (button.hasAttribute('data-erasing') !== this.erasing) {
      button.toggleAttribute('data-erasing', this.erasing);
      button.replaceChildren();
      setIcon(button, this.erasing ? 'eraser' : 'pen-tool');
      if (!this.erasing) this.addToolColorMarker(button);
    }
  }

  private updateColorLabel(button: HTMLButtonElement, tool: WritableAnnotationTool): void {
    const currentColor = this.colorFor(tool);
    const entry = this.palette.find(
      ({ color }) => color.toLocaleLowerCase() === currentColor.toLocaleLowerCase(),
    );
    const semantic = entry === undefined ? currentColor : paletteLabel(entry);
    const label = this.choices.find((choice) => choice.tool === tool)?.label ?? tool;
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
          .setChecked(
            !(tool === 'ink' && this.erasing) &&
              entry.color.toLocaleLowerCase() === this.colorFor(tool).toLocaleLowerCase(),
          )
          .onClick(() => {
            this.chooseColor(tool, entry.color);
          });
      });
    }
    if (tool !== 'ink') return;
    if (this.options.supportsEraser === true) {
      if (this.palette.length > 0) menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle(this.paletteMenuTitle())
          .setChecked(this.erasing)
          .onClick(() => {
            this.onIntent({
              type: 'set-annotation-tool',
              tool: 'ink',
              erase: true,
              color: this.colorFor('ink'),
            });
          }),
      );
    }
    if (this.options.supportsPenStyle === false) return;
    this.addPenChoices(menu, 'thickness', [1, 2, 4, 8]);
    this.addPenChoices(menu, 'opacity', [25, 50, 75, 100]);
  }

  private addPenChoices(menu: Menu, property: keyof PenStyle, choices: readonly number[]): void {
    menu.addSeparator();
    const owner = ownerWindow(this.root);
    for (const value of choices) {
      const style = { ...this.style, [property]: value };
      const title = owner.createFragment();
      const sample = owner.createSpan();
      sample.className = 'abyss-documents abyss-pen-preview';
      sample.setAttribute('aria-hidden', 'true');
      sample.setCssProps({
        '--abyss-pen-thickness': `${style.thickness}px`,
        '--abyss-pen-opacity': String(style.opacity / 100),
      });
      title.append(
        sample,
        property === 'thickness' ? `Thickness · ${value} pt` : `Opacity · ${value}%`,
      );
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setChecked(this.style[property] === value)
          .onClick(() => {
            this.onIntent({ type: 'set-pen-style', ...style });
          }),
      );
    }
  }

  private paletteMenuTitle(entry?: AnnotationPaletteEntry): DocumentFragment {
    const owner = ownerWindow(this.root);
    const title = owner.createFragment();
    const mark = owner.createSpan();
    mark.className = 'abyss-documents abyss-palette-mark';
    mark.setAttribute('aria-hidden', 'true');
    const label = owner.createSpan();
    if (entry === undefined) {
      setIcon(mark, 'eraser');
      label.textContent = 'Eraser';
    } else {
      mark.addClass('abyss-documents-menu-color');
      mark.setCssProps({ '--abyss-documents-menu-color': entry.color });
      label.textContent = paletteLabel(entry);
    }
    title.append(mark, label);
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
}

function paletteLabel(entry: AnnotationPaletteEntry): string {
  const meaning = entry.meaning.trim();
  return meaning.length > 0 ? `${entry.name}, ${meaning}` : entry.name;
}
