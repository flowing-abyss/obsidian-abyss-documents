import { describe, expect, it, vi } from 'vitest';
import { bindMenuTriggerEvents, ReaderMenu } from './menu-focus.js';

describe('ReaderMenu', () => {
  it('suppresses a synthetic tap only on the active trigger until cleanup', () => {
    const host = document.createElement('div');
    const trigger = host.createEl('button');
    const icon = trigger.createSpan();
    const sibling = host.createEl('button');
    let active: HTMLButtonElement | null = null;
    const unbind = bindMenuTriggerEvents(host, () => active, vi.fn());
    const touch = (element: HTMLElement): boolean =>
      element.dispatchEvent(new Event('touchend', { bubbles: true, cancelable: true }));
    try {
      expect(touch(icon)).toBe(true);
      active = trigger;
      expect(touch(icon)).toBe(false);
      expect(touch(sibling)).toBe(true);
    } finally {
      unbind();
    }
    expect(touch(icon)).toBe(true);
  });

  it.each(['keydown', 'click', undefined])(
    'consumes only a keyboard close before notifying listeners (%s)',
    (type) => {
      const menu = new ReaderMenu();
      const event = type === undefined ? undefined : new Event(type, { cancelable: true });
      const closed = vi.fn(() => event?.defaultPrevented ?? false);
      menu.onHide(closed);

      expect(menu.hide(event)).toBe(menu);

      expect(closed).toHaveReturnedWith(type === 'keydown');
    },
  );

  it('leaves Escape available when a late native scope closes an already dismissed menu', () => {
    const menu = new ReaderMenu();
    menu.hide();
    const nextEscape = new KeyboardEvent('keydown', { cancelable: true, key: 'Escape' });

    menu.hide(nextEscape);

    expect(nextEscape.defaultPrevented).toBe(false);
  });

  it('consumes a keyboard close from the menu owner window', () => {
    const frame = document.body.createEl('iframe');
    const owner = frame.contentWindow as Window & { KeyboardEvent: typeof KeyboardEvent };
    try {
      const menu = new ReaderMenu();
      const event = new owner.KeyboardEvent('keydown', { cancelable: true, key: 'Escape' });

      menu.hide(event);

      expect(event.defaultPrevented).toBe(true);
    } finally {
      frame.remove();
    }
  });
});
