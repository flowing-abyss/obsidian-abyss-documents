import { Notice, type App } from 'obsidian';
import {
  DEFAULT_PALETTE,
  validPalette,
  type AnnotationPaletteEntry,
  type PageColors,
} from '../settings.js';
import { ChoiceModal } from './choice-modal.js';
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

function paletteDraft(host: HTMLElement, palette: readonly AnnotationPaletteEntry[]): Draft {
  const grid = host.createDiv({ cls: 'abyss-color-grid' });
  grid.createSpan({ text: 'Color' });
  grid.createSpan({ text: 'Name' });
  grid.createSpan({ text: 'Meaning (optional)' });
  const fields = palette.map((entry, i) => {
    const color = field(grid, `Color ${i + 1}`, entry.color, 'color');
    const name = field(grid, `Name ${i + 1}`, entry.name);
    const meaning = field(grid, `Meaning ${i + 1}`, entry.meaning);
    return { color, name, meaning };
  });
  return () => {
    const entries = fields.map(({ color, name, meaning }) => ({
      color: color.value,
      name: name.value.trim(),
      meaning: meaning.value.trim(),
    }));
    if (!validPalette(entries))
      return { error: 'Give each color a name and use a different color for each row.' };
    return { palette: entries };
  };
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

  private committing = false;
  private dismissed = false;

  override onClose(): void {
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
    host.empty();
    const palette = this.section === 'palette';
    const draft = palette ? paletteDraft(host, data.palette) : customDraft(host, data.custom);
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
