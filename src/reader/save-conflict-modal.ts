import type { App } from 'obsidian';
import { ChoiceModal } from './choice-modal.js';

export type SaveConflictAction = 'reload-discard' | 'overwrite' | 'cancel';

export class SaveConflictModal extends ChoiceModal<SaveConflictAction> {
  constructor(
    app: App,
    private readonly documentName: string,
  ) {
    super(app, 'cancel');
  }

  override onOpen(): void {
    this.setTitle('PDF changed outside Obsidian');
    this.warning(`${this.documentName} changed after it was opened. Choose how to continue.`, [
      { label: 'Reload and discard changes', action: 'reload-discard', value: 'reload-discard' },
      { label: 'Overwrite anyway', action: 'overwrite', value: 'overwrite' },
    ]);
  }
}
