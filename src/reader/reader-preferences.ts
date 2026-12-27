import { Notice, Setting, setIcon, type App } from 'obsidian';
import {
  ANNOTATION_TOOLS,
  DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
  DEFAULT_PALETTE,
  DEFAULT_TOOLS,
  SHAPES,
  isShape,
  validPalette,
  type AnnotationPaletteEntry,
  type PageColors,
  type WritableAnnotationTool,
} from '../settings.js';
import { ANNOTATION_VARIABLES, annotationTemplateError } from './annotation-template.js';
import { ChoiceModal } from './choice-modal.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { DEFAULT_CUSTOM_PROFILE } from './reading-profiles.js';
import { SortableRows } from './sortable-rows.js';
import {
  DEFAULT_TRANSLATION,
  LANGUAGE_FALLBACKS,
  TRANSLATION_LANGUAGES,
  translationTarget,
  type TranslationSettings,
} from './translation-languages.js';

interface Preferences {
  readonly annotationFormat?: string;
  readonly translation?: TranslationSettings;
  readonly palette: readonly AnnotationPaletteEntry[];
  readonly custom: PageColors;
  readonly tools: readonly WritableAnnotationTool[];
}
interface ToolPreferences {
  readonly tools: readonly WritableAnnotationTool[];
  readonly toolOrder: readonly WritableAnnotationTool[];
}
type Change =
  | Pick<Preferences, 'custom'>
  | Pick<Preferences, 'palette'>
  | ToolPreferences
  | { readonly translation: TranslationSettings }
  | { readonly annotationFormat: string };
type Draft = () => Change | { error: string };

function field(
  row: HTMLElement,
  label: string,
  value: string,
  type: 'text' | 'color' = 'text',
): HTMLInputElement {
  const input = row.createEl('input', { type, attr: { 'aria-label': label } });
  input.value = value;
  return input;
}

interface ColorRow {
  element: HTMLElement;
  color: HTMLInputElement;
  name: HTMLInputElement;
  meaning: HTMLInputElement;
  handle: HTMLButtonElement;
  remove: HTMLButtonElement;
}

function paletteChange(rows: readonly ColorRow[]): ReturnType<Draft> {
  const entries = rows.map(({ color, name, meaning }) => ({
    color: color.value,
    name: name.value.trim(),
    meaning: meaning.value.trim(),
  }));
  if (entries.length === 0) return { error: 'Add at least one color.' };
  if (!validPalette(entries))
    return { error: 'Give each color a name and use a different color for each row.' };
  return { palette: entries };
}

function labelRows(rows: readonly ColorRow[]): void {
  rows.forEach(({ color, name, meaning, handle, remove }, i) => {
    color.setAttribute('aria-label', `Color ${i + 1}`);
    name.setAttribute('aria-label', `Name ${i + 1}`);
    meaning.setAttribute('aria-label', `Meaning ${i + 1}`);
    updateIconButtonLabel(handle, `Reorder color ${i + 1}`);
    updateIconButtonLabel(remove, `Remove color ${i + 1}`);
  });
}

function createColorRow(grid: HTMLElement, entry: AnnotationPaletteEntry): ColorRow {
  // The SDK mounts its drag preview outside the modal. Carry the scoped
  // tokens and the width container with it.
  const entryEl = grid.createDiv({
    cls: 'abyss-documents abyss-color-entry',
    attr: { role: 'listitem' },
  });
  const element = entryEl.createDiv({ cls: 'abyss-color-row' });
  const handle = createIconButton(element, {
    icon: 'grip-vertical',
    label: 'Reorder',
    control: 'reorder-color',
  });
  handle.setAttribute('aria-keyshortcuts', 'Space Enter ArrowUp ArrowDown Home End Escape');
  handle.setAttribute('aria-pressed', 'false');
  const swatch = element.createDiv({ cls: 'abyss-color-picker' });
  const color = field(swatch, 'Color', entry.color, 'color');
  const paint = (): void => {
    swatch.setCssProps({ '--abyss-swatch': color.value });
  };
  color.oninput = paint;
  paint();
  const name = field(element, 'Name', entry.name);
  const meaning = field(element, 'Meaning', entry.meaning);
  name.placeholder = 'Name';
  meaning.placeholder = 'Meaning';
  const remove = createIconButton(element, { icon: 'x', label: 'Remove', control: 'remove-color' });
  return { element: entryEl, handle, color, name, meaning, remove };
}

