import { expect, it, vi } from 'vitest';
import { BookTap, viewportX } from './tap.js';

function setup() {
  const doc = document.implementation.createHTMLDocument();
  const tap = new BookTap(doc);
  const pointer = (type: string, init: PointerEventInit = {}, time = 0) => {
    const e = new PointerEvent(type, { pointerId: 1, isPrimary: true, ...init });
    Object.defineProperty(e, 'timeStamp', { value: time });
    doc.dispatchEvent(e);
  };
  const accepted = (init: MouseEventInit = {}) =>
    tap.accept(new MouseEvent('click', { detail: 1, ...init }));
  return { doc, pointer, accepted };
}

it('only navigates on a short primary tap and forgets cancellations on the next contact', () => {
  const { pointer, accepted } = setup();
  pointer('pointermove');
  for (const down of [{ pointerType: 'pen' }, { isPrimary: false }, { button: 2 }]) {
    pointer('pointerdown', down);
    pointer('pointerup');
    expect(accepted()).toBe(false);
  }
  for (const cancel of ['contextmenu', 'pointercancel']) {
    pointer('pointerdown');
    pointer(cancel);
    pointer('pointerup');
    expect(accepted()).toBe(false);
  }
  for (const move of [{ pointerId: 2 }, { clientX: 20 }]) {
    pointer('pointerdown');
    pointer('pointermove', move);
    pointer('pointerup');
    expect(accepted()).toBe(false);
  }
  pointer('pointerdown');
  pointer('pointerup', {}, 500);
  expect(accepted()).toBe(false);
  pointer('pointerdown', { pointerType: 'touch' });
  pointer('pointerup', { clientX: 4 }, 100);
  expect(accepted()).toBe(true);
  expect(accepted({ detail: 2 })).toBe(true);
  for (const mod of [
    { altKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { button: 1 },
    { detail: 0 },
  ])
    expect(accepted(mod)).toBe(false);
});
it('keeps jitter out of the paginator until an actual swipe starts and then forwards the rest', () => {
  const { doc } = setup();
  const swipe = vi.fn();
  doc.body.addEventListener('touchmove', swipe);
  const send = (type: string, x: number, count = 1) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    const touches = Array.from({ length: count }, () => ({ screenX: x, screenY: 0 }));
    Object.assign(e, { touches, changedTouches: touches });
    doc.body.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  };
  send('touchstart', 40);
  send('touchmove', 44);
  expect(swipe).not.toHaveBeenCalled();
  send('touchmove', 52);
  send('touchmove', 41);
  send('touchstart', 40);
  send('touchmove', 44, 2);
  expect(swipe).toHaveBeenCalledTimes(3);
});
it('avoids turning a zoomed viewport and maps chapter pixels into the whole reading area', () => {
  const outer = document.createElement('iframe');
  const frame = document.createElement('iframe');
  document.body.append(outer, frame);
  try {
    const doc = frame.contentDocument;
    if (doc == null || doc.defaultView === null) throw new Error('Missing document');
    Object.defineProperty(doc.defaultView, 'visualViewport', { value: { scale: 2 } });
    expect(new BookTap(doc).accept(new MouseEvent('click', { detail: 1 }))).toBe(false);
    expect(viewportX(40, doc, frame)).toBe(40);
    expect(viewportX(40, document, outer)).toBe(40);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 0, 500, 700));
    expect(viewportX(40, doc, outer)).toBe(70);
    Object.defineProperty(frame, 'clientWidth', { value: 1000 });
    expect(viewportX(40, doc, outer)).toBe(50);
  } finally {
    outer.remove();
    frame.remove();
  }
});
