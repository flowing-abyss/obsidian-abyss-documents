import { Component, type Menu } from 'obsidian';
import { bindMenuTriggerEvents, ReaderMenu, shouldRestoreMenuTriggerFocus } from './menu-focus.js';

type MenuContent = (menu: Menu) => void;

function prepareMenuTrigger(trigger: HTMLButtonElement): void {
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
}

export class ReaderMenus extends Component {
  private activeMenu: { menu: Menu; trigger: HTMLButtonElement } | null = null;
  private readonly focusFrames = new Set<number>();
  private destroyed = false;

  constructor(private readonly root: HTMLElement) {
    super();
    this.load();
    this.register(
      bindMenuTriggerEvents(
        root,
        () => this.activeMenu?.trigger ?? null,
        () => {
          this.activeMenu?.menu.hide();
        },
      ),
    );
  }

  override onunload(): void {
    this.destroyed = true;
    this.activeMenu?.menu.hide();
    this.activeMenu = null;
    for (const frame of this.focusFrames) this.root.win.cancelAnimationFrame(frame);
    this.focusFrames.clear();
  }

  bindPrimary(trigger: HTMLButtonElement, populate: MenuContent, activate: () => void): void {
    prepareMenuTrigger(trigger);
    trigger.setAttribute('aria-keyshortcuts', 'ArrowDown Shift+F10');
    const show = (): void => {
      this.show(trigger, populate);
    };
    const gesture = this.bindLongPressMenuTrigger(trigger, show);
    this.registerDomEvent(trigger, 'click', (event) => {
      if (event.button !== 0 || gesture.consumeClick()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      activate();
    });
    this.registerDomEvent(trigger, 'keydown', (event) => {
      if (event.key !== 'ArrowDown' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      show();
    });
    this.registerDomEvent(trigger, 'contextmenu', (event) => {
      const open = (): void => {
        this.show(trigger, populate, event);
      };
      if (gesture.handleContextMenu(event, open)) return;
      event.preventDefault();
      open();
    });
  }

  show(trigger: HTMLButtonElement, populate: MenuContent, event?: MouseEvent): void {
    if (trigger.disabled) return;
    const menu = this.createMenu(trigger);
    if (menu === null) return;
    populate(menu);
    const sheets = new Set(trigger.doc.querySelectorAll('.menu.mod-sheet'));
    if (event !== undefined) menu.showAtMouseEvent(event);
    else {
      const bounds = trigger.getBoundingClientRect();
      const overflow = trigger.dataset['control'] === 'overflow';
      // When Obsidian shifts a long menu upwards, leave the trigger clear.
      // Otherwise hover can override keyboard selection as the menu scrolls.
      menu.showAtPosition(
        {
          x: bounds.left,
          y: bounds.bottom,
          width: bounds.width,
          overlap: !overflow || menu.fitsBelow(trigger, bounds),
          left: overflow,
        },
        trigger.doc,
      );
    }
    for (const sheet of Array.from(trigger.doc.querySelectorAll('.menu.mod-sheet'))) {
      if (!sheets.has(sheet)) sheet.classList.add('abyss-documents', 'abyss-reader-menu');
    }
  }

  private createMenu(trigger: HTMLButtonElement): ReaderMenu | null {
    if (this.activeMenu?.trigger === trigger) {
      this.activeMenu.menu.hide();
      return null;
    }
    this.activeMenu?.menu.hide();
    const menu = new ReaderMenu();
    menu.setUseNativeMenu(false);
    menu.setParentElement(trigger);
    this.activeMenu = { menu, trigger };
    trigger.setAttribute('aria-expanded', 'true');
    menu.onHide(() => {
      if (this.activeMenu?.menu === menu) this.activeMenu = null;
      trigger.setAttribute('aria-expanded', 'false');
      if (!this.destroyed) this.restoreMenuTriggerFocus(trigger);
    });
    return menu;
  }

  private restoreMenuTriggerFocus(trigger: HTMLButtonElement): void {
    const frame = this.root.win.requestAnimationFrame(() => {
      this.focusFrames.delete(frame);
      if (
        !this.destroyed &&
        this.activeMenu === null &&
        trigger.isConnected &&
        shouldRestoreMenuTriggerFocus(trigger)
      ) {
        trigger.focus();
      }
    });
    this.focusFrames.add(frame);
  }

  bind(trigger: HTMLButtonElement, populate: MenuContent): void {
    prepareMenuTrigger(trigger);
    const show = (): void => {
      this.show(trigger, populate);
    };
    let lastTouchPointerUp = Number.NEGATIVE_INFINITY;
    this.registerDomEvent(trigger, 'pointerup', (event) => {
      if (trigger.disabled || event.pointerType !== 'touch') return;
      event.preventDefault();
      lastTouchPointerUp = event.timeStamp;
      show();
    });
    this.registerDomEvent(trigger, 'click', (event) => {
      const elapsed = event.timeStamp - lastTouchPointerUp;
      if (event.detail > 0 && elapsed >= 0 && elapsed < 750) return;
      show();
    });
    this.registerDomEvent(trigger, 'keydown', (event) => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      show();
    });
  }

  private bindLongPressMenuTrigger(
    trigger: HTMLButtonElement,
    show: () => void,
  ): LongPressMenuGesture {
    const gesture = new LongPressMenuGesture(trigger, this.root.win, show);
    this.registerDomEvent(trigger, 'pointerdown', gesture.onPointerDown);
    this.registerDomEvent(trigger, 'pointermove', gesture.onPointerMove);
    this.registerDomEvent(trigger, 'pointerup', gesture.onPointerUp);
    this.registerDomEvent(trigger, 'pointercancel', gesture.onPointerCancel);
    this.registerDomEvent(trigger, 'lostpointercapture', gesture.onPointerCancel);
    this.register(() => {
      gesture.destroy();
    });
    return gesture;
  }
}

const LONG_PRESS_DELAY_MS = 500;
const LONG_PRESS_MOVE_TOLERANCE = 10;

function isLongPressPointer(event: PointerEvent): boolean {
  return event.pointerType !== 'mouse' && event.isPrimary && event.button === 0;
}

/** @internal Shared gesture state for the reader toolbar's configurable controls. */
export class LongPressMenuGesture {
  private clickSuppressionTimer: number | null = null;
  private pointerId: number | null = null;
  private startX = 0;
  private startY = 0;
  private suppressClick = false;
  private timer: number | null = null;

