import type { App } from 'obsidian';
import { ChoiceModal } from './choice-modal.js';

export type SaveConflictAction = 'reload-discard' | 'rebase' | 'overwrite' | 'cancel';

export class SaveConflictModal extends ChoiceModal<SaveConflictAction> {
  constructor(
    app: App,
    private readonly documentName: string,
    private readonly rebase = false,
  ) {
    super(app, 'cancel');
  }

  override onOpen(): void {
    this.setTitle(this.rebase ? 'Book changed outside Obsidian' : 'PDF changed outside Obsidian');
    this.warning(`${this.documentName} changed after it was opened. Choose how to continue.`, [
      { label: 'Reload and discard changes', action: 'reload-discard', value: 'reload-discard' },
      this.rebase
        ? { label: 'Merge compatible changes', action: 'rebase', value: 'rebase' }
        : { label: 'Overwrite anyway', action: 'overwrite', value: 'overwrite' },
    ]);
  }
}
