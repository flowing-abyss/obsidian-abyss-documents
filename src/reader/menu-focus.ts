import { Menu } from 'obsidian';
import { ownerWindow } from './owner-dom.js';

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
  private readerRowCount = 0;

  override addItem(configure: Parameters<Menu['addItem']>[0]): this {
    this.readerRowCount += 1;
    return super.addItem(configure);
  }

  fitsBelow(trigger: HTMLElement, bounds: DOMRect): boolean {
    // One control height per native row, plus space for padding and dividers.
    return trigger.win.innerHeight - bounds.bottom >= (this.readerRowCount + 1) * bounds.height;
  }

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
  const owner = ownerWindow(host);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    // The menu scope can consume Enter before the button receives it, or miss
    // Escape when focus returns to the trigger. Only close its own open menu.
    if (event.target !== activeTrigger()) return;
    event.preventDefault();
    close();
  };
  const onPointerDown = (event: PointerEvent): void => {
    const trigger = activeTrigger();
    if (trigger === null) return;
    const path = event.composedPath();
    if (
      path.includes(trigger) ||
      path.some((node) => node instanceof owner.Element && node.matches('.menu'))
    )
      return;
    close();
    if (event.button !== 0 || !(event.target instanceof owner.Element)) return;
    const viewport = event.target.closest<HTMLElement>('[data-document-viewport]');
    if (
      viewport === null ||
      event.target.closest('a,button,input,textarea,select,[contenteditable=true]') !== null
    )
      return;
    // The press that dismisses a menu must not also draw a dot or place a sticky note.
    event.stopPropagation();
    event.preventDefault();
    viewport.focus({ preventScroll: true });
  };
  const onTouchEnd = (event: TouchEvent): void => {
    // A touch pointerup or long press may already have opened the menu.
    // Cancel the synthetic click that would now land on Obsidian's backdrop.
    const trigger = activeTrigger();
    if (trigger !== null && event.composedPath().includes(trigger)) event.preventDefault();
  };
  host.addEventListener('touchend', onTouchEnd, { passive: false });
  owner.addEventListener('keydown', onKeyDown, true);
  // Drawing tools cancel pointerdown, suppressing the mousedown Obsidian uses to dismiss menus.
  owner.addEventListener('pointerdown', onPointerDown, true);
  return () => {
    host.removeEventListener('touchend', onTouchEnd);
    owner.removeEventListener('keydown', onKeyDown, true);
    owner.removeEventListener('pointerdown', onPointerDown, true);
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
