import { describe, expect, it, vi } from 'vitest';
import type { AnnotationFocus, TextSelection } from '../../document-core/annotation-interaction.js';
import { PdfMarkup } from './pdf-markup.js';

function setup(raw: unknown[] = [], separatePages = false) {
  const root = document.createElement('div'),
    div = document.createElement('div');
  root.tabIndex = 0;
  document.body.append(root);
  div.setPointerCapture = vi.fn();
  div.className = 'page';
  div.dataset['pageNumber'] = '1';
  root.append(div);
  const view = {
    annotationLayer: { abyssAnnotations: raw },
    div,
    pdfPage: { getAnnotations: vi.fn(() => raw) },
    viewport: {
      width: 400,
      height: 600,
      transform: [2, 0, 0, -2, -20, 640],
      convertToPdfPoint: (x: number, y: number) => [10 + x / 2, 320 - y / 2],
      rawDims: { pageX: 10, pageWidth: 200, pageHeight: 300, pageY: 20 },
    },
  };
  const storage = { setValue: vi.fn<(key: string, payload: object) => void>(), remove: vi.fn() };
  const commands: Array<{ cmd: () => void; undo: () => void }> = [];
  const focus = vi.fn<(focus: AnnotationFocus) => void>(),
    change = vi.fn(),
    fail = vi.fn();
  const next = separatePages ? root.createDiv({ cls: 'page' }) : div;
  const layer = new PdfMarkup({
    root,
    storage,
    view: (index) => (index === 1 ? { ...view, div: next } : view),
    command: (cmd, undo) => {
      commands.push({ cmd, undo });
      cmd();
    },
    focus,
    clear: vi.fn(),
    change,
    fail,
  });
  function pointer(type: string, x = 30, y = 60, extra: PointerEventInit = {}) {
    const ev = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      clientX: x,
      clientY: y,
      ...extra,
    });
    div.dispatchEvent(ev);
    return ev;
  }
  function annotation() {
    return focus.mock.lastCall?.[0].annotations[0];
  }
  return { layer, storage, commands, focus, change, fail, pointer, root, div, view, annotation };
}
describe('PDF markup tools', () => {
  it.each(['area', 'rectangle', 'ellipse', 'arrow', 'text-note'] as const)(
    'creates %s in PDF space and shares one undo command with the editor',
    (tool) => {
      const s = setup();
      s.layer.setTool(tool);
      s.layer.color = '#ff8000';
      s.pointer('pointerdown');
      s.pointer('pointermove', 140, 170);
      expect(s.div.querySelector('svg')).not.toBeNull();
      s.pointer('pointerup', 150, 180);
      expect(s.annotation()).toMatchObject({
        type: tool,
        color: '#ff8000',
        anchor: { pageIndex: 0 },
      });
      const entry = s.storage.setValue.mock.calls[0];
      if (entry === undefined) throw new Error('Missing PDF storage entry');
      const [key, payload] = entry;
      expect(key).toMatch(/^pdfjs_internal_editor_/u);
      expect(payload).toMatchObject({ pageIndex: 0, abyssKind: tool, color: [255, 128, 0] });
      if (tool === 'arrow') expect(payload).toMatchObject({ lineCoordinates: [25, 290, 85, 230] });
      if (tool === 'area') expect(payload).toMatchObject({ rect: [25, 230, 85, 290] });
      const id = String((payload as { key: string }).key);
      expect(s.layer.select(id)).toBe(true);
      expect(s.layer.anchor(id)).not.toBeNull();
      s.commands[0]?.undo();
      expect(s.storage.remove).toHaveBeenCalledWith(key);
      expect(s.layer.has(id)).toBe(false);
      s.commands[0]?.cmd();
      s.div.replaceChildren();
      s.layer.render(0);
      expect(s.layer.anchor(id)).not.toBeNull();
      expect(s.layer.update(id, { comment: 'Привет!', color: '#1188ff' })).toBe(true);
      expect(s.layer.activate(id, { kind: 'sidebar', rowId: 'card' })).toBe(true);
      expect(s.annotation()).toMatchObject({ comment: 'Привет!', color: '#1188ff' });
      expect(s.focus.mock.lastCall?.[0].activation).toEqual({ kind: 'sidebar', rowId: 'card' });
      expect(s.layer.remove(id)).toBe(true);
      expect(s.layer.has(id)).toBe(false);
      s.commands[s.commands.length - 1]?.undo();
      expect(s.layer.has(id)).toBe(true);
      s.layer.destroy();
    },
  );
  it.each(['underline', 'strikeout'] as const)(
    'retains the exact %s text and every line',
    (tool) => {
      const s = setup();
      const r = { left: 10, top: 60, right: 100, bottom: 80, width: 90, height: 20 };
      const selection: TextSelection = {
        pageIndex: 0,
        text: 'two lines',
        clientRects: [r, { ...r, top: 80, bottom: 100 }],
        clientRect: r,
        token: 's',
        input: 'pointer',
      };
      expect(s.layer.selection(selection)).toBe(false);
      s.layer.setTool(tool);
      expect(s.layer.selection({ ...selection, adjustable: true })).toBe(false);
      expect(s.layer.preferredMarkup).toEqual({ style: tool, color: s.layer.color });
      expect(s.layer.selection(selection)).toBe(true);
      expect(s.annotation()).toMatchObject({ selectedText: 'two lines', type: tool });
      expect(s.focus.mock.lastCall?.[0].focusComment).not.toBe(true);
      expect(s.storage.setValue.mock.calls[0]?.[1]).toMatchObject({
        quadPoints: [15, 290, 60, 290, 15, 280, 60, 280, 15, 280, 60, 280, 15, 270, 60, 270],
      });
      s.layer.destroy();
    },
  );
  it('changes the style of a selected text mark with one undo step and one page frame', () => {
    const name = '91445e11-18ac-4acf-a433-d570914eb551';
    const id = `${name}@0`;
    const s = setup([
      {
        abyssId: name,
        abyssKind: 'underline',
        id: '8R',
        rect: [20, 40, 90, 70],
        quadPoints: [20, 70, 90, 70, 20, 40, 90, 40],
        color: [80, 100, 200],
        abyssQuote: 'Пример',
        contentsObj: { str: 'note' },
      },
    ]);
    s.layer.render(0);
    s.layer.select(id);
    expect(s.div.querySelectorAll('.abyss-annotation-frame')).toHaveLength(1);
    expect(s.layer.update(id, { textStyle: 'highlight' })).toBe(true);
    const highlight = s.div.querySelector(
      'svg.abyss-pdf-highlight > [data-abyss-markup=highlight]',
    );
    expect(highlight?.getAttribute('fill-opacity')).toBe('0.4');
    expect(s.storage.setValue.mock.lastCall?.[1]).toMatchObject({
      abyssKind: 'highlight',
      annotationType: 9,
      id: '8R',
      abyssQuote: 'Пример',
      comment: 'note',
      color: [80, 100, 200],
    });
    s.commands[0]?.undo();
    expect(s.div.querySelector('[data-abyss-markup=underline]')).not.toBeNull();
    expect(s.div.querySelector('.abyss-pdf-highlight')).toBeNull();
    s.commands[0]?.cmd();
    expect(s.div.querySelectorAll('.abyss-annotation-frame')).toHaveLength(1);
    s.layer.select(null);
    expect(s.div.querySelector('.abyss-annotation-frame')).toBeNull();
    s.layer.destroy();
  });
  it('keeps the original object ref for editing an imported mark and undoing its deletion', () => {
    const name = '91445e11-18ac-4acf-a433-d570914eb551';
    const id = `${name}@0`;
    const s = setup([
      {
        id: '7R',
        abyssKind: 'text-note',
        abyssId: name,
        annotationType: 1,
        rect: [33, 66, 55, 88],
        color: new Uint8ClampedArray([255, 0, 0]),
        contentsObj: { str: 'prior' },
      },
      { id: '4R', annotationType: 1 },
    ]);
    s.layer.render(0);
    expect(s.layer.activate(id, { kind: 'root-click', clientPosition: { x: 1, y: 3 } })).toBe(true);
    expect(s.div.querySelectorAll('.abyss-pdf-markup path')).toHaveLength(2);
    expect(s.div.querySelector('.abyss-pdf-comment-indicator')).toBeNull();
    expect(s.annotation()).toMatchObject({ comment: 'prior', identity: { id }, type: 'text-note' });
    expect(s.focus.mock.lastCall?.[0].focusComment).toBe(true);
    s.layer.remove(id);
    expect(s.storage.setValue.mock.lastCall?.[1]).toMatchObject({ id: '7R', deleted: true });
    s.layer.render(0);
    expect(s.layer.has(id)).toBe(false);
    s.commands[0]?.undo();
    expect(s.storage.setValue.mock.lastCall?.[1]).toMatchObject({ id: '7R', deleted: false });
    s.layer.destroy();
  });
  it('leaves editable PDF widgets alone while a markup tool is armed', () => {
    const s = setup();
    s.layer.setTool('text-note');
    const input = s.div.createEl('input');
    input.focus();
    const event = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
    });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(s.layer.pending).toBe(false);
    expect(document.activeElement).toBe(input);
    s.layer.destroy();
  });
  it('keeps focus in the viewport when placing a sticky note from a focused toolbar', () => {
    const s = setup();
    const button = document.body.createEl('button');
    button.focus();
    s.layer.setTool('text-note');
    s.pointer('pointerdown');
    s.pointer('pointerup');
    expect(document.activeElement).toBe(s.root);
    button.remove();
    s.layer.destroy();
  });
  it('draws lines inside the sticky note only when it has a comment, including after undo and remount', () => {
    const s = setup();
    s.layer.setTool('text-note');
    s.pointer('pointerdown');
    s.pointer('pointerup');
    const id = s.div.querySelector('[data-abyss-markup]')?.getAttribute('data-annotation-id');
    if (id == null) throw new Error('Missing sticky note');
    const paths = () => s.div.querySelectorAll('.abyss-pdf-markup path');
    expect(paths()).toHaveLength(1);
    s.layer.update(id, { comment: 'Read this', color: '#62b433' });
    expect(s.div.querySelector('.abyss-pdf-comment-indicator')).toBeNull();
    expect(paths()).toHaveLength(2);
    expect(paths()[1]?.getAttribute('stroke')).toBe('#282828');
    s.layer.update(id, { color: '#40205c' });
    expect(paths()[1]?.getAttribute('stroke')).toBe('#fff');
    s.layer.update(id, { color: '#ffd400' });
    expect(paths()[1]?.getAttribute('stroke')).toBe('#282828');
    expect(paths()[1]?.getAttribute('transform')).toBe(paths()[0]?.getAttribute('transform'));
    expect(paths()[1]?.getAttribute('pointer-events')).toBe('none');
    s.layer.update(id, { comment: '  ' });
    expect(paths()).toHaveLength(1);
    s.commands[s.commands.length - 1]?.undo();
    expect(paths()).toHaveLength(2);
    s.div.replaceChildren();
    s.layer.render(0);
    expect(paths()).toHaveLength(2);
    expect(s.div.querySelectorAll('[data-abyss-markup]')).toHaveLength(1);
    expect(s.div.querySelector('.abyss-pdf-comment-indicator')).toBeNull();
    s.layer.destroy();
  });
  it('shows one comment icon on a shape through undo and remount and removes it when cleared', () => {
    const s = setup();
    s.layer.setTool('ellipse');
    s.pointer('pointerdown');
    s.pointer('pointerup', 100, 125);
    const id = s.div.querySelector('[data-abyss-markup]')?.getAttribute('data-annotation-id');
    if (id == null) throw new Error('Missing shape');
    const icons = () => s.div.querySelectorAll('.abyss-pdf-comment-indicator');
    expect(icons()).toHaveLength(0);
    s.layer.update(id, { comment: 'note' });
    expect(icons()).toHaveLength(1);
    expect(icons()[0]?.getAttribute('aria-label')).toBe('Has comment');
    const icon = s.div.querySelector<HTMLElement>('.abyss-pdf-comment-indicator');
    expect(icon?.style.getPropertyValue('--abyss-comment-x')).toBe('25%');
    expect(icon?.style.getPropertyValue('--abyss-comment-y')).toBe('10%');
    s.layer.update(id, { comment: '   ' });
    expect(icons()).toHaveLength(0);
    s.commands[s.commands.length - 1]?.undo();
    expect(icons()).toHaveLength(1);
    s.div.replaceChildren();
    s.layer.render(0);
    s.layer.render(0);
    expect(icons()).toHaveLength(1);
    s.layer.remove(id);
    expect(icons()).toHaveLength(0);
    s.layer.destroy();
  });
  it('cleans up detached cached pages on undo and keeps copied pages independent', () => {
    const s = setup();
    s.layer.setTool('rectangle');
    s.pointer('pointerdown');
    s.pointer('pointerup', 100, 120);
    s.div.remove();
    s.commands[0]?.undo();
    s.root.append(s.div);
    expect(s.div.querySelector('svg')).toBeNull();
    s.commands[0]?.cmd();
    expect(s.div.querySelectorAll('svg')).toHaveLength(1);
    s.layer.render(0);
    expect(s.view.pdfPage.getAnnotations).not.toHaveBeenCalled();
    s.layer.destroy();
  });
  it('cancels a gesture on a tool change or pointer cancellation and ignores tiny or secondary gestures', async () => {
    const s = setup();
    s.layer.setTool('area');
    s.pointer('pointerdown');
    s.pointer('pointerup');
    s.pointer('pointerdown');
    const done = vi.fn();
    const idle = s.layer.whenIdle().then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    s.pointer('pointercancel');
    await idle;
    expect(done).toHaveBeenCalledOnce();
    s.pointer('pointerup', 100, 120);
    s.pointer('pointerdown');
    s.pointer('pointermove', 50, 50);
    s.layer.setTool('select');
    s.pointer('pointerup', 100, 120);
    s.layer.setTool('rectangle');
    s.pointer('pointerdown', 30, 20, { button: 2 });
    s.pointer('pointerup', 88, 90);
    s.layer.destroy();
    s.pointer('pointerdown');
    s.pointer('pointerup', 66, 80);
    expect(s.commands).toHaveLength(0);
    expect(s.div.querySelector('svg')).toBeNull();
  });
});

