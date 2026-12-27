import {
  Component,
  getLanguage,
  Modal,
  Notice,
  Platform,
  setIcon,
  Setting,
  type App,
} from 'obsidian';
import type { DocumentTextCoverage } from '../document-core/document.js';
import type * as OcrTools from '../ocr/desktop-ocr.js';
import type { OcrContext, OcrJob } from '../ocr/ocr-job.js';
import type { OcrProgress } from '../ocr/ocr-provider.js';
import { createTextButton } from '../ui/text-button.js';

const key = 'abyss-documents:ocr';
const scripts: Record<string, string> = {
  Cyrillic: 'rus ukr bel bul srp kaz',
  Latin: 'eng deu fra spa ita por nld pol',
  Greek: 'ell',
  Arabic: 'ara fas',
  Hebrew: 'heb',
  Han: 'chi_sim chi_tra',
  Hangul: 'kor',
  Devanagari: 'hin',
};
const phases = {
  loading: 'Preparing PDF',
  recognizing: 'Recognizing text',
  writing: 'Saving PDF',
  verifying: 'Checking PDF',
};

export function suggestLanguage(
  languages: readonly string[],
  script: string | null,
  locale: string,
): string | undefined {
  let language = 'en';
  try {
    language = new Intl.Locale(locale).language;
  } catch {
    // An unrecognized Obsidian locale should not prevent manual selection.
  }
  const preferred = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(
    language,
  );
  const local = languages.find((id) => languageName(id) === preferred);
  const group = scripts[script ?? '']?.split(' ') ?? [];
  return (
    [local, ...group].find(
      (id) => id !== undefined && group.includes(id) && languages.includes(id),
    ) ??
    local ??
    (languages.includes('eng') ? 'eng' : languages[0])
  );
}

function languageName(id: string): string {
  if (!/^[a-z]{3}$/u.test(id)) return id;
  return new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(id) ?? id;
}

function dropdown(
  host: HTMLElement,
  label: string,
  options: Record<string, string>,
): HTMLSelectElement {
  const row = new Setting(host).setName(label);
  const select = row.controlEl.createEl('select', {
    cls: 'dropdown',
    attr: { 'aria-label': label },
  });
  for (const [value, text] of Object.entries(options)) select.createEl('option', { text, value });
  return select;
}

function examplePath(): string {
  if (Platform.isWin) return 'C:\\Tools\\ocrmypdf.exe';
  return Platform.isMacOS ? '/opt/homebrew/bin/ocrmypdf' : '/usr/bin/ocrmypdf';
}

export class OcrModal extends Modal {
  private readonly bindings = new Component();
  private readonly models = new Set<string>();
  private manual = false;
  private closed = false;
  private writing = false;
  private testing: AbortController | null = null;
  private running: AbortController | null = null;
  private readonly inspection = new AbortController();
  private coverage: DocumentTextCoverage | null | undefined = undefined;
  private connected = false;
  private engine!: HTMLElement;
  private version!: HTMLElement;
  private change!: HTMLButtonElement;
  private test!: HTMLButtonElement;
  private path!: HTMLInputElement;
  private pages!: HTMLSelectElement;
  private target!: HTMLSelectElement;
  private languages!: HTMLElement;
  private status!: HTMLElement;
  private bar!: HTMLProgressElement;
  private start!: HTMLButtonElement;
  private cancel!: HTMLButtonElement;
  private controls!: HTMLFieldSetElement;

  constructor(
    app: App,
    private readonly ctx: OcrContext,
    private readonly tools: typeof OcrTools,
    private readonly run: (job: OcrJob) => Promise<boolean>,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.bindings.load();
    this.setTitle('Recognize text');
    this.modalEl.addClass('abyss-documents', 'abyss-reader-modal');
    const root = this.contentEl;
    root.addClass('abyss-documents', 'abyss-reader-dialog', 'abyss-ocr');
    this.controls = root.createEl('fieldset', { cls: 'abyss-ocr-settings' });
    this.settings();
    this.status = root.createDiv({ attr: { role: 'status' } });
    this.bar = root.createEl('progress', {
      cls: 'abyss-ocr-progress',
      attr: { 'aria-label': 'OCR progress' },
    });
    this.bar.hidden = true;
    const actions = root.createDiv({ cls: 'modal-button-container' });
    this.start = this.button(actions, 'start', 'Start', () => {
      this.begin();
    });
    this.start.addClass('mod-cta');
    this.cancel = this.button(actions, 'cancel', 'Cancel', () => {
      this.close();
    });
    const close = (): void => {
      if (!this.writing) this.close();
    };
    this.ctx.signal.addEventListener('abort', close, { once: true });
    this.bindings.register(() => {
      this.ctx.signal.removeEventListener('abort', close);
    });
    this.inspect().catch((cause: unknown) => {
      if (this.inspection.signal.aborted) return;
      console.warn('[abyss-documents] Cannot check PDF text coverage', { cause });
      this.coverage = null;
      this.updateSelection();
    });
    this.probe();
  }

