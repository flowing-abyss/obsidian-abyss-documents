import type { App } from 'obsidian';
import { ChoiceModal } from './choice-modal.js';

export class SaveRecoveryModal extends ChoiceModal<boolean> {
  constructor(
    app: App,
    private readonly documentName: string,
  ) {
    super(app, false);
  }

  override onOpen(): void {
    this.setTitle('PDF save could not be verified');
    this.warning(
      `Obsidian could not determine which bytes are currently stored for ${this.documentName}. ` +
        'Restoring the last verified copy will overwrite the current PDF and may discard external changes.',
      [{ label: 'Restore last verified copy', action: 'restore', value: true }],
    );
  }
}
