import { Notice, type App } from 'obsidian';
import {
  DEFAULT_PALETTE,
  validPalette,
  type AnnotationPaletteEntry,
  type PageColors,
} from '../settings.js';
import { ChoiceModal } from './choice-modal.js';
import { createIconButton, updateIconButtonLabel } from './icon-button.js';
import { ReaderMenus } from './reader-menus.js';
import { DEFAULT_CUSTOM_PROFILE } from './reading-profiles.js';

interface Preferences {
  readonly palette: readonly AnnotationPaletteEntry[];
  readonly custom: PageColors;
}
type Change = Pick<Preferences, 'custom'> | Pick<Preferences, 'palette'>;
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
  options: HTMLButtonElement;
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

function paletteRows(
  grid: HTMLElement,
  add: HTMLButtonElement,
  menus: ReaderMenus,
): {
  append: (entry: AnnotationPaletteEntry) => ColorRow;
  renumber: () => void;
  rows: readonly ColorRow[];
} {
  const rows: ColorRow[] = [];

  function append(entry: AnnotationPaletteEntry): ColorRow {
    const element = grid.createDiv({ cls: 'abyss-color-row' });
    const color = field(element, 'Color', entry.color, 'color');
    const name = field(element, 'Name', entry.name);
    const meaning = field(element, 'Meaning', entry.meaning);
    const options = createIconButton(element, { icon: 'ellipsis', label: 'Color options' });
    const row = { element, color, name, meaning, options };
    rows.push(row);
    menus.bind(options, (menu) => {
      const index = rows.indexOf(row);
      menu.addItem((item) =>
        item
          .setTitle('Move up')
          .setIcon('arrow-up')
          .setDisabled(index === 0)
          .onClick(() => {
            move(index, -1);
          }),
      );
      menu.addItem((item) =>
        item
          .setTitle('Move down')
          .setIcon('arrow-down')
          .setDisabled(index === rows.length - 1)
          .onClick(() => {
            move(index, 1);
          }),
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle('Remove color')
          .setIcon('trash-2')
          .onClick(() => {
            rows.splice(index, 1);
            element.remove();
            renumber();
            (rows[index]?.options ?? rows[index - 1]?.options ?? add).focus();
          }),
      );
    });
    return row;
  }

  function move(index: number, delta: -1 | 1): void {
    const row = rows[index];
    const other = rows[index + delta];
    if (row === undefined || other === undefined) return;
    rows[index] = other;
    rows[index + delta] = row;
    if (delta === -1) other.element.before(row.element);
    else other.element.after(row.element);
    renumber();
    row.options.focus();
  }

  function renumber(): void {
    rows.forEach(({ color, name, meaning, options }, i) => {
      color.setAttribute('aria-label', `Color ${i + 1}`);
      name.setAttribute('aria-label', `Name ${i + 1}`);
      meaning.setAttribute('aria-label', `Meaning ${i + 1}`);
      updateIconButtonLabel(options, `Options for color ${i + 1}`);
    });
  }

  return { append, renumber, rows };
}

function paletteDraft(
  host: HTMLElement,
  palette: readonly AnnotationPaletteEntry[],
  menus: ReaderMenus,
): Draft {
  const grid = host.createDiv({ cls: 'abyss-color-grid' });
  const header = grid.createDiv({ cls: 'abyss-color-header' });
  header.createSpan({ text: 'Color' });
  header.createSpan({ text: 'Name' });
  header.createSpan({ text: 'Meaning (optional)' });
  const add = host.createEl('button', {
    cls: 'abyss-add-color',
    type: 'button',
    text: 'Add color',
    attr: { 'data-action': 'add-color' },
  });
  const { rows, append, renumber } = paletteRows(grid, add, menus);
  palette.forEach(append);
  renumber();
  add.onclick = () => {
    const used = new Set(rows.map(({ color }) => color.value));
    let rgb = 0x40b8a5;
    while (used.has(`#${rgb.toString(16).padStart(6, '0')}`)) rgb = (rgb + 0x9e3779) % 0x1000000;
    const row = append({
      color: `#${rgb.toString(16).padStart(6, '0')}`,
      name: `Color ${rows.length + 1}`,
      meaning: '',
    });
    renumber();
    row.name.focus();
    row.name.select();
  };
  return () => paletteChange(rows);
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

export class ReaderPreferencesModal extends ChoiceModal<boolean> {
  constructor(
    app: App,
    private readonly section: keyof Preferences,
    private readonly initial: Preferences,
    private readonly persist: (change: Change) => Promise<void>,
  ) {
    super(app, false);
  }

  private menus: ReaderMenus | null = null;
  private committing = false;
  private dismissed = false;

  override onClose(): void {
    this.menus?.unload();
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
    this.contentEl.setAttribute('aria-busy', String(active));
    for (const control of this.contentEl.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      'input,button',
    ))
      control.disabled = active;
  }

  override onOpen(): void {
    this.contentEl.addClass('abyss-documents-settings');
    this.setTitle(this.section === 'palette' ? 'Annotation colors' : 'Custom theme');
    this.render(this.initial);
  }

  private render(data: Preferences): void {
    const host = this.contentEl;
    this.menus?.unload();
    host.empty();
    const palette = this.section === 'palette';
    let draft: Draft;
    if (palette) {
      this.menus = new ReaderMenus(host);
      draft = paletteDraft(host, data.palette, this.menus);
    } else draft = customDraft(host, data.custom);
    const error = host.createDiv({ cls: 'abyss-preference-error', attr: { role: 'alert' } });
    const reset = this.button('Reset', 'reset', () => {
      this.render({ palette: DEFAULT_PALETTE, custom: DEFAULT_CUSTOM_PROFILE });
    });
    const save = this.button(palette ? 'Save' : 'Apply', 'save', () => {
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
    host.querySelector('input')?.focus({ preventScroll: true });
  }
}
