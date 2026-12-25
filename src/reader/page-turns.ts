import { Component } from 'obsidian';
import type { AnnotationTool } from '../document-core/annotation-interaction.js';
import { ownerWindow } from './owner-dom.js';

interface Contact {
  readonly down: PointerEvent;
  readonly tool: AnnotationTool;
  readonly deferred: boolean;
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly start: number;
  readonly side: -1 | 0 | 1;
}

const DOUBLE_TAP_MS = 350;
export class PageTurns extends Component {
  private contact: Contact | null = null;
  private pending: { contact: Contact; timer: number; run: () => void } | null = null;
  private forwarding = false;

  constructor(
    private readonly host: HTMLElement,
    private readonly available: (target: Element, event: PointerEvent) => boolean,
    private readonly actions: {
      paged: () => boolean;
      turn: (side: -1 | 1) => void;
      doubleTap: () => void;
      hideControlsOrReveal: () => boolean;
      tool: () => AnnotationTool;
      reading: () => boolean;
    },
  ) {
    super();
    this.load();
    const cancel = (): void => {
      this.contact = null;
      this.takePending();
    };
    this.register(cancel);
    const track = (
      type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
      handle: (event: PointerEvent) => void,
    ): void => {
      this.registerDomEvent(
        host,
        type,
        (event) => {
          if (this.forwarding) return;
          // A palm can land before the pen has moved far enough to start a stroke.
          if (this.contact?.down.pointerType === 'pen' && event.pointerType === 'touch') {
            event.stopPropagation();
            return;
          }
          handle(event);
        },
        true,
      );
    };
    track('pointerdown', (event) => {
      this.start(event);
    });
    track('pointermove', (event) => {
      const contact = this.contact;
      if (contact === null || this.nearStart(event)) return;
      this.contact = null;
      if (contact.deferred && contact.id === event.pointerId) {
        // A late tap during a stroke looks like a second finger to PDF.js.
        this.takePending()?.run();
        this.forward(contact);
      }
    });
    track('pointerup', (event) => {
      this.finish(event);
    });
    track('pointercancel', cancel);
    this.registerDomEvent(host, 'scroll', cancel, true);
    this.registerDomEvent(host, 'contextmenu', cancel, true);
  }

  private takePending(): PageTurns['pending'] {
    const pending = this.pending;
    if (pending !== null) this.host.win.clearTimeout(pending.timer);
    this.pending = null;
    return pending;
  }

  // Point tools start drawing on down. Wait for movement or a confirmed single
  // tap so a double tap never leaves a dot or creates a text editor.
  private forward(contact: Contact, up?: PointerEvent): void {
    const target = contact.down.target;
    if (
      !(target instanceof ownerWindow(this.host).Element) ||
      !this.host.contains(target) ||
      contact.tool !== this.actions.tool()
    )
      return;
    this.forwarding = true;
    try {
      target.dispatchEvent(contact.down);
      if (up !== undefined) target.dispatchEvent(up);
    } finally {
      this.forwarding = false;
    }
  }

  private nearStart(event: PointerEvent): boolean {
    const contact = this.contact;
    return (
      contact?.id === event.pointerId &&
      Math.hypot(event.clientX - contact.x, event.clientY - contact.y) <=
        (contact.deferred ? 4 : 10)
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

  private pageSide(clientX: number): Contact['side'] {
    if (!this.actions.paged()) return 0;
    const box = this.host.getBoundingClientRect();
    const edge = Math.min(88, Math.max(44, box.width * 0.14), box.width / 4);
    const x = clientX - box.left;
    if (x <= edge) return -1;
    return x >= box.width - edge ? 1 : 0;
  }

  private start(event: PointerEvent): void {
    this.contact = null;
    const mobilePen = event.pointerType === 'pen' && this.host.doc.body.hasClass('is-mobile');
    if (
      (event.pointerType !== 'touch' && !mobilePen) ||
      !event.isPrimary ||
      event.button !== 0 ||
      !this.allowed(event)
    ) {
      this.takePending();
      return;
    }
    const tool = this.actions.tool();
    const deferred = ['ink', 'text-note', 'freetext'].includes(tool);
    if (deferred) event.stopPropagation();
    this.contact = {
      down: event,
      tool,
      deferred,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      start: event.timeStamp,
      side: mobilePen ? 0 : this.pageSide(event.clientX),
    };
  }

  private finish(event: PointerEvent): void {
    const contact = this.contact;
    const tap = this.nearStart(event);
    this.contact = null;
    if (contact === null || !tap || !this.allowed(event)) return;
    if (contact.deferred) event.stopPropagation();
    if (event.timeStamp - contact.start > DOUBLE_TAP_MS) {
      if (contact.deferred)
        this.host.win.queueMicrotask(() => {
          this.forward(contact, event);
        });
      return;
    }
    if (contact.side !== 0) {
      this.actions.turn(contact.side);
      return;
    }
    if (!this.host.doc.body.hasClass('is-mobile')) return;
    this.handleTap(contact, event);
  }

  private handleTap(contact: Contact, event: PointerEvent): void {
    const first = this.takePending();
    if (first !== null) {
      const other = first.contact;
      if (
        contact.down.pointerType === other.down.pointerType &&
        contact.tool === other.tool &&
        contact.start - other.start <= DOUBLE_TAP_MS &&
        Math.hypot(other.x - contact.x, other.y - contact.y) <= 24
      ) {
        this.actions.doubleTap();
        return;
      }
      first.run();
    }
    const reading = this.actions.reading();
    const run = (): void => {
      if (this.actions.reading() !== reading || this.actions.tool() !== contact.tool) return;
      // A point tool places text on the next tap after the toolbar is shown.
      if (reading && (!this.actions.hideControlsOrReveal() || contact.tool === 'ink')) return;
      if (contact.deferred) this.forward(contact, event);
    };
    const timer = this.host.win.setTimeout(() => {
      this.pending = null;
      run();
    }, DOUBLE_TAP_MS);
    this.pending = { contact, timer, run };
  }
}