  constructor(
    private readonly trigger: HTMLElement,
    private readonly ownerWindow: Window,
    private readonly show: () => void,
  ) {}

  readonly onPointerDown = (event: PointerEvent): void => {
    // A real mouse press starts a new gesture. A synthetic click after a
    // touch or pen hold has no mouse pointerdown of its own.
    if (this.pointerId === null && event.pointerType === 'mouse') this.clearClickSuppression();
    if (!isLongPressPointer(event)) return;
    this.clearTimer();
    this.pointerId = event.pointerId;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.clearClickSuppression();
    try {
      if (typeof this.trigger.setPointerCapture === 'function')
        this.trigger.setPointerCapture(this.pointerId);
    } catch (cause) {
      // Capture is optional if the pointer has already left the active set.
      if (!(cause instanceof DOMException && cause.name === 'NotFoundError')) throw cause;
    }
    this.timer = this.ownerWindow.setTimeout(() => {
      this.timer = null;
      if (this.pointerId === null) return;
      this.suppressClick = true;
      this.show();
    }, LONG_PRESS_DELAY_MS);
  };

  readonly onPointerMove = (event: PointerEvent): void => {
    if (
      event.pointerId !== this.pointerId ||
      Math.hypot(event.clientX - this.startX, event.clientY - this.startY) <=
        LONG_PRESS_MOVE_TOLERANCE
    )
      return;
    this.clearTimer();
  };

  readonly onPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId) return;
    this.clearTimer();
    this.releasePointer();
    if (!this.suppressClick) return;
    event.preventDefault();
    this.scheduleClickSuppressionCleanup();
  };

  readonly onPointerCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId) return;
    this.clearTimer();
    this.releasePointer();
    if (this.suppressClick) this.scheduleClickSuppressionCleanup();
    else this.clearClickSuppression();
  };

  consumeClick(): boolean {
    if (!this.suppressClick) return false;
    this.clearClickSuppression();
    return true;
  }

  handleContextMenu(event: MouseEvent, showContextMenu: () => void): boolean {
    if (this.pointerId === null && !this.suppressClick) return false;
    event.preventDefault();
    event.stopPropagation();
    this.clearTimer();
    if (!this.suppressClick) {
      this.suppressClick = true;
      showContextMenu();
    }
    return true;
  }

  destroy(): void {
    this.clearTimer();
    this.clearClickSuppression();
    this.releasePointer();
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.ownerWindow.clearTimeout(this.timer);
    this.timer = null;
  }

  private clearClickSuppression(): void {
    if (this.clickSuppressionTimer !== null) {
      this.ownerWindow.clearTimeout(this.clickSuppressionTimer);
      this.clickSuppressionTimer = null;
    }
    this.suppressClick = false;
  }

  private scheduleClickSuppressionCleanup(): void {
    if (!this.suppressClick) return;
    if (this.clickSuppressionTimer !== null)
      this.ownerWindow.clearTimeout(this.clickSuppressionTimer);
    this.clickSuppressionTimer = this.ownerWindow.setTimeout(() => {
      this.clickSuppressionTimer = null;
      this.suppressClick = false;
    }, 1_000);
  }

  private releasePointer(): void {
    const releasedPointerId = this.pointerId;
    this.pointerId = null;
    releaseCapturedPointer(this.trigger, releasedPointerId);
  }
}

function releaseCapturedPointer(trigger: HTMLElement, pointerId: number | null): void {
  if (
    pointerId !== null &&
    typeof trigger.hasPointerCapture === 'function' &&
    trigger.hasPointerCapture(pointerId)
  ) {
    trigger.releasePointerCapture(pointerId);
  }
}
