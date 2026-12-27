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
  constructor(private readonly doc: Document) {
    guardSwipe(doc);
    doc.addEventListener(
      'pointerdown',
      (event) => {
        this.down = event;
        this.cancelled = !event.isPrimary || event.button !== 0 || event.pointerType === 'pen';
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
        if (this.down !== null && event.timeStamp - this.down.timeStamp > 350)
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
