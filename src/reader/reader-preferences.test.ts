import { Menu } from 'obsidian';
import { App, Notice } from 'obsidian-test-mocks/obsidian';
import { describe, expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import { DEFAULT_PALETTE } from '../settings.js';
import { ReaderPreferencesModal } from './reader-preferences.js';

function setup(section: 'palette' | 'custom' = 'palette') {
  const save = vi.fn(async (_change: unknown) => {});
  const modal = new ReaderPreferencesModal(
    App.createConfigured__().asOriginalType__(),
    section,
    { custom: { background: '#cccccc', foreground: '#222222' }, palette: DEFAULT_PALETTE },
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
    modal.contentEl.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.click();
  return { modal, save, click, field };
}
describe('reader preferences', () => {
  it('adds, reorders and removes colors without losing unsaved input or focus', async () => {
    const items = captureMenuItems();
    const hide = vi.spyOn(Menu.prototype, 'onHide');
    const { modal, save, click, field } = setup();
    function choose(row: number, label: string): void {
      items.length = 0;
      const button = field(`Options for color ${row}`);
      button.click();
      const entry = items.find((item) => item.title === label);
      expect(entry?.disabled).toBe(false);
      entry?.click();
      hide.mock.lastCall?.[0]();
    }
    click('add-color');
    expect(field('Color 9').value).toMatch(/^#[a-f0-9]{6}$/u);
    field('Color 9').value = '#123456';
    field('Name 9').value = 'Ocean';
    field('Meaning 9').value = 'Reference';
    choose(9, 'Move up');
    expect(field('Name 8').value).toBe('Ocean');
    expect(document.activeElement).toBe(field('Options for color 8'));
    choose(1, 'Move down');
    expect(field('Name 2').value).toBe('Yellow');
    choose(2, 'Remove color');
    choose(8, 'Remove color');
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
    const items = captureMenuItems();
    const { modal, field, click, save } = setup();
    for (let i = 0; i < DEFAULT_PALETTE.length; i++) {
      items.length = 0;
      field('Options for color 1').click();
      expect(items[0]?.disabled).toBe(true);
      items.find((item) => item.title === 'Remove color')?.click();
    }
    expect(items[1]?.disabled).toBe(true);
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
  it('edits both the swatch and its meaning without mutating defaults', async () => {
    const { modal, save, click, field } = setup();
    field('Color 1').value = '#ffee00';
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
