import { Component } from 'obsidian';
import { ownerWindow } from './owner-dom.js';

interface Contact {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly start: number;
  readonly side: -1 | 1;
}

/** Observe touch taps without capturing the pointer or intercepting browser gestures. */
export class PageTurns extends Component {
  private contact: Contact | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly available: (target: Element, event: PointerEvent) => boolean,
    private readonly turn: (side: -1 | 1) => void,
  ) {
    super();
    this.load();
    this.registerDomEvent(
      host,
      'pointerdown',
      (event) => {
        this.start(event);
      },
      true,
    );
    this.registerDomEvent(
      host,
      'pointermove',
      (event) => {
        if (!this.nearStart(event)) this.contact = null;
      },
      true,
    );
    this.registerDomEvent(host, 'pointerup', (event) => {
      this.finish(event);
    });
    const cancel = (): void => {
      this.contact = null;
    };
    this.registerDomEvent(host, 'pointercancel', cancel, true);
    this.registerDomEvent(host, 'scroll', cancel, true);
    this.registerDomEvent(host, 'contextmenu', cancel, true);
  }

  private nearStart(event: PointerEvent): boolean {
    const touch = this.contact;
    return (
      touch?.id === event.pointerId &&
      Math.hypot(event.clientX - touch.x, event.clientY - touch.y) <= 10
    );
  }

  private allowed(event: PointerEvent): boolean {
    const target = event.target;
    return (
      target instanceof ownerWindow(this.host).Element &&
      !event.defaultPrevented &&
      this.available(target, event) &&
      target.closest(
        'a,button,input,textarea,select,[contenteditable="true"],[role="link"],[role="button"]',
      ) === null &&
      this.host.doc.getSelection()?.isCollapsed !== false &&
      (this.host.win.visualViewport?.scale ?? 1) <= 1
    );
  }

  private start(event: PointerEvent): void {
    this.contact = null;
    if (
      event.pointerType !== 'touch' ||
      !event.isPrimary ||
      event.button !== 0 ||
      !this.allowed(event)
    )
      return;
    const box = this.host.getBoundingClientRect();
    const edge = Math.min(88, Math.max(44, box.width * 0.14), box.width / 4);
    const x = event.clientX - box.left;
    if (x > edge && x < box.width - edge) return;
    this.contact = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      start: event.timeStamp,
      side: x <= edge ? -1 : 1,
    };
  }

  private finish(event: PointerEvent): void {
    const touch = this.contact;
    const tap = this.nearStart(event);
    this.contact = null;
    if (touch === null || !tap || event.timeStamp - touch.start > 350 || !this.allowed(event))
      return;
    this.turn(touch.side);
  }
}