  private async inspect(): Promise<void> {
    const { signal } = this.inspection;
    const stats = await this.ctx.engine.inspect(this.ctx.pageIndex, signal);
    if (signal.aborted) return;
    this.coverage = stats;
    const option = this.pages.options[0];
    if (option !== undefined)
      option.textContent = `Pages without text (${stats.total - stats.withText})`;
    this.updateSelection();
  }

  private get allHaveText(): boolean {
    return this.coverage != null && this.coverage.total === this.coverage.withText;
  }

  private updateSelection(): void {
    if (!this.connected || this.running !== null) return;
    const stats = this.coverage;
    const current = this.pages.value === 'page' && stats?.currentHasText === true;
    this.start.disabled =
      stats === undefined || this.allHaveText || current || this.models.size === 0;
    this.status.setText(this.summary(current));
  }

  private summary(current: boolean): string {
    if (current) return `Page ${this.ctx.pageIndex + 1} already has text.`;
    const stats = this.coverage;
    if (this.allHaveText && stats != null)
      return stats.total === 1
        ? 'This page already has text. No OCR needed.'
        : `All ${stats.total} pages have text. No OCR needed.`;
    if (this.models.size === 0) return 'Choose a language.';
    if (stats === undefined) return 'Checking pages for text…';
    if (stats === null) return 'Page count unavailable. Pages with text will be skipped.';
    if (stats.total === 1) return 'No text found on this page.';
    return `Text on ${stats.withText} of ${stats.total} pages`;
  }

  private settings(): void {
    const saved: unknown = this.app.loadLocalStorage(key);
    const prefs = typeof saved === 'object' && saved !== null ? saved : {};
    this.executable('path' in prefs && typeof prefs.path === 'string' ? prefs.path : '');
    this.languages = new Setting(this.controls)
      .setName('Languages')
      .controlEl.createDiv({ cls: 'abyss-ocr-languages' });
    this.pages = dropdown(this.controls, 'Pages', {
      all: 'Pages without text',
      page: `Current page (${this.ctx.pageIndex + 1})`,
    });
    this.bindings.registerDomEvent(this.pages, 'change', () => {
      this.updateSelection();
    });
    this.target = dropdown(this.controls, 'Save to', {
      original: 'Original PDF',
      copy: 'New PDF in the same folder',
    });
    if ('copy' in prefs && prefs.copy === true) this.target.value = 'copy';
  }