it('keeps duplicate names separate across pages and blocks ambiguous edits on a single page', () => {
  const mark = {
    abyssId: 'name',
    abyssKind: 'text-note',
    rect: [10, 30, 50, 80],
    color: [20, 30, 50],
    id: '8R',
  };
  const s = setup([mark]);
  s.layer.render(0);
  s.layer.load([{ ...mark, id: '9R' }], 1);
  s.layer.update('name@0', { comment: 'one' });
  expect(s.storage.setValue.mock.lastCall?.[1]).toMatchObject({ id: '8R' });
  s.layer.load([{ ...mark, id: '10R' }], 1);
  expect(() => s.layer.activate('name@1', { kind: 'sidebar' })).toThrow(/duplicate/iu);
  expect(() => s.layer.update('name@1', { comment: 'wrong' })).toThrow(/duplicate/iu);
  expect(() => s.layer.remove('name@1')).toThrow(/duplicate/iu);
  expect(s.storage.setValue).toHaveBeenCalledOnce();
  expect(s.layer.activate('missing', { kind: 'root-click' })).toBe(false);
  expect(s.layer.update('missing', {})).toBe(false);
  expect(s.layer.remove('missing')).toBe(false);
  expect(s.layer.select(null)).toBe(false);
  s.layer.destroy();
});
it('rotates all four text corners and discards a collapsed selection', () => {
  const s = setup();
  s.view.viewport.convertToPdfPoint = (x, y) => [10 + y / 2, x / 2 + 20];
  s.layer.setTool('underline');
  const r = { left: 10, top: 60, right: 100, bottom: 80, width: 90, height: 20 };
  const text: TextSelection = {
    pageIndex: 0,
    text: 'Rotated',
    clientRects: [],
    clientRect: r,
    token: 's',
    input: 'touch',
  };
  expect(s.layer.selection(text)).toBe(true);
  expect(s.storage.setValue.mock.lastCall?.[1]).toMatchObject({
    quadPoints: [40, 25, 40, 70, 50, 25, 50, 70],
  });
  expect(s.div.querySelector('path')?.getAttribute('d')).toBe('M49 25L49 70');
  expect(s.layer.selection({ ...text, clientRect: { ...r, bottom: r.top } })).toBe(false);
  s.layer.destroy();
});
it('uses owner-window fallback for WebViews without randomUUID, handles storage failure, and consumes the synthetic click', () => {
  const s = setup();
  const crypto = Object.create(null) as Crypto;
  Object.assign(crypto, { getRandomValues: (bytes: Uint8Array) => bytes.fill(5) });
  const mock = vi.spyOn(s.root.win, 'crypto', 'get').mockReturnValue(crypto);
  s.layer.setTool('arrow');
  s.pointer('pointerdown');
  expect(s.layer.pending).toBe(true);
  s.pointer('pointerup', 100, 60);
  expect(s.storage.setValue.mock.lastCall?.[1]).toMatchObject({
    abyssId: '05050505-0505-4505-8505-050505050505',
  });
  expect(s.div.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(
    false,
  );
  expect(s.div.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(
    true,
  );
  s.storage.setValue.mockImplementationOnce(() => {
    throw new Error('Storage');
  });
  s.pointer('pointerdown');
  s.pointer('pointerup', 100, 120);
  expect(s.fail).toHaveBeenCalledOnce();
  s.pointer('pointerdown');
  s.pointer('pointerdown', 30, 20, { pointerId: 2 });
  expect(s.layer.pending).toBe(false);
  mock.mockRestore();
  s.layer.destroy();
});

it('treats a two-page highlight as one operation through edit, undo, reopen and delete', () => {
  const s = setup([], true);
  const r = { left: 10, top: 60, right: 100, bottom: 80, width: 90, height: 20 };
  const segments: TextSelection[] = ['first', 'next'].map((text, pageIndex) => ({
    text,
    pageIndex,
    clientRect: r,
    clientRects: [r],
    input: 'touch',
    token: 'span',
  }));
  const annotation = s.layer.createText(segments, {
    kind: 'comment',
    color: '#ff8800',
    seed: 'Note',
  });
  expect(annotation).toMatchObject({
    selectedText: 'first\nnext',
    comment: 'Note',
    anchor: { pageIndex: 0 },
  });
  const parts = s.storage.setValue.mock.calls.map(([, p], i) => ({
    ...p,
    id: `${i + 1}1R`,
    contentsObj: { str: 'Note' },
  }));
  expect(parts).toMatchObject([
    { abyssSpan: [0, 2], pageIndex: 0 },
    { abyssSpan: [1, 2], pageIndex: 1 },
  ]);
  expect(s.commands).toHaveLength(1);
  expect(s.change).toHaveBeenCalledTimes(1);
  const keys = Array.from(
    s.root.querySelectorAll('[data-abyss-markup]'),
    (n) => n.getAttribute('data-annotation-id') ?? '',
  );
  const [first = '', second = ''] = keys;
  const paths = s.root.querySelectorAll('[data-abyss-markup]');
  const [a, b] = Array.from(paths);
  if (a === undefined || b === undefined) throw new Error('Missing fragments');
  vi.spyOn(a, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, -500, 100, 20));
  vi.spyOn(b, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 200, 100, 20));
  expect(s.layer.activate(second, { kind: 'root-click' })).toBe(true);
  expect(s.layer.anchor(first)?.top).toBe(200);
  expect(s.annotation()).toEqual(annotation);
  expect(
    s.layer.update(first, { color: '#abcdef', textStyle: 'underline', comment: 'change' }),
  ).toBe(true);
  expect(s.storage.setValue.mock.calls.slice(-2).map(([, p]) => p)).toMatchObject(
    [0, 1].map((pageIndex) => ({ abyssKind: 'underline', comment: 'change', pageIndex })),
  );
  s.commands[1]?.undo();
  expect(s.root.querySelectorAll('.abyss-pdf-highlight')).toHaveLength(2);
  s.commands[0]?.undo();
  expect(s.storage.remove).toHaveBeenCalledTimes(2);
  expect(s.root.querySelectorAll('.abyss-pdf-highlight')).toHaveLength(0);
  s.layer.destroy();
  const reopened = setup();
  reopened.layer.load([parts[1]], 1);
  expect(reopened.layer.has(second)).toBe(false);
  expect(reopened.layer.missingPages(second)).toEqual([0]);
  expect(reopened.layer.continuationOf(second)).toEqual({ id: first, pageIndex: 0 });
  expect(reopened.layer.remove(second)).toBe(false);
  reopened.layer.load([parts[0]], 0);
  expect(reopened.layer.activate(second, { kind: 'root-click' })).toBe(true);
  expect(reopened.annotation()).toMatchObject({
    identity: { linkId: '11R' },
    selectedText: 'first\nnext',
  });
  expect(reopened.layer.remove(first)).toBe(true);
  expect(reopened.storage.setValue.mock.calls.map(([, p]) => p)).toMatchObject([
    { deleted: true, id: '11R' },
    { deleted: true, id: '21R' },
  ]);
  reopened.commands[0]?.undo();
  expect(reopened.layer.has(second)).toBe(true);
  reopened.layer.setTool('strikeout');
  expect(reopened.layer.selection({ ...(segments[0] as TextSelection), segments })).toBe(true);
  expect(reopened.annotation()?.type).toBe('strikeout');
  reopened.layer.destroy();
});

