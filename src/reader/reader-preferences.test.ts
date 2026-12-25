import { App, Notice } from 'obsidian-test-mocks/obsidian';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PALETTE, type WritableAnnotationTool } from '../settings.js';
import { ReaderPreferencesModal } from './reader-preferences.js';

function setup(
  section: 'palette' | 'custom' | 'tools' | 'annotationFormat' = 'palette',
  tools: readonly WritableAnnotationTool[] = ['arrow', 'ink'],
  available?: readonly WritableAnnotationTool[],
  toolOrder?: readonly WritableAnnotationTool[],
) {
  const save = vi.fn<ConstructorParameters<typeof ReaderPreferencesModal>[3]>(async () => {});
  const modal = new ReaderPreferencesModal(
    App.createConfigured__().asOriginalType__(),
    section,
    {
      tools,
      toolOrder,
      available,
      custom: { background: '#cccccc', foreground: '#222222' },
      palette: DEFAULT_PALETTE,
    },
    save,
  );
  document.body.append(modal.containerEl);
  modal.onOpen();
  const field = (label: string) => {
    const el = modal.contentEl.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
    if (el === null) throw new Error(label);
    return el;
  };
  const click = (action: string) =>
    modal.modalEl.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.click();
  return { modal, save, click, field };
}
describe('reader preferences', () => {
  it('shows the default template and keys, rejects invalid edits and resets the draft', async () => {
    const { modal, field, click, save } = setup('annotationFormat');
    const template = field('Markdown template');
    expect(template.value).toContain('> > {{quote|unwrap}}');
    const details = modal.contentEl.querySelector('details');
    expect(details?.open).toBe(false);
    details?.querySelector('summary')?.click();
    expect(details?.open).toBe(true);
    expect(details?.textContent).toContain('{{image}}');
    expect(details?.textContent).toContain('{{comment|unwrap}}');
    expect(details?.textContent).toContain('{{updated}}');
    template.value = '';
    modal.contentEl.querySelector<HTMLButtonElement>('[aria-label="Insert {{updated}}"]')?.click();
    expect(template.value).toBe('{{updated}}');
    template.value = '{% if comment %}';
    click('save');
    expect(modal.contentEl.querySelector('[role=alert]')?.textContent).toContain('endif');
    expect(save).not.toHaveBeenCalled();
    click('reset');
    expect(field('Markdown template').value).toContain('{{title}}');
    field('Markdown template').value = '{{page}} {{link}}';
    click('save');
    await expect(modal.waitForChoice()).resolves.toBe(true);
    expect(save).toHaveBeenCalledWith({ annotationFormat: '{{page}} {{link}}' });
  });

  it('saves tool toggles immediately without closing and permits an empty toolbar', () => {
    const { modal, save, field } = setup('tools');
    expect(modal.contentEl.querySelector('[data-action="cancel"],[data-action="save"]')).toBeNull();
    expect(modal.contentEl.querySelectorAll('input[type="checkbox"]')).toHaveLength(8);
    expect(field('Shapes').checked).toBe(true);
    field('Shapes').click();
    field('Ink').click();
    expect(save.mock.calls).toMatchObject([[{ tools: ['ink'] }], [{ tools: [] }]]);
    field('Shapes').click();
    expect(save.mock.calls[2]?.[0]).toMatchObject({ tools: ['rectangle', 'ellipse', 'arrow'] });
    modal.onClose();
  });

  it('saves only dropped tool orders, retains grip focus and respects Escape', () => {
    const { save, field, modal } = setup('tools', ['highlight', 'ink', 'freetext']);
    const handle = field('Reorder Ink');
    handle.focus();
    for (const key of [' ', 'ArrowUp', 'Escape', ' ', 'ArrowUp', ' '])
      handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(handle);
    expect(save.mock.calls).toMatchObject([[{ tools: ['ink', 'highlight', 'freetext'] }]]);
    field('Sticky Highlight').click();
    expect(save.mock.calls[1]?.[0]).toMatchObject({ tools: ['ink', 'freetext'] });
    modal.onClose();
  });

  it('remembers where an unchecked tool was dropped after reopening', () => {
    const tools = ['ink', 'highlight'] as const;
    const first = setup('tools', tools);
    const handle = first.field('Reorder Text');
    handle.focus();
    for (const key of [' ', 'ArrowUp', ' '])
      handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const change = first.save.mock.calls[0]?.[0];
    if (change === undefined || !('tools' in change)) throw new Error('Missing tool preferences');
    first.modal.onClose();
    const second = setup('tools', change.tools, undefined, change.toolOrder);
    second.field('Text').click();
    expect(second.save.mock.calls[0]?.[0]).toMatchObject({
      tools: ['ink', 'freetext', 'highlight'],
    });
    second.modal.onClose();
  });

  it('keeps unsupported pins in place when editing only supported rows', () => {
    const { modal, save, field } = setup('tools', ['text-note', 'ink', 'area'], ['ink', 'area']);
    field('Area').click();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ tools: ['text-note', 'ink'] });
    modal.onClose();
  });

  it('resets from the header and keeps unsupported pins', () => {
    const { modal, save, click, field } = setup(
      'tools',
      ['text-note', 'arrow'],
      ['ink', 'ellipse'],
    );
    expect(modal.contentEl.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(modal.titleEl.querySelector('[data-action="reset"]')).not.toBeNull();
    click('reset');
    expect(field('Ink').checked).toBe(true);
    expect(save.mock.calls[0]?.[0]).toMatchObject({ tools: ['text-note', 'arrow', 'ink'] });
    field('Shapes').click();
    expect(save.mock.calls[1]?.[0]).toMatchObject({
      tools: ['text-note', 'arrow', 'ink', 'ellipse'],
    });
    modal.onClose();
  });

  it('restores saved checkboxes on the latest failed write and allows retry', async () => {
    const { modal, save, field } = setup('tools', ['ink']);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      save.mockRejectedValueOnce(new Error('offline'));
      field('Ink').click();
      await vi.waitFor(() => {
        expect(field('Ink').checked).toBe(true);
      });
      expect(error).toHaveBeenCalled();
      field('Ink').click();
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
      modal.onClose();
    }
  });

  it('adds, reorders and removes colors without losing unsaved input or focus', async () => {
    const { modal, save, click, field } = setup();
    function move(row: number, direction: string): void {
      const handle = field(`Reorder color ${row}`);
      handle.focus();
      for (const key of [' ', direction, ' '])
        handle.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
    }
    click('add-color');
    expect(field('Color 9').value).toMatch(/^#[a-f0-9]{6}$/u);
    field('Color 9').value = '#123456';
    field('Name 9').value = 'Ocean';
    field('Meaning 9').value = 'Reference';
    move(9, 'ArrowUp');
    expect(field('Name 8').value).toBe('Ocean');
    expect(document.activeElement).toBe(field('Reorder color 8'));
    move(1, 'ArrowDown');
    expect(field('Name 2').value).toBe('Yellow');
    field('Remove color 2').click();
    field('Remove color 8').click();
    expect(save).not.toHaveBeenCalled();
    click('save');
    await expect(modal.waitForChoice()).resolves.toBe(true);
    expect(save).toHaveBeenCalledWith({
      palette: [
        ...DEFAULT_PALETTE.slice(1, 7),
        { color: '#123456', name: 'Ocean', meaning: 'Reference' },
      ],
    });
  });
  it('permits replacing the entire palette and resets its contents and order', async () => {
    const { modal, field, click, save } = setup();
    for (let i = 0; i < DEFAULT_PALETTE.length; i++) field('Remove color 1').click();
    expect(document.activeElement?.getAttribute('data-action')).toBe('add-color');
    click('save');
    expect(save).not.toHaveBeenCalled();
    expect(modal.contentEl.querySelector('[role=alert]')?.textContent).toContain('at least one');
    click('add-color');
    click('add-color');
    expect(field('Color 1').value).not.toBe(field('Color 2').value);
    click('reset');
    click('save');
    await expect(modal.waitForChoice()).resolves.toBe(true);
    expect(save).toHaveBeenCalledWith({ palette: DEFAULT_PALETTE });
  });
  it.each(['mouse', 'touch'])('moves a row by its grip using %s', async (pointerType) => {
    const { modal, field, click, save } = setup();
    const rows = modal.contentEl.querySelectorAll<HTMLElement>('.abyss-color-entry');
    for (const row of rows) {
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(
        () =>
          new DOMRect(
            0,
            Array.from(modal.contentEl.querySelectorAll('.abyss-color-entry')).indexOf(row) * 40,
            320,
            36,
          ),
      );
    }
    const grip = field('Reorder color 1');
    const send = (type: string, clientY: number) =>
      grip.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerType,
          pointerId: 4,
          clientX: 12,
          clientY,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
        }),
      );
    send('pointerdown', 16);
    send('pointermove', 29);
    send('pointermove', 99);
    send('pointerup', 99);
    expect(field('Name 3').value).toBe('Yellow');
    // A drag is followed by a synthesized click, which the SDK consumes.
    grip.click();
    click('save');
    expect(save).toHaveBeenCalledOnce();
    await modal.waitForChoice();
    expect(save).toHaveBeenCalledWith({
      palette: [
        DEFAULT_PALETTE[1],
        DEFAULT_PALETTE[2],
        DEFAULT_PALETTE[0],
        ...DEFAULT_PALETTE.slice(3),
      ],
    });
  });
  it('lets Tab leave an idle grip and restores the draft when focus leaves during a move', () => {
    const { modal, field, click } = setup();
    const grip = field('Reorder color 1');
    const key = (value: string) =>
      grip.dispatchEvent(
        new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }),
      );
    grip.focus();
    expect(key('Tab')).toBe(true);
    key(' ');
    key('ArrowDown');
    const cancel = modal.contentEl.querySelector<HTMLButtonElement>('[data-action=cancel]');
    cancel?.focus();
    expect(modal.contentEl.querySelector('[data-moving]')).toBeNull();
    expect(field('Name 1').value).toBe('Yellow');
    expect(document.activeElement).toBe(cancel);
    click('cancel');
  });
  it('cancels a keyboard pickup and ignores gestures on text fields', () => {
    const { field, click, modal } = setup();
    const button = field('Reorder color 1');
    button.focus();
    for (const key of ['Enter', 'End', 'Escape'])
      button.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(field('Color 1').value).toBe('#ffd400');
    expect(modal.contentEl.querySelector('[data-moving]')).toBeNull();
    field('Name 1').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(modal.contentEl.querySelector('[data-dragging]')).toBeNull();
    click('cancel');
  });
  it('edits both the swatch and its meaning without mutating defaults', async () => {
    const { modal, save, click, field } = setup();
    field('Color 1').value = '#ffee00';
    field('Color 1').dispatchEvent(new Event('input', { bubbles: true }));
    expect(field('Color 1').parentElement?.style.getPropertyValue('--abyss-swatch')).toBe(
      '#ffee00',
    );
    field('Name 1').value = '  Gold ';
    field('Meaning 1').value = ' Revisit ';
    expect(save).not.toHaveBeenCalled();
    click('save');
    click('save');
    await expect(modal.waitForChoice()).resolves.toBe(true);
    expect(save).toHaveBeenCalledExactlyOnceWith({
      palette: [
        { color: '#ffee00', name: 'Gold', meaning: 'Revisit' },
        ...DEFAULT_PALETTE.slice(1),
      ],
    });
    expect(DEFAULT_PALETTE[0]?.name).toBe('Yellow');
  });
  it('rejects duplicate colors or blank names and resets only a draft', async () => {
    const { modal, save, click, field } = setup();
    field('Color 1').value = field('Color 2').value;
    click('save');
    expect(modal.contentEl.querySelector('[role="alert"]')?.textContent).toContain('different');
    click('reset');
    expect(field('Color 1').value).toBe('#ffd400');
    field('Name 1').value = '  ';
    click('save');
    expect(modal.contentEl.querySelector('[role="alert"]')?.textContent).toContain('name');
    click('cancel');
    await expect(modal.waitForChoice()).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();
  });
  it('previews custom colors, prevents identical colors and restores defaults', async () => {
    const { click, modal, field, save } = setup('custom');
    field('Text').value = '#cccccc';
    field('Text').dispatchEvent(new Event('input', { bubbles: true }));
    expect(modal.contentEl.querySelector('.abyss-paper-sample')?.getAttribute('style')).toContain(
      '#cccccc',
    );
    click('save');
    expect(save).not.toHaveBeenCalled();
    click('reset');
    click('save');
    await expect(modal.waitForChoice()).resolves.toBe(true);
    expect(save).toHaveBeenCalledWith({ custom: { background: '#202020', foreground: '#dddddd' } });
  });
  it.each([true, false])(
    'keeps the actual save outcome when the dialog closes during a write (%s)',
    async (success) => {
      const { modal, save, click, field } = setup('custom');
      let finish = (): void => {};
      const pending = new Promise<void>((resolve, reject) => {
        finish = () => {
          if (success) resolve();
          else reject(new Error('disk'));
        };
      });
      save.mockReturnValueOnce(pending);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      click('save');
      expect(field('Paper').disabled).toBe(true);
      click('cancel');
      modal.close();
      finish();
      await expect(modal.waitForChoice()).resolves.toBe(success);
    },
  );

  it('retains a failed draft and lets the user retry', async () => {
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { click, modal, field, save } = setup();
    save.mockRejectedValueOnce(new Error('disk'));
    field('Meaning 3').value = 'Unclear';
    click('save');
    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledOnce();
    });
    expect(log).toHaveBeenCalledOnce();
    expect(field('Meaning 3').value).toBe('Unclear');
    click('save');
    await expect(modal.waitForChoice()).resolves.toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });
});