function paletteDraft(
  host: HTMLElement,
  palette: readonly AnnotationPaletteEntry[],
  bind: (order: SortableRows) => void,
): Draft {
  const grid = host.createDiv({ cls: 'abyss-color-grid' });
  const header = grid.createDiv({ cls: 'abyss-color-header', attr: { 'aria-hidden': 'true' } });
  header.createSpan();
  header.createSpan({ text: 'Color' });
  header.createSpan({ text: 'Name' });
  header.createSpan({ text: 'Meaning (optional)' });
  const add = host.createEl('button', {
    cls: 'abyss-add-color',
    type: 'button',
    text: 'Add color',
    attr: { 'data-action': 'add-color' },
  });
  const list = grid.createDiv({
    cls: 'abyss-color-list',
    attr: { role: 'list', 'aria-label': 'Annotation colors' },
  });
  const rows: ColorRow[] = [];
  function refresh(): void {
    labelRows(rows);
    const original = rows.slice();
    bind(
      new SortableRows(list, original, (indices) => {
        rows.splice(0, rows.length, ...indices.flatMap((i) => original[i] ?? []));
        labelRows(rows);
      }),
    );
  }
  function append(entry: AnnotationPaletteEntry): ColorRow {
    const row = createColorRow(list, entry);
    rows.push(row);
    row.remove.onclick = () => {
      const index = rows.indexOf(row);
      rows.splice(index, 1);
      row.element.remove();
      refresh();
      (rows[index]?.remove ?? rows[index - 1]?.remove ?? add).focus();
    };
    return row;
  }
  palette.forEach(append);
  refresh();
  add.onclick = () => {
    const used = new Set(rows.map(({ color }) => color.value));
    let rgb = 0x40b8a5;
    while (used.has(`#${rgb.toString(16).padStart(6, '0')}`)) rgb = (rgb + 0x9e3779) % 0x1000000;
    const row = append({
      color: `#${rgb.toString(16).padStart(6, '0')}`,
      name: `Color ${rows.length + 1}`,
      meaning: '',
    });
    refresh();
    row.name.focus();
    row.name.select();
  };
  return () => paletteChange(rows);
}

