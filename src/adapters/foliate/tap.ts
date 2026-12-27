import { DOUBLE_TAP_DISTANCE, DOUBLE_TAP_MS } from '../../document-core/reading.js';

const tolerance = 10;

// Foliate otherwise cancels the browser click and starts a page swipe on
// the very first touchmove, even when a finger barely shifts on a mark.
function guardSwipe(doc: Document): void {
  let origin: Touch | undefined;
  const options = { capture: true, passive: true };
  doc.addEventListener(
    'touchstart',
    (event) => {
      origin = event.touches.length === 1 ? event.touches[0] : undefined;
    },
    options,
  );
  doc.addEventListener(
    'touchmove',
    (event) => {
      if (origin === undefined) return;
      const touch = event.touches[0];
      if (
        touch !== undefined &&
        event.touches.length === 1 &&
        Math.hypot(touch.screenX - origin.screenX, touch.screenY - origin.screenY) <= tolerance
      ) {
        event.stopPropagation();
        return;
      }
      origin = undefined;
    },
    options,
  );
}

// Browser clicks survive some cancelled pointer streams. A tap is only eligible
// for navigation if the gesture remained a short, single, primary contact.
export class BookTap {
  private down: PointerEvent | null = null;
  private cancelled = false;
  private pointerType = '';
  constructor(
    private readonly doc: Document,
    mobile = false,
  ) {
    guardSwipe(doc);
    doc.addEventListener(
      'pointerdown',
      (event) => {
        this.down = event;
        this.pointerType = event.pointerType;
        this.cancelled =
          !event.isPrimary || event.button !== 0 || (!mobile && event.pointerType === 'pen');
      },
      true,
    );
    const track = (event: PointerEvent): void => {
      const start = this.down;
      if (start === null) return;
      if (
        start.pointerId !== event.pointerId ||
        Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > tolerance
      )
        this.cancelled = true;
    };
    doc.addEventListener('pointermove', track, true);
    doc.addEventListener(
      'pointerup',
      (event) => {
        track(event);
        if (this.down !== null && event.timeStamp - this.down.timeStamp > DOUBLE_TAP_MS)
          this.cancelled = true;
        this.down = null;
      },
      true,
    );
    const cancel = (): void => {
      this.cancelled = true;
      this.down = null;
    };
    doc.addEventListener('pointercancel', cancel, true);
    doc.addEventListener('contextmenu', cancel, true);
  }
  source(event: MouseEvent): string {
    return 'pointerType' in event && typeof event.pointerType === 'string'
      ? event.pointerType
      : this.pointerType;
  }
  accept(event: MouseEvent): boolean {
    if (this.cancelled || event.button !== 0 || event.detail === 0) return false;
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false;
    return !this.zoomed();
  }
  private zoomed(): boolean {
    return (this.doc.defaultView?.visualViewport?.scale ?? 1) > 1;
  }
}

export function viewportX(clientX: number, doc: Document, outer: HTMLIFrameElement): number {
  const sheet = doc.defaultView?.frameElement;
  if (sheet == null || sheet === outer) return clientX;
  const rect = sheet.getBoundingClientRect();
  const scale = sheet.clientWidth > 0 ? rect.width / sheet.clientWidth : 1;
  return clientX * scale + rect.left;
}

// A WebView may report both touch clicks with detail=1. Use screen coordinates
// because chapter-local coordinates move when the book is paginated.
export class ReadingTaps {
  private pending: { first: MouseEvent; pointerType: string; cancel: () => void } | null = null;
  constructor(private readonly emit: (count: 1 | 2) => void) {}
  handle(event: MouseEvent, owner: Document, pointerType: string): void {
    const first = this.pending?.pointerType === pointerType ? this.pending.first : undefined;
    this.cancel();
    const win = owner.defaultView;
    if (win === null || (pointerType !== 'touch' && pointerType !== 'pen')) {
      this.emit(event.detail === 2 ? 2 : 1);
      return;
    }
    if (
      first !== undefined &&
      event.timeStamp - first.timeStamp <= DOUBLE_TAP_MS &&
      Math.hypot(first.screenX - event.screenX, first.screenY - event.screenY) <=
        DOUBLE_TAP_DISTANCE
    ) {
      this.emit(2);
      return;
    }
    const timer = win.setTimeout(() => {
      this.pending = null;
      this.emit(1);
    }, DOUBLE_TAP_MS);
    this.pending = {
      first: event,
      pointerType,
      cancel: () => {
        win.clearTimeout(timer);
      },
    };
  }
  cancel(): void {
    this.pending?.cancel();
    this.pending = null;
  }
}