  private executable(path: string): void {
    this.engine = this.controls.createDiv({ cls: 'abyss-ocr-engine' });
    const name = this.engine.createDiv({ cls: 'abyss-ocr-name' });
    const check = name.createSpan({
      cls: 'abyss-ocr-check',
      attr: { role: 'img', 'aria-label': 'Local installation verified' },
    });
    setIcon(check, 'circle-check');
    this.version = name.createSpan({ text: 'OCRmyPDF' });
    this.path = this.engine.createEl('input', {
      type: 'text',
      placeholder: examplePath(),
      attr: { 'aria-label': 'OCRmyPDF path', spellcheck: 'false' },
    });
    this.path.value = path;
    this.test = this.button(this.engine, 'test', 'Test connection', () => {
      this.probe();
    });
    this.change = this.button(this.engine, 'change', 'Change', () => {
      this.editPath();
      this.path.focus();
      this.path.select();
    });
    this.change.setAttribute('aria-label', 'Change OCRmyPDF path');
    this.bindings.registerDomEvent(this.path, 'input', () => {
      this.testing?.abort();
      this.languages.empty();
      this.start.disabled = true;
      this.status.setText('Leave the path empty to find OCRmyPDF automatically.');
    });
    this.bindings.registerDomEvent(this.path, 'keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.probe();
      }
    });
    this.change.hidden = this.path.hidden = this.test.hidden = true;
  }

  private editPath(): void {
    this.testing?.abort();
    this.connected = false;
    this.engine.removeClass('is-connected');
    this.version.setText('OCRmyPDF');
    this.version.removeAttribute('title');
    this.change.hidden = true;
    this.path.hidden = this.test.hidden = false;
    this.start.disabled = true;
    this.status.setText('Leave the path empty to find OCRmyPDF automatically.');
  }

  private showInstallation(version: string, executable: string): void {
    const active = this.contentEl.doc.activeElement;
    this.engine.addClass('is-connected');
    this.version.setText(`OCRmyPDF ${version}`);
    this.version.title = executable;
    this.path.placeholder = executable;
    this.path.hidden = this.test.hidden = true;
    this.change.hidden = false;
    if (active === this.path || active === this.test) this.change.focus();
  }

  private button(
    row: HTMLElement,
    id: string,
    text: string,
    action: () => void,
  ): HTMLButtonElement {
    const button = createTextButton(row, id, text);
    this.bindings.registerDomEvent(button, 'click', action);
    row.append(button);
    return button;
  }

  private probe(): void {
    this.testing?.abort();
    const { signal } = (this.testing = new AbortController());
    this.status.setText('Checking OCRmyPDF…');
    this.connected = false;
    this.start.disabled = true;
    this.languages.empty();
    this.check(this.path.value.trim(), signal).catch((cause: unknown) => {
      if (!signal.aborted) {
        this.editPath();
        this.failure(cause);
      } else if (cause !== signal.reason)
        console.warn('[abyss-documents] Cancelled OCR check failed', { cause });
    });
  }

  private async check(path: string, signal: AbortSignal): Promise<void> {
    const { languages, version, executable } = await this.tools.probeOcr(path, signal);
    signal.throwIfAborted();
    this.showInstallation(version, executable);
    if (!this.manual) {
      let script = null;
      if (!this.allHaveText) {
        this.status.setText('Checking the writing system on this page…');
        script = await this.script(path, signal);
      }
      signal.throwIfAborted();
      const choice = suggestLanguage(languages, script, getLanguage());
      this.models.clear();
      if (choice !== undefined) this.models.add(choice);
    }
    for (const id of this.models) if (!languages.includes(id)) this.models.delete(id);
    for (const id of languages) this.language(id);
    this.connected = true;
    this.updateSelection();
  }

  private async script(path: string, signal: AbortSignal): Promise<string | null> {
    const canvas = this.contentEl.doc.createElement('canvas');
    try {
      const sample = await this.ctx.engine.sample(this.ctx.pageIndex, canvas, signal);
      signal.throwIfAborted();
      return await this.tools.detectScript(path, sample, signal);
    } catch (cause) {
      signal.throwIfAborted();
      console.warn('[abyss-documents] Cannot suggest a writing system', { cause });
      return null;
    } finally {
      canvas.width = 0;
    }
  }

  private language(id: string): void {
    const label = this.languages.createEl('label', { cls: 'abyss-ocr-language' });
    const input = label.createEl('input', { type: 'checkbox', attr: { 'aria-label': id } });
    input.checked = this.models.has(id);
    label.createSpan({ text: languageName(id) });
    input.onchange = () => {
      this.manual = true;
      if (input.checked) this.models.add(id);
      else this.models.delete(id);
      this.updateSelection();
    };
  }

  private begin(): void {
    const path = this.path.value.trim();
    const copy = this.target.value === 'copy';
    const pageOnly = this.pages.value === 'page';
    const { signal } = (this.running = new AbortController());
    this.controls.disabled = true;
    this.start.disabled = true;
    const progress = (event: OcrProgress): void => {
      this.progress(event);
    };
    progress({ phase: 'loading', completed: 0, total: 0 });
    this.execute(
      {
        copy,
        pageOnly,
        signal,
        progress,
        recognize: (bytes) =>
          this.tools.recognizePdf({
            path,
            pdf: bytes,
            languages: [...this.models],
            pageIndex: pageOnly ? this.ctx.pageIndex : undefined,
            signal,
            onProgress: progress,
          }),
      },
      path,
    )
      .catch((cause: unknown) => {
        if (!signal.aborted || cause !== signal.reason) this.failure(cause);
      })
      .finally(() => {
        this.running = null;
        this.writing = false;
        this.start.disabled = false;
        this.cancel.disabled = false;
        this.controls.disabled = false;
        this.bar.hidden = true;
      });
  }

  private async execute(job: OcrJob, path: string): Promise<void> {
    this.app.saveLocalStorage(key, { path, copy: job.copy });
    const saved = await this.run(job);
    if (saved) this.close();
    else this.status.setText('No new text was found. The PDF is unchanged.');
  }

  private progress(event: OcrProgress): void {
    const { phase, completed, total } = event;
    if (phase === 'writing') {
      this.writing = true;
      this.cancel.disabled = true;
    }
    this.bar.hidden = false;
    const pages = phase === 'recognizing' && total > 0;
    this.status.setText(phases[phase] + (pages ? ` · ${Math.floor(completed)} / ${total}` : '…'));
    if (pages) {
      this.bar.max = total;
      this.bar.value = completed;
    } else this.bar.removeAttribute('value');
  }

  private failure(cause: unknown): void {
    console.error('[abyss-documents] OCR failed', { cause });
    const message =
      cause instanceof Error
        ? cause.message
        : 'Could not recognize this PDF. Check the local OCR installation.';
    if (this.closed) new Notice(message);
    else this.status.setText(message);
  }

  override onClose(): void {
    this.closed = true;
    this.inspection.abort();
    this.testing?.abort();
    if (!this.writing) this.running?.abort();
    this.bindings.unload();
    this.contentEl.empty();
  }
}
