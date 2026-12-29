import type { App } from 'obsidian';
import { ChoiceModal } from './choice-modal.js';

export type MergeAvailability = 'compatible' | 'incompatible' | 'text';
export type SaveConflictAction = 'reload-discard' | 'rebase' | 'overwrite' | 'cancel' | 'save-copy';

export class SaveConflictModal extends ChoiceModal<SaveConflictAction> {
  constructor(
    app: App,
    private readonly documentName: string,
    private readonly rebase?: MergeAvailability,
  ) {
    super(app, 'cancel');
  }

  override onOpen(): void {
    if (this.rebase === 'text') {
      this.setTitle('Text changed in another editor');
      this.warning(
        `${this.documentName} has changed. Save your edits as a separate file or cancel to keep editing.`,
        [
          { label: 'Save a copy and reload', action: 'save-copy', value: 'save-copy' },
          {
            label: 'Reload and discard changes',
            action: 'reload-discard',
            value: 'reload-discard',
          },
        ],
      );
      return;
    }
    this.setTitle(
      this.rebase !== undefined ? 'Book changed outside Obsidian' : 'PDF changed outside Obsidian',
    );
    const reload = {
      label: 'Reload and discard changes',
      action: 'reload-discard',
      value: 'reload-discard',
    } as const;
    if (this.rebase === 'incompatible') {
      this.warning(
        `${
          this.documentName
        } has changes that cannot be merged safely. Cancel to keep your edits open.`,
        [reload],
      );
      return;
    }
    this.warning(`${this.documentName} changed after it was opened. Choose how to continue.`, [
      reload,
      this.rebase === 'compatible'
        ? { label: 'Merge compatible changes', action: 'rebase', value: 'rebase' }
        : { label: 'Overwrite anyway', action: 'overwrite', value: 'overwrite' },
    ]);
  }
}