function toolRows(
  host: HTMLElement,
  { tools, toolOrder }: ToolPreferences,
  available: readonly WritableAnnotationTool[],
  save: (tools: WritableAnnotationTool[], order: WritableAnnotationTool[]) => void,
): SortableRows {
  host.createDiv({
    cls: 'abyss-tool-hint',
    text: 'Check tools to show them. Drag the handles to change their order.',
  });
  const grid = host.createDiv({
    cls: 'abyss-tool-grid',
    attr: { role: 'list', 'aria-label': 'Annotation tools' },
  });
  const pins = [
    ...ANNOTATION_TOOLS.filter(({ tool }) => !isShape(tool)),
    { label: 'Shapes', icon: 'shapes', tool: 'shapes' } as const,
  ];
  const controls = pins
    .flatMap(({ icon, label, tool }) => {
      const variants = (tool === 'shapes' ? SHAPES.map((shape) => shape.tool) : [tool]).filter(
        (variant) => available.includes(variant),
      );
      if (variants.length === 0) return [];
      const element = grid.createDiv({
        cls: 'abyss-documents abyss-tool-entry',
        attr: { role: 'listitem' },
      });
      const handle = createIconButton(element, {
        icon: 'grip-vertical',
        label: `Reorder ${label}`,
        control: 'reorder-tool',
      });
      handle.setAttribute('aria-keyshortcuts', 'Space Enter ArrowUp ArrowDown Home End Escape');
      const row = element.createEl('label', { cls: 'abyss-tool-option' });
      const input = row.createEl('input', {
        type: 'checkbox',
        attr: { 'aria-label': label, 'data-tool': tool },
      });
      input.value = label;
      const index = toolOrder.findIndex((variant) => variants.some((v) => v === variant));
      input.checked = variants.some((variant) => tools.includes(variant));
      const mark = row.createSpan({ cls: 'abyss-tool-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(mark, icon);
      row.createSpan({ text: label });
      return [{ variants, name: input, element, handle, index }];
    })
    .sort((a, b) => a.index - b.index);
  let rows = controls;
  const changed = (): void => {
    save(
      rows.flatMap(({ variants, name }) => (name.checked ? variants : [])),
      rows.flatMap(({ variants }) => variants),
    );
  };
  for (const row of rows) {
    grid.append(row.element);
    row.name.onchange = changed;
  }
  return new SortableRows(grid, controls, (indices) => {
    const next = indices.flatMap((i) => controls[i] ?? []);
    if (next.every((row, i) => row === rows[i])) return;
    rows = next;
    changed();
  });
}

function customDraft(host: HTMLElement, colors: PageColors): Draft {
  const sample = host.createDiv({ cls: 'abyss-paper-sample' });
  sample.createEl('strong', { cls: 'abyss-sample-title', text: 'Chapter one' });
  sample.createSpan({ text: 'The first light of morning filled the room.' });
  const row = host.createDiv({ cls: 'abyss-paper-fields' });
  const paper = field(
    row.createEl('label', { cls: 'abyss-paper-field', text: 'Paper' }),
    'Paper',
    colors.background,
    'color',
  );
  const ink = field(
    row.createEl('label', { cls: 'abyss-paper-field', text: 'Text' }),
    'Text',
    colors.foreground,
    'color',
  );
  const preview = (): void => {
    sample.setCssProps({ '--abyss-paper': paper.value, '--abyss-ink': ink.value });
  };
  row.oninput = preview;
  preview();
  return () =>
    paper.value === ink.value
      ? { error: 'Choose different colors for paper and text.' }
      : { custom: { background: paper.value, foreground: ink.value } };
}

function translationDraft(host: HTMLElement, value = DEFAULT_TRANSLATION): Draft {
  const translation = { ...value };
  const toggleLabel = 'Translate selections';
  new Setting(host)
    .setName(toggleLabel)
    .setDesc(
      'Applies to all documents. When enabled, the reader sends selected text to Google Translate.',
    )
    .addToggle((toggle) => {
      toggle.toggleEl.setAttribute('aria-label', toggleLabel);
      toggle.setValue(value.enabled).onChange((enabled) => {
        translation.enabled = enabled;
      });
    });
  const label = 'Translate to';
  new Setting(host).setName(label).addDropdown((dropdown) => {
    dropdown.selectEl.setAttribute('aria-label', label);
    const locale = translationTarget('auto');
    const names = new Intl.DisplayNames(locale, { type: 'language', fallback: 'none' });
    const name = (code: string): string => names.of(code) ?? LANGUAGE_FALLBACKS[code] ?? code;
    dropdown.addOption('auto', `Obsidian language (${name(locale)})`);
    const choices = TRANSLATION_LANGUAGES.map((code) => ({ code, label: name(code) }));
    const order = new Intl.Collator(locale);
    for (const choice of choices.sort((a, b) => order.compare(a.label, b.label)))
      dropdown.addOption(choice.code, choice.label);
    dropdown.setValue(value.targetLanguage).onChange((target) => {
      translation.targetLanguage = target;
    });
  });
  return () => ({ translation });
}

function formatDraft(host: HTMLElement, value = DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE): Draft {
  host.createDiv({
    cls: 'abyss-tool-hint',
    text: 'Used when you copy, drag, insert or export annotations as Markdown.',
  });
  const input = host.createEl('textarea', {
    cls: 'abyss-format-template',
    attr: {
      'aria-label': 'Markdown template',
      rows: '11',
      spellcheck: 'false',
      autocapitalize: 'off',
    },
  });
  input.value = value;
  const details = host.createEl('details', { cls: 'abyss-format-details' });
  details.createEl('summary', { cls: 'abyss-format-summary', text: 'Variables and examples' });
  const keys = details.createDiv({ cls: 'abyss-format-keys' });
  for (const [name, description] of Object.entries(ANNOTATION_VARIABLES)) {
    const token = `{{${name}}}`;
    const button = keys.createEl('button', {
      cls: 'abyss-format-key',
      text: token,
      attr: { type: 'button', 'aria-label': `Insert ${token}` },
    });
    button.onclick = () => {
      input.setRangeText(token, input.selectionStart, input.selectionEnd, 'end');
      input.focus();
    };
    keys.createSpan({ text: description });
  }
  const help = details.createDiv({ cls: 'abyss-format-help' });
  for (const [example, description] of [
    ['{{updated|date:"YYYY-MM-DD HH:mm"}}', 'Format a date in local time'],
    ['{% if comment %}…{% else %}…{% endif %}', 'Show content conditionally'],
    ['{{meaning ?? type}}', 'Use the first available value'],
    ['{{comment|unwrap}}', 'Join wrapped lines in comments or quotes. Keep paragraphs and lists.'],
    ['{{quote|blockquote}}', 'Quote each line. Leading > markers also repeat automatically.'],
  ] as const) {
    const row = help.createDiv();
    row.createEl('code', { cls: 'abyss-format-example', text: example });
    row.createDiv({ text: description });
  }
  return () => {
    const error = annotationTemplateError(input.value);
    return error === null ? { annotationFormat: input.value } : { error };
  };
}

export class ReaderPreferencesModal extends ChoiceModal<boolean> {
  constructor(
    app: App,
    private readonly section: keyof Preferences,
    private readonly initial: Preferences & {
      readonly available?: readonly WritableAnnotationTool[] | undefined;
      readonly toolOrder?: readonly WritableAnnotationTool[] | undefined;
    },
    private readonly persist: (change: Change) => Promise<void>,
  ) {
    super(app, false);
  }

  private order: SortableRows | null = null;
  private committing = false;
  private dismissed = false;

  override onClose(): void {
    this.order?.unload();
    if (this.committing) {
      // A write already handed to the vault cannot be cancelled by Back or Escape.
      this.dismissed = true;
      this.contentEl.empty();
      return;
    }
    super.onClose();
  }

  private busy(active: boolean): void {
    this.committing = active;
    this.contentEl.inert = active;
    this.contentEl.setAttribute('aria-busy', String(active));
    for (const control of this.contentEl.querySelectorAll<
      HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement
    >('input,button,textarea,select'))
      control.disabled = active;
  }

  override onOpen(): void {
    this.contentEl.addClass('abyss-documents-settings');
    this.setTitle(
      {
        annotationFormat: 'Annotation format',
        translation: 'Translation',
        tools: 'Customize tools',
        palette: 'Annotation colors',
        custom: 'Custom theme',
      }[this.section],
    );
    if (this.section === 'tools') this.openTools();
    else this.render(this.initial);
  }

  private openTools(): void {
    const all = ANNOTATION_TOOLS.map(({ tool }) => tool);
    const available = all.filter((tool) => this.initial.available?.includes(tool) ?? true);
    let saved: ToolPreferences = {
      tools: this.initial.tools,
      toolOrder: [...new Set([...(this.initial.toolOrder ?? this.initial.tools), ...all])],
    };
    let revision = 0;
    const render = (data: ToolPreferences): void => {
      this.order?.unload();
      this.contentEl.empty();
      this.order = toolRows(this.contentEl, data, available, save);
    };
    const save = (
      selected: readonly WritableAnnotationTool[],
      order: readonly WritableAnnotationTool[],
      redraw = false,
    ): void => {
      let next = 0;
      const toolOrder = saved.toolOrder.map((tool) =>
        available.includes(tool) ? (order[next++] ?? tool) : tool,
      );
      const tools = toolOrder.filter((tool) =>
        (available.includes(tool) ? selected : saved.tools).includes(tool),
      );
      const change = { tools, toolOrder };
      if (redraw) render(change);
      const request = ++revision;
      void this.persist(change)
        .then(() => {
          saved = change;
        })
        .catch((cause: unknown) => {
          if (request === revision && this.contentEl.isConnected) render(saved);
          new Notice('Could not save annotation tools. Try again.');
          console.error('[abyss-documents] Failed to save annotation tools', { tools, cause });
        });
    };
    this.titleEl.addClass('abyss-documents', 'abyss-tools-title');
    const reset = createIconButton(this.titleEl, { icon: 'rotate-ccw', label: 'Reset tools' });
    reset.dataset['action'] = 'reset';
    reset.onclick = () => {
      save(DEFAULT_TOOLS, available, true);
    };
    render(saved);
  }

  private render(data: Preferences): void {
    const host = this.contentEl;
    this.order?.unload();
    host.empty();
    const palette = this.section === 'palette';
    let draft: Draft;
    if (this.section === 'annotationFormat') draft = formatDraft(host, data.annotationFormat);
    else if (this.section === 'translation') draft = translationDraft(host, data.translation);
    else if (palette) {
      draft = paletteDraft(host, data.palette, (order) => {
        this.order?.unload();
        this.order = order;
      });
    } else draft = customDraft(host, data.custom);
    const error = host.createDiv({ cls: 'abyss-preference-error', attr: { role: 'alert' } });
    const reset = this.button('Reset', 'reset', () => {
      this.render({
        palette: DEFAULT_PALETTE,
        custom: DEFAULT_CUSTOM_PROFILE,
        tools: DEFAULT_TOOLS,
      });
    });
    const save = this.button(this.section === 'custom' ? 'Apply' : 'Save', 'save', () => {
      const change = draft();
      if ('error' in change) {
        error.textContent = change.error;
        return;
      }
      error.empty();
      this.busy(true);
      void this.persist(change)
        .then(() => {
          this.busy(false);
          this.complete(true);
        })
        .catch((cause: unknown) => {
          this.busy(false);
          if (this.dismissed) super.onClose();
          else save.focus();
          new Notice('Could not save reader preferences. Try again.');
          console.error('[abyss-documents] Failed to save reader preferences', {
            section: this.section,
            cause,
          });
        });
    });
    save.addClass('mod-cta');
    const actions = this.actions(reset, save);
    host.append(actions);
    host
      .querySelector<HTMLElement>('input,textarea,[role=switch],select')
      ?.focus({ preventScroll: true });
  }
}