it('rolls back a grouped highlight when its second storage write fails', () => {
  const s = setup([], true);
  const r = { left: 10, top: 60, right: 100, bottom: 80, width: 90, height: 20 };
  const segments: TextSelection[] = [0, 1].map((pageIndex) => ({
    text: 'note',
    pageIndex,
    clientRect: r,
    clientRects: [r],
    input: 'touch',
    token: 'span',
  }));
  s.storage.setValue
    .mockImplementationOnce(() => undefined)
    .mockImplementationOnce(() => {
      throw new Error('Second fragment failed');
    });
  s.layer.setTool('underline');
  expect(s.layer.selection({ ...(segments[0] as TextSelection), segments })).toBe(true);
  expect(s.fail).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Second fragment failed' }),
  );
  expect(s.root.querySelectorAll('[data-abyss-markup]')).toHaveLength(0);
  expect(s.storage.remove).toHaveBeenCalledWith(s.storage.setValue.mock.calls[0]?.[0]);
  expect(s.change).not.toHaveBeenCalled();
  s.layer.destroy();
});

it('keeps a styled touch comment on one page free of span metadata', () => {
  const s = setup();
  const r = { left: 10, top: 60, right: 100, bottom: 80, width: 90, height: 20 };
  const part: TextSelection = {
    text: 'note',
    pageIndex: 0,
    clientRect: r,
    clientRects: [r],
    input: 'touch',
    token: 'line',
  };
  const created = s.layer.createText([part], {
    kind: 'comment',
    textStyle: 'underline',
    color: '#ffee00',
    seed: 'Note',
  });
  expect(created).toMatchObject({ type: 'underline', comment: 'Note' });
  expect(s.storage.setValue.mock.calls[0]?.[1]).not.toHaveProperty('abyssSpan');
  s.layer.destroy();
});
