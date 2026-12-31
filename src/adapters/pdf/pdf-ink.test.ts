import { describe, expect, it, vi } from 'vitest';
import { PdfInk } from './pdf-ink.js';

function setup() {
  const page = document.body.createDiv({ cls: 'page', attr: { 'data-page-number': '1' } });
  const div = page.createDiv({ cls: 'annotationEditorLayer' });
  vi.spyOn(div, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 400));
  const viewport = {
    width: 200,
    height: 200,
    convertToPdfPoint: (x: number, y: number) => [y, 200 - x],
    clone: vi.fn(() => ({ convertToPdfPoint: (x: number, y: number) => [y, x] })),
  };
  const layer = { div, viewport };
  const style = { stroke: '#111111', 'stroke-width': 2, 'stroke-opacity': 1 };
  const outlines = {
    box: [0, 0, 0.1, 0.1],
    inkStrokes: [
      { line: [1], points: [10, 20, 20, 20] },
      { line: [2], points: [10, 55, 20, 55] },
    ],
  };
  const editor = {
    parent: layer,
    editorType: 'ink',
    pageIndex: 0,
    deleted: false,
    _drawingOptions: style,
    _drawOutlines: outlines,
    rotation: 0,
    annotationElementId: '12R',
    serializeDraw: () => ({ points: outlines.inkStrokes.map((s) => s.points) }),
    replaceInkStrokes: (s: typeof outlines.inkStrokes) => {
      outlines.inkStrokes = s;
    },
    remove: vi.fn(),
  };
  let history: { cmd(): void; undo(): void } | undefined;
  const manager = {
    addDeletedAnnotationElement: vi.fn(),
    removeDeletedAnnotationElement: vi.fn(),
    getEditors: () => [editor],
    getLayer: vi.fn((): typeof layer | undefined => layer),
    addCommands: vi.fn((op: { cmd(): void; undo(): void }) => {
      history = op;
      op.cmd();
    }),
    rebuild: vi.fn(),
    unselectAll: vi.fn(),
  };
  const ink = new PdfInk(manager);
  return {
    ink,
    editor,
    outlines,
    style,
    layer,
    manager,
    history: () => history,
  };
}

function setupEraser() {
  const fixture = setup();
  const { ink, layer } = fixture;
  layer.div.addEventListener('pointerdown', (event) => {
    ink.begin(event, () => true, vi.fn());
  });
  const pointer = (type: string, pointerType: 'pen' | 'touch', x: number) =>
    layer.div.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerType,
        pointerId: pointerType === 'pen' ? 7 : 8,
        clientX: x,
        clientY: 50,
      }),
    );
  return { ...fixture, pointer };
}

