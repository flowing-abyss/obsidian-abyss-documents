import { Menu } from 'obsidian';

const INTERACTIVE_FOCUS_TARGET = [
  'a[href]',
  'audio[controls]',
  'button',
  'input',
  'select',
  'summary',
  'textarea',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[tabindex]',
].join(',');

export class ReaderMenu extends Menu {
  private dismissed = false;

  override hide(event?: Event): this {
    // Each opening gets a new ReaderMenu. Older Obsidian versions can call
    // hide again on the next Escape if the trigger closed this menu first.
    if (!this.dismissed && event?.type === 'keydown') event.preventDefault();
    this.dismissed = true;
    return super.hide();
  }
}

export function bindMenuTriggerEvents(
  host: HTMLElement,
  activeTrigger: () => HTMLButtonElement | null,
  close: () => void,
): () => void {
  const owner = host.win;
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    // The menu scope can consume Enter before the button receives it, or miss
    // Escape when focus returns to the trigger. Only close its own open menu.
    if (event.target !== activeTrigger()) return;
    event.preventDefault();
    close();
  };
  const onTouchEnd = (event: TouchEvent): void => {
    // A touch pointerup or long press may already have opened the menu.
    // Cancel the synthetic click that would now land on Obsidian's backdrop.
    const trigger = activeTrigger();
    if (trigger !== null && event.composedPath().includes(trigger)) event.preventDefault();
  };
  host.addEventListener('touchend', onTouchEnd, { passive: false });
  owner.addEventListener('keydown', onKeyDown, true);
  return () => {
    host.removeEventListener('touchend', onTouchEnd);
    owner.removeEventListener('keydown', onKeyDown, true);
  };
}

export function shouldRestoreMenuTriggerFocus(trigger: HTMLButtonElement): boolean {
  const active = trigger.doc.activeElement;
  if (
    active === null ||
    active === trigger.doc.body ||
    active === trigger.doc.documentElement ||
    !active.isConnected
  ) {
    return true;
  }
  return !active.matches(INTERACTIVE_FOCUS_TARGET);
}
