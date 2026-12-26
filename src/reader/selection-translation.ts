import type { TextSelection } from '../document-core/annotation-interaction.js';
import { unwrapLines } from './annotation-template.js';
import { translationTarget, type TranslationSettings } from './translation-languages.js';
import { MAX_TRANSLATION_LENGTH, type Translate } from './translation.js';

export interface TranslationService {
  readonly translate: Translate;
  readonly settings: () => TranslationSettings;
}

export class SelectionTranslation {
  readonly element: HTMLElement;
  service?: TranslationService;
  #timer: number | undefined;
  #request: AbortController | undefined;
  #selection: TextSelection | undefined;
  #target: string | undefined;
  #active = true;

  constructor(
    host: HTMLElement,
    private readonly place: (skipped?: boolean) => void,
  ) {
    this.element = host.createDiv({
      cls: 'abyss-translation',
      attr: { 'aria-live': 'polite', dir: 'auto' },
    });
  }

  get pending(): boolean {
    return this.#selection !== undefined;
  }

  get enabled(): boolean {
    return this.#active && this.service?.settings().enabled === true && !this.element.doc.hidden;
  }

  setActive(active: boolean): void {
    this.#active = active;
    if (!active && this.pending) {
      this.clear();
      this.place();
    }
  }

  clear(): void {
    this.element.win.clearTimeout(this.#timer);
    this.#request?.abort();
    this.#selection = undefined;
    this.#target = undefined;
    this.element.empty();
  }

  refresh(): void {
    if (this.#selection === undefined) return;
    this.select(this.#selection);
    this.place();
  }

  select(selection?: TextSelection): void {
    const service = this.service;
    const target =
      service !== undefined && this.enabled
        ? translationTarget(service.settings().targetLanguage)
        : undefined;
    if (selection === this.#selection && target === this.#target) return;
    this.clear();
    if (service === undefined || selection === undefined || target === undefined) return;
    this.#selection = selection;
    this.#target = target;
    const request = new AbortController();
    this.#request = request;
    this.#timer = this.element.win.setTimeout(
      () => {
        if (!this.enabled || request.signal.aborted) return;
        this.#show(service, unwrapLines(selection.text), target, request.signal).catch(() => {
          console.warn('[abyss-documents] Cannot display translation');
        });
      },
      selection.adjustable === true || selection.input === 'keyboard' ? 230 : 70,
    );
  }

  async #show(
    service: TranslationService,
    text: string,
    target: string,
    signal: AbortSignal,
  ): Promise<void> {
    const element = this.element;
    try {
      const result = await service.translate(text, target, signal);
      if (signal.aborted || !this.enabled) return;
      if (result === null) {
        this.place(true);
        return;
      }
      element.lang = target;
      element.createDiv({ text: result.text });
      if (result.alternatives.length > 0)
        element.createDiv({
          cls: 'abyss-translation-terms',
          text: result.alternatives.join(' · '),
        });
    } catch {
      if (signal.aborted || !this.enabled) return;
      console.warn('[abyss-documents] Google translation failed', { target, length: text.length });
      element.removeAttribute('lang');
      element.createDiv({
        cls: 'abyss-translation-terms',
        text:
          text.trim().length > MAX_TRANSLATION_LENGTH
            ? 'Select up to 5,000 characters.'
            : 'Translation unavailable.',
      });
    }
    element.scrollTop = 0;
    this.place();
  }
}