describe('PDF ink', () => {
  it('lets a pen take over from a finger and reserves touch for panning until leaving Ink', () => {
    const { ink } = setup();
    expect(ink.acceptsPointer('touch')).toBe(true);
    expect(ink.acceptsPointer('pen')).toBe(true);
    expect(ink.acceptsPointer('touch')).toBe(false);
    expect(ink.acceptsPointer('mouse')).toBe(true);
    expect(ink.acceptsPointer('pen')).toBe(true);
    expect(setup().ink.acceptsPointer('touch')).toBe(true);
    ink.reset();
    expect(ink.acceptsPointer('touch')).toBe(false);
    ink.leave();
    expect(ink.acceptsPointer('touch')).toBe(true);
  });

  it('holds a save until the drawing scope finishes and releases it on teardown', async () => {
    const { ink } = setup();
    const ac = new AbortController();
    ink.hold(ac.signal);
    const pending = ink.pending;
    expect(pending).not.toBeNull();
    ac.abort();
    await pending;
    expect(ink.pending).toBeNull();
    ink.hold(ac.signal);
    expect(ink.pending).toBeNull();
    ink.hold(new AbortController().signal);
    ink.reset();
    expect(ink.pending).toBeNull();
  });
  it('joins recent nearby strokes and gives a single stroke its own undo step', () => {
    const { ink, layer, style, outlines, editor, history } = setup();
    ink.remember(editor);
    const next = { box: [0.2, 0.1, 0.1, 0.1], inkStrokes: [{ line: [3], points: [110, 110] }] };
    expect(ink.merge(layer, next, style)).toBe(true);
    expect(outlines.inkStrokes).toHaveLength(3);
    history()?.undo();
    expect(outlines.inkStrokes).toHaveLength(2);
    history()?.cmd();
    expect(outlines.inkStrokes).toHaveLength(3);
  });
  it('separates distant, late, restyled and different page strokes', () => {
    const { ink, layer, style, outlines, editor } = setup();
    ink.remember(editor);
    expect(ink.merge(layer, { ...outlines, box: [0.7, 0.3, 0.1, 0.1] }, style)).toBe(false);
    expect(ink.merge(layer, outlines, { ...style, stroke: 'red' })).toBe(false);
    expect(ink.merge({ ...layer }, outlines, style)).toBe(false);
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10001);
    expect(ink.merge(layer, outlines, style)).toBe(false);
    time.mockRestore();
  });
  it('cancels touches, checks editing state and handles failed history without losing strokes', () => {
    const { ink, layer, manager, outlines, style } = setup();
    expect(ink.merge(layer, outlines, style)).toBe(false);
    const fail = vi.fn();
    let active = false;
    const touch = (type: string, x: number) =>
      layer.div.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerType: 'touch',
          clientX: x,
          clientY: 50,
        }),
      );
    layer.div.addEventListener('pointerdown', (event) => {
      ink.begin(event, () => active, fail);
    });
    touch('pointerdown', 25);
    touch('pointerup', 100);
    active = true;
    touch('pointerdown', 25);
    touch('pointercancel', 45);
    touch('pointerup', 100);
    expect(manager.addCommands).not.toHaveBeenCalled();
    manager.addCommands.mockImplementationOnce(() => {
      throw new Error('Document closed');
    });
    touch('pointerdown', 25);
    touch('pointermove', 80);
    touch('pointerup', 100);
    expect(fail).toHaveBeenCalledOnce();
    expect(outlines.inkStrokes).toHaveLength(2);
    touch('pointerdown', 25);
    touch('pointerup', 100);
    expect(outlines.inkStrokes).toHaveLength(1);
  });

  it('ignores deleted targets, other tools, invalid paths and missing pages', () => {
    const { ink, layer, manager, editor, outlines } = setup();
    const event = () =>
      new PointerEvent('pointerdown', {
        button: 0,
        isPrimary: true,
        bubbles: true,
        clientX: 50,
        clientY: 50,
      });
    const tap = () => {
      layer.div.addEventListener(
        'pointerdown',
        (e) => {
          ink.begin(e, () => true, vi.fn());
        },
        { once: true },
      );
      layer.div.dispatchEvent(event());
      layer.div.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, clientX: 50, clientY: 50 }),
      );
    };
    editor.deleted = true;
    tap();
    editor.deleted = false;
    editor.editorType = 'highlight';
    tap();
    editor.editorType = 'ink';
    outlines.inkStrokes = [{ line: [], points: [10] }];
    tap();
    editor.serializeDraw = () => ({ points: [] });
    tap();
    manager.getLayer.mockReturnValue(undefined);
    tap();
    ink.begin(event(), () => true, vi.fn());
    expect(manager.addCommands).not.toHaveBeenCalled();
  });

  it.each([{ events: ['pointercancel'] }, { events: ['pointerdown', 'pointermove', 'pointerup'] }])(
    'keeps the pen erasing through touch $events on another stroke',
    async ({ events }) => {
      const { ink, pointer, outlines, history, manager } = setupEraser();
      pointer('pointerdown', 'pen', 50);
      pointer('pointermove', 'pen', 60);
      const held = ink.pending;
      expect(held).not.toBeNull();
      for (const event of events) pointer(event, 'touch', 120);
      expect(ink.pending).toBe(held);
      expect(manager.addCommands).not.toHaveBeenCalled();
      pointer('pointerup', 'pen', 70);
      await held;
      expect(ink.pending).toBeNull();
      expect(manager.addCommands).toHaveBeenCalledOnce();
      expect(outlines.inkStrokes.map((s) => s.line)).toEqual([[2]]);
      history()?.undo();
      expect(outlines.inkStrokes.map((s) => s.line)).toEqual([[1], [2]]);
    },
  );

  it.each(['pointercancel', 'blur', 'reset', 'leave'] as const)(
    'releases the save without erasing on pen gesture %s',
    async (end) => {
      const { ink, layer, pointer, outlines, manager } = setupEraser();
      pointer('pointerdown', 'pen', 50);
      const held = ink.pending;
      expect(held).not.toBeNull();
      if (end === 'pointercancel') pointer(end, 'pen', 50);
      else if (end === 'blur') layer.div.win.dispatchEvent(new Event('blur'));
      else ink[end]();
      await held;
      expect(ink.pending).toBeNull();
      pointer('pointerup', 'pen', 50);
      expect(manager.addCommands).not.toHaveBeenCalled();
      expect(outlines.inkStrokes).toHaveLength(2);
      pointer('pointerdown', 'touch', 120);
      pointer('pointerup', 'touch', 120);
      expect(outlines.inkStrokes.map((s) => s.line)).toEqual([[1]]);
    },
  );

  it('uses zoomed, rotated PDF coordinates to erase only hit strokes and supports undo', () => {
    const { pointer, layer, editor, outlines, history, manager } = setupEraser();
    const tap = (x: number) => {
      pointer('pointerdown', 'pen', x);
      pointer('pointerup', 'pen', x);
    };
    tap(85);
    expect(layer.viewport.clone).toHaveBeenCalledWith({ dontFlip: false });
    expect(manager.addCommands).not.toHaveBeenCalled();
    tap(50);
    expect(outlines.inkStrokes.map((s) => s.line)).toEqual([[2]]);
    history()?.undo();
    expect(outlines.inkStrokes).toHaveLength(2);
    history()?.cmd();
    tap(120);
    expect(editor.remove).toHaveBeenCalledOnce();
    history()?.undo();
    expect(manager.rebuild).toHaveBeenCalledWith(editor);
    manager.getLayer.mockReturnValue(undefined);
    history()?.cmd();
    expect(manager.addDeletedAnnotationElement).toHaveBeenCalledWith(editor);
    history()?.undo();
    expect(manager.removeDeletedAnnotationElement).toHaveBeenCalledWith(editor);
  });
});
