import { describe, expect, it, vi } from 'vitest';
import { PdfTextDrag } from './pdf-text-drag.js';

function setup() {
  const page = document.body.createDiv({ cls: 'page' });
  const layer = page.createDiv({ cls: 'textLayer' });
  const text = layer.createSpan({ text: 'hello' });
  vi.spyOn(text, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 20, 50, 16));
  const make = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = make();
    range.getBoundingClientRect = function (this: Range) {
      return new DOMRect(
        30 + 10 * this.startOffset,
        20,
        (this.endOffset - this.startOffset) * 10,
        16,
      );
    };
    return range;
  });
  const mark = page.createDiv({ cls: 'annotationLayer' }).createDiv({ cls: 'highlightAnnotation' });
  const drag = new PdfTextDrag();
  const pointer = (x: number, shift = false) =>
    new PointerEvent('pointerdown', {
      pointerType: 'mouse',
      clientX: x,
      clientY: 24,
      shiftKey: shift,
      button: 0,
      bubbles: true,
      cancelable: true,
    });
  const down = (target: HTMLElement, event: PointerEvent) => {
    target.addEventListener(
      'pointerdown',
      (e) => {
        drag.start(e);
      },
      { once: true },
    );
    target.dispatchEvent(event);
  };
  return { page, mark, layer, text, pointer, drag, down };
}

describe('PDF text drag', () => {
  it.each([false, true])(
    'snaps a margin start or Shift over a mark to the nearest character (shift=%s)',
    (shift) => {
      const { page, mark, layer, drag, down, pointer } = setup();
      const start = pointer(shift ? 43 : 16, shift);
      down(shift ? mark : layer, start);
      expect(start.defaultPrevented).toBe(true);
      drag.move(pointer(67));
      expect(document.getSelection()?.toString()).toBe(shift ? 'ell' : 'hell');
      drag.finish();
      drag.move(pointer(77));
      expect(document.getSelection()?.toString()).toBe(shift ? 'ell' : 'hell');
      page.remove();
      vi.restoreAllMocks();
    },
  );
  it('keeps straight clicks, native touch selection, pen input, forms and cancelled drags native', () => {
    const { page, layer, pointer, drag, down } = setup();
    const control = layer.createEl('button');
    for (const type of ['touch', 'pen']) {
      const event = new PointerEvent('pointerdown', {
        button: 0,
        pointerType: type,
        cancelable: true,
      });
      down(layer, event);
      expect(event.defaultPrevented).toBe(false);
    }
    const form = pointer(20);
    down(control, form);
    expect(form.defaultPrevented).toBe(false);
    down(layer, pointer(16));
    drag.move(pointer(17));
    expect(drag.completed).toBe(false);
    page.remove();
    drag.move(pointer(60));
    expect(drag.completed).toBe(false);
    vi.restoreAllMocks();
  });

  it('selects backwards from the right margin with no dependency on the main window', () => {
    const { page, layer, text, pointer, drag, down } = setup();
    down(layer, pointer(89));
    const event = pointer(30);
    text.addEventListener(
      'pointerdown',
      (e) => {
        drag.move(e);
      },
      { once: true },
    );
    text.dispatchEvent(event);
    expect(document.getSelection()?.toString()).toBe('hello');
    text.remove();
    down(layer, pointer(35));
    expect(drag.completed).toBe(false);
    page.remove();
    vi.restoreAllMocks();
  });

  it('keeps the last page reached when a margin drag ends between pages', () => {
    const { page, layer, pointer, drag, down } = setup();
    const other = document.body.createDiv({ cls: 'page' });
    down(layer, pointer(16));
    other.addEventListener(
      'pointermove',
      (event) => {
        drag.move(event);
      },
      { once: true },
    );
    other.dispatchEvent(
      new PointerEvent('pointermove', { pointerType: 'mouse', clientX: 67, clientY: 24 }),
    );
    const target = other.createDiv({ cls: 'textLayer' }).createSpan({ text: 'again' });
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 20, 50, 16));
    target.addEventListener(
      'pointermove',
      (event) => {
        drag.move(event);
      },
      { once: true },
    );
    target.dispatchEvent(
      new PointerEvent('pointermove', { pointerType: 'mouse', clientX: 67, clientY: 24 }),
    );
    expect(document.getSelection()?.toString()).toBe('helloagai');
    drag.move(pointer(67));
    expect(document.getSelection()?.toString()).toBe('helloagai');
    page.remove();
    other.remove();
    vi.restoreAllMocks();
  });

  it('leaves exact native presses and distant margins alone', () => {
    const { page, text, layer, pointer, down } = setup();
    for (const [target, x] of [
      [text, 36],
      [layer, 0],
    ] as const) {
      const press = pointer(x);
      down(target, press);
      expect(press.defaultPrevented).toBe(false);
    }
    page.remove();
    vi.restoreAllMocks();
  });
});
