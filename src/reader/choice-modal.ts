import { Modal, type App } from 'obsidian';
import { createTextButton } from '../ui/text-button.js';
import { ownerWindow } from './owner-dom.js';

interface WarningChoice<T> {
  label: string;
  action: string;
  value: T;
}

/** One decision per native modal. Escape, Back and closing the window all cancel. */
export abstract class ChoiceModal<T> extends Modal {
  private settle!: (value: T) => void;
  private readonly result = new Promise<T>((resolve) => {
    this.settle = resolve;
  });

  constructor(
    app: App,
    private readonly cancellation: T,
  ) {
    super(app);
    this.modalEl.addClass('abyss-documents', 'abyss-reader-modal');
    this.contentEl.classList.add('abyss-documents', 'abyss-reader-dialog');
  }

  waitForChoice(): Promise<T> {
    return this.result;
  }

  override onClose(): void {
    this.settle(this.cancellation);
    this.contentEl.empty();
  }

  protected complete(value: T): void {
    this.settle(value);
    this.close();
  }

  protected warning(message: string, choices: ReadonlyArray<WarningChoice<T>>): void {
    this.contentEl.empty();
    const paragraph = ownerWindow(this.contentEl).createEl('p');
    paragraph.textContent = message;
    const actions = this.actions(
      ...choices.map(({ label, action, value }) =>
        this.button(
          label,
          action,
          () => {
            this.complete(value);
          },
          true,
        ),
      ),
    );
    this.contentEl.append(paragraph, actions);
    actions.querySelector<HTMLButtonElement>('[data-action="cancel"]')?.focus();
  }

  protected actions(...buttons: HTMLButtonElement[]): HTMLElement {
    const row = ownerWindow(this.contentEl).createDiv();
    row.className = 'modal-button-container';
    const cancel = this.button('Cancel', 'cancel', () => {
      this.complete(this.cancellation);
    });
    cancel.autofocus = true;
    row.append(...buttons, cancel);
    return row;
  }

  protected button(
    label: string,
    action: string,
    callback: () => void,
    warning = false,
  ): HTMLButtonElement {
    const button = createTextButton(this.contentEl, action, label);
    if (warning) {
      button.classList.add('mod-warning');
      button.dataset['agentConfirm'] = label;
    }
    button.onclick = callback;
    return button;
  }
}
