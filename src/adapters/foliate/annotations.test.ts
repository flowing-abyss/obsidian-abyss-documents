import { expect, it, onTestFinished, vi } from 'vitest';
import type { AnnotationFocus, TextSelection } from '../../document-core/annotation-interaction.js';
import type { ViewportEvent } from '../../document-core/document.js';
import type { AnnotationEditorPopoverRequest } from '../../reader/annotation-editor-popover.js';
import { AnnotationInteractionController } from '../../reader/annotation-interaction-controller.js';
import { BookAnnotations, resolveMark } from './annotations.js';
import { epubFormat } from './book-format.js';
import { EpubArchive } from './epub-archive.js';
import { type EpubMark, readState, writeState } from './epub-state.js';
import { sampleBook } from './fixture.test-support.js';
import { openPublication } from './publication.js';
import { BookSave } from './save.js';

const mark: EpubMark = {
  source: 'a.xhtml',
  created: '2026-01-01T00:00:00Z',
  color: '#ffff00',
  id: '09efe36c-2222-4444-9999-fea010102333',
  start: 6,
  end: 7,
  exact: '🌙',
  prefix: 'hello ',
  suffix: ' world',
  comment: 'Note #luna [[Sky|Chart]]',
};

async function setup(marks: EpubMark[] = [], writable = true) {
  const token = { sha256: 'a', byteSize: 1, mtime: 1 };
  const sample = new EpubArchive(sampleBook('hello <b>🌙</b> world'));
  const archive = new EpubArchive(writeState(sample, null, marks));
  const book = await openPublication(archive);
  const events: ViewportEvent[] = [];
  const latest = vi.fn(async () => ({ archive, token }));
  const save = new BookSave(epubFormat, { archive, token }, latest, () => {
    annotations.refreshOrder();
  });
  const annotations = new BookAnnotations(book, save, writable, (event) => events.push(event));
  onTestFinished(() => {
    annotations.destroy();
    save.destroy();
    book.destroy();
  });
  return { annotations, save, events, latest, archive, token };
}

it('keeps stable links and Obsidian tokens in the complete list even before loading a chapter', async () => {
  const { annotations, save, events } = await setup([mark], false);
  annotations.refresh();
  expect(annotations.list()).toMatchObject([
    {
      identity: { kind: 'stable', id: mark.id },
      type: 'highlight',
      anchor: {
        kind: 'reflowable-text',
        location: { coordinateSpace: 'text', section: 0, address: `mark:${mark.id}` },
        selector: { exact: '🌙', prefix: 'hello ', suffix: ' world' },
      },
      comment: mark.comment,
      tags: ['luna'],
      links: ['Sky'],
      selectedText: '🌙',
      createdAt: '2026-01-01T00:00:00.000Z',
      capabilities: {
        comment: { available: false },
        color: { available: false },
        deletion: { available: false },
      },
    },
  ]);
  expect(events).toMatchObject([
    { type: 'annotations-updated', annotations: [{ selectedText: '🌙' }] },
  ]);
  expect(save.isDirty).toBe(false);
});

it('relocates only unique contextual matches and never rewrites the saved offset', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.textContent = 'hello 🌙 world';
  expect(resolveMark(doc, mark)?.startOffset).toBe(6);
  doc.body.textContent = '🌗 🌙 hello 🌙 world';
  const moved = resolveMark(doc, mark);
  expect(moved?.toString()).toBe('🌙');
  expect(moved?.startOffset).toBe(12);
  doc.body.textContent += ' hello 🌙 world';
  expect(resolveMark(doc, mark)).toBeNull();
  doc.body.textContent = '🌙';
  expect(resolveMark(doc, mark)).toBeNull();
  expect(mark.start).toBe(6);
});

function frameBounds(frame: HTMLIFrameElement, left: number, top: number, scale: number) {
  Object.defineProperties(frame, {
    getBoundingClientRect: { value: () => new DOMRect(left, top, 400 * scale, 500 * scale) },
    clientWidth: { value: 400 },
    clientHeight: { value: 500 },
  });
}

function chapter() {
  const outer = document.createElement('iframe');
  document.body.append(outer);
  onTestFinished(() => {
    outer.remove();
  });
  frameBounds(outer, 100, 200, 2);
  const frame = outer.contentDocument?.createElement('iframe');
  if (frame === undefined) {
    throw new Error('No frame');
  }
  outer.contentDocument?.body.append(frame);
  frameBounds(frame, 5, 10, 0.5);
  const doc = frame.contentDocument;
  const view = doc?.defaultView;
  if (doc == null || view == null) {
    throw new Error('No chapter');
  }
  const win = view;
  const p = doc.createElement('p');
  const first = doc.createTextNode('hello ');
  const bold = doc.createElement('b');
  bold.textContent = '🌙';
  const last = doc.createTextNode(' world');
  p.append(first, bold, last);
  doc.body.append(p);
  const highlights = new Map<string, Range[]>();
  class Paint extends Array<Range> {}
  Object.defineProperties(win, {
    CSS: { value: { highlights }, configurable: true },
    Highlight: { value: Paint, configurable: true },
  });
  const rects = [new DOMRect(10, 20, 30, 10), new DOMRect(45, 40, 50, 12)];
  Object.defineProperty(win.Range.prototype, 'getClientRects', { value: () => rects });
  function change() {
    doc?.dispatchEvent(new win.Event('selectionchange'));
  }
  function select() {
    const range = doc?.createRange();
    if (range === undefined) {
      throw new Error('No range');
    }
    range.setStart(first, 3);
    range.setEnd(last, 3);
    doc?.getSelection()?.removeAllRanges();
    doc?.getSelection()?.addRange(range);
    change();
  }
  function pointer(type: string, pointerType = 'mouse') {
    doc?.dispatchEvent(new win.PointerEvent(type, { pointerType }));
  }
  function click(x = 15, y = 25) {
    return doc?.dispatchEvent(
      new win.MouseEvent('click', { clientX: x, clientY: y, cancelable: true }),
    );
  }
  return { outer, frame, doc, win, highlights, change, select, pointer, click, rects };
}

function observe(annotations: BookAnnotations) {
  const selections: Array<TextSelection | null> = [];
  const focuses: Array<AnnotationFocus | null> = [];
  const stop = annotations.onSelection((selection) => selections.push(selection));
  annotations.onAnnotationFocus((focus) => focuses.push(focus));
  function latest() {
    const selection = selections[selections.length - 1];
    if (selection == null) {
      throw new Error('Missing selection');
    }
    return selection;
  }
  return { selections, focuses, latest, stop };
}

it('projects multi-node selection into the outer window and keeps its fallback only while needed', async () => {
  const { annotations, save } = await setup();
  const { outer, doc, pointer, select, click, highlights, change } = chapter();
  const { latest, selections } = observe(annotations);
  annotations.attach(doc, 0, outer);
  pointer('pointerdown');
  select();
  expect(selections).toEqual([]);
  pointer('pointerup');
  change();
  expect(click()).toBe(false);
  expect(selections).toMatchObject([
    {
      input: 'pointer',
      text: 'lo 🌙 wo',
      clientRects: [
        { left: 120, top: 240, width: 30, height: 10 },
        { left: 155, top: 260, width: 50, height: 12 },
      ],
    },
  ]);
  const { token } = latest();
  expect(annotations.retainSelection(token)).toBe(true);
  expect(highlights.size).toBe(0);
  doc.getSelection()?.removeAllRanges();
  change();
  expect(highlights.size).toBe(1);
  expect(annotations.resolveSelectionAnchor(token)).toMatchObject({ left: 155, top: 260 });
  select();
  expect(highlights.size).toBe(0);
  expect(latest().token).toBe(token);
  expect(annotations.releaseSelection('stale')).toBe(false);
  expect(annotations.releaseSelection(token)).toBe(true);
  expect(doc.getSelection()?.isCollapsed).toBe(true);
  expect(annotations.resolveSelectionAnchor(token)).toBeNull();
  expect(save.isDirty).toBe(false);
});

it('paints and repositions existing marks, focusing only clicks on text, and detaches previous chapters', async () => {
  const { annotations, save } = await setup([mark]);
  const { outer, doc, click, highlights, rects, select } = chapter();
  const { focuses, selections } = observe(annotations);
  const before = doc.body.innerHTML;
  highlights.set('search', []);
  annotations.attach(doc, 0, outer);
  expect([...highlights.values()].flat().map((range) => range.toString())).toEqual(['🌙']);
  expect(doc.body.innerHTML).toBe(before);
  expect(annotations.resolveAnnotationAnchor(mark.id)).toMatchObject({ left: 155, top: 260 });
  rects.pop();
  expect(annotations.resolveAnnotationAnchor(mark.id)).toMatchObject({ left: 120, top: 240 });
  expect(click()).toBe(false);
  expect(focuses).toMatchObject([
    { editable: true, annotations: [{ selectedText: '🌙' }], position: { x: 125, y: 245 } },
  ]);
  expect(click(95, 130)).toBe(false);
  expect(focuses[focuses.length - 1]).toBeNull();
  const other = chapter();
  annotations.attach(other.doc, 1, other.outer);
  expect(annotations.resolveAnnotationAnchor(mark.id)).toBeNull();
  expect([...highlights.keys()]).toEqual(['search']);
  expect(other.highlights.size).toBe(0);
  select();
  expect(selections.filter(Boolean)).toHaveLength(0);
  expect(click()).toBe(true);
  annotations.destroy();
  other.select();
  expect(selections.filter(Boolean)).toHaveLength(0);
  expect(save.pendingRevision).toBe(0);
});

function connect(annotations: BookAnnotations) {
  const opened: AnnotationEditorPopoverRequest[] = [];
  const controller = new AnnotationInteractionController(
    annotations,
    {
      openAnnotationEditor(request) {
        opened.push(request);
        return true;
      },
      closeAnnotationEditor: () => true,
      flushAnnotationEditor: async () => true,
      setQuickHighlightState: () => undefined,
    },
    [],
  );
  onTestFinished(() => {
    controller.destroy();
  });
  return { controller, opened };
}

it('keeps a transient selection until the user adds a comment and saves Unicode code point offsets', async () => {
  const { annotations, save, events } = await setup();
  const { doc, outer, select, change, highlights } = chapter();
  annotations.attach(doc, 0, outer);
  const { opened } = connect(annotations);
  select();
  const request = opened[0];
  if (request?.target.kind !== 'selection') {
    throw new Error('No selection editor');
  }
  expect(request.target.styles).toEqual(['highlight']);
  expect(save.isDirty).toBe(false);
  doc.getSelection()?.removeAllRanges();
  change();
  const selection = request.target.selection;
  const result = await request.onCreate({
    selection,
    color: '#123456',
    comment: 'Сон #луна [[Ночь]]',
  });
  expect(result).toMatchObject({
    selectedText: 'lo 🌙 wo',
    tags: ['луна'],
    links: ['Ночь'],
    capabilities: {
      deletion: { available: true },
      color: { available: true },
      comment: { available: true },
    },
  });
  expect(save.pendingRevision).toBe(1);
  expect(events).toHaveLength(1);
  expect(highlights.size).toBe(1);
  expect([...highlights.values()].flat()[0]?.toString()).toBe('lo 🌙 wo');
  const prepared = await save.prepare(1, new AbortController().signal);
  const stored = readState(new EpubArchive(prepared.bytes));
  expect(stored.marks).toMatchObject([
    {
      exact: 'lo 🌙 wo',
      prefix: 'hel',
      suffix: 'rld',
      start: 3,
      end: 10,
      color: '#123456',
      comment: 'Сон #луна [[Ночь]]',
      source: 'a.xhtml',
    },
  ]);
  const duplicate = await annotations.commitSelection(selection.token, {
    color: '#765432',
    kind: 'highlight',
  });
  expect(duplicate).toBe('dismissed');
  expect(save.pendingRevision).toBe(1);
});

it('creates one quick highlight and edits the same stable mark across history and sidebar actions', async () => {
  const { annotations, save } = await setup();
  const { outer, doc, pointer, select, click, highlights } = chapter();
  annotations.attach(doc, 0, outer);
  const { controller, opened } = connect(annotations);
  expect(annotations.supportedTools).toEqual(['highlight']);
  expect(controller.requestTool('highlight', '#234567')).toBe(true);
  await vi.waitFor(() => {
    expect(controller.quickHighlightArmed).toBe(true);
  });
  pointer('pointerdown', 'touch');
  select();
  pointer('pointerup', 'touch');
  await vi.waitFor(() => {
    expect(opened[0]?.target.kind).toBe('annotation');
  });
  expect(click()).toBe(false);
  expect(opened).toHaveLength(1);
  const editor = opened[0];
  if (editor?.target.kind !== 'annotation') {
    throw new Error('No quick editor');
  }
  const { annotation } = editor.target;
  const id = save.marks[0]?.id;
  if (id === undefined) {
    throw new Error('No saved mark');
  }
  expect(save.marks).toMatchObject([{ color: '#234567', comment: '' }]);
  expect(editor.stickySelection?.input).toBe('touch');
  expect(
    editor.onUpdate({ annotations: [annotation], color: '#abdcba', comment: 'New #tag' }),
  ).toBe(true);
  expect(annotations.list()).toMatchObject([{ identity: { id }, tags: ['tag'], color: '#abdcba' }]);
  const source = { kind: 'sidebar', rowId: 'row', clientPosition: { x: 50, y: 80 } } as const;
  expect(await controller.activateAnnotation(id, source)).toBe('editable');
  expect(opened[1]).toMatchObject({
    focusComment: true,
    target: { kind: 'annotation', annotation: { identity: { id }, comment: 'New #tag' } },
  });
  expect(await controller.deleteFromSidebar(id, source, annotation)).toBe(true);
  expect(annotations.list()).toEqual([]);
  expect(highlights.size).toBe(0);
  await annotations.undo();
  expect(save.marks).toMatchObject([{ id, comment: 'New #tag' }]);
  await annotations.undo();
  expect(save.marks).toMatchObject([{ id, comment: '', color: '#234567' }]);
  await annotations.redo();
  expect(highlights.size).toBe(1);
  expect(save.marks).toMatchObject([{ id, comment: 'New #tag' }]);
  const revision = save.pendingRevision;
  expect(
    annotations.updateAnnotations({ annotations: annotations.list(), comment: 'New #tag' }),
  ).toBe(true);
  expect(save.pendingRevision).toBe(revision);
  annotations.updateAnnotations({ annotations: annotations.list(), comment: 'Different' });
  await annotations.redo();
  expect(save.marks).toMatchObject([{ id, comment: 'Different' }]);
});

it('rejects stale, unsupported or cancelled requests without changing any highlights', async () => {
  const { annotations, save } = await setup([mark]);
  const { outer, doc, select } = chapter();
  annotations.attach(doc, 0, outer);
  const { latest } = observe(annotations);
  select();
  const token = latest().token;
  const abort = new AbortController();
  abort.abort();
  const action = { kind: 'highlight', color: '#123456' } as const;
  expect(await annotations.commitSelection(token, action, abort.signal)).toBe('dismissed');
  expect(await annotations.commitSelection(token, { ...action, textStyle: 'underline' })).toBe(
    'dismissed',
  );
  expect(
    await annotations.focusAnnotation(mark.id, { kind: 'root-click', signal: abort.signal }),
  ).toBe('cancelled');
  expect(await annotations.focusAnnotation('missing', { kind: 'root-click' })).toBe('cancelled');
  doc.body.textContent = 'Changed';
  expect(await annotations.commitSelection(token, action)).toBe('dismissed');
  const second = chapter();
  annotations.attach(second.doc, 1, second.outer);
  expect(await annotations.commitSelection(token, action)).toBe('dismissed');
  expect(annotations.retainSelection(token)).toBe(false);
  const list = annotations.list();
  expect(annotations.updateAnnotations({ annotations: list, textStyle: 'strikeout' })).toBe(false);
  expect(annotations.deleteAnnotations([])).toBe(false);
  expect(annotations.selectAnnotation('missing')).toBe(false);
  expect(
    annotations.updateAnnotations({ annotations: list, color: 'red;}body{display:none' }),
  ).toBe(false);
  await annotations.undo();
  expect(save.isDirty).toBe(false);
  annotations.destroy();
  expect(annotations.deleteAnnotations(list)).toBe(false);
  expect(save.isDirty).toBe(false);
});

it('allows observation but blocks all writes on a locked book', async () => {
  const { annotations, save } = await setup([mark], false);
  const { outer, doc, select } = chapter();
  annotations.attach(doc, 0, outer);
  const { latest, focuses } = observe(annotations);
  select();
  expect(
    await annotations.commitSelection(latest().token, { kind: 'highlight', color: '#abcabc' }),
  ).toBe('dismissed');
  expect(annotations.deleteAnnotations(annotations.list())).toBe(false);
  expect(
    annotations.updateAnnotations({ annotations: annotations.list(), comment: 'Denied' }),
  ).toBe(false);
  expect(await annotations.focusAnnotation(mark.id, { kind: 'root-click' })).toBe('readonly');
  expect(focuses).toMatchObject([{ editable: false, position: { x: 155, y: 272 } }]);
  expect(save.isDirty).toBe(false);
});

it('undo preserves unrelated rebased marks and refuses to replace a newer external comment', async () => {
  const other = { ...mark, id: crypto.randomUUID() };
  const { annotations, save, archive, latest, token } = await setup([mark]);
  const signal = new AbortController().signal;
  annotations.updateAnnotations({ annotations: annotations.list(), comment: 'local' });
  const prepared = await save.prepare(1, signal);
  save.commit(prepared, token);
  const external = { ...mark, comment: 'newer' };
  latest.mockResolvedValue({
    archive: new EpubArchive(writeState(archive, null, [external, other])),
    token,
  });
  const { outer, doc, select } = chapter();
  annotations.attach(doc, 0, outer);
  const { latest: selection } = observe(annotations);
  select();
  await annotations.commitSelection(selection().token, { kind: 'highlight', color: '#abcdef' });
  await save.rebase(signal);
  expect(save.marks).toHaveLength(3);
  await annotations.undo();
  expect(save.marks).toEqual([external, other]);
  await expect(annotations.undo()).rejects.toThrow();
  expect(save.marks).toEqual([external, other]);
});

it('does not highlight a repeated quote at a stale offset with different context', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.textContent = 'wrong 🌙 quote hello 🌙 world';
  expect(resolveMark(doc, mark)?.startOffset).toBe(21);
});

it('leaves unresolved marks visible in the list and reports unavailable painting without editing the book', async () => {
  const missing = { ...mark, id: crypto.randomUUID(), exact: 'absent' };
  const { annotations, save, events } = await setup([missing, mark]);
  const { doc, outer, highlights, win } = chapter();
  Object.defineProperty(win, 'CSS', { value: undefined });
  annotations.attach(doc, 0, outer);
  expect(events).toMatchObject([{ type: 'reader-error' }]);
  const [failure] = events;
  expect(failure?.type === 'reader-error' && failure.cause).toBeInstanceOf(Error);
  expect(highlights.size).toBe(0);
  expect(annotations.list()).toHaveLength(2);
  expect(await annotations.focusAnnotation(missing.id, { kind: 'root-click' })).toBe('cancelled');
  await expect(annotations.setTool('ink')).rejects.toThrow();
  expect(save.isDirty).toBe(false);
});

it('keeps links usable through a highlight and never interprets saved colors as style rules', async () => {
  const malicious = { ...mark, color: '#123456;}body{display:none' };
  const { annotations, save } = await setup([malicious]);
  const { doc, outer, win } = chapter();
  annotations.attach(doc, 0, outer);
  const link = doc.querySelector('b');
  link?.setAttribute('data-book-href', 'b.xhtml');
  const event = new win.MouseEvent('click', {
    clientX: 13,
    clientY: 22,
    cancelable: true,
    bubbles: true,
  });
  link?.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(doc.head.textContent).not.toContain('display:none');
  expect(save.isDirty).toBe(false);
});

it('drops an unretained range when cleared, and a selected token cannot be applied to different text', async () => {
  const { annotations, save } = await setup();
  const { doc, outer, pointer, change, select, win } = chapter();
  annotations.attach(doc, 0, outer);
  const { latest, selections } = observe(annotations);
  pointer('pointerdown', 'touch');
  pointer('pointercancel', 'touch');
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true }));
  select();
  const { token, input } = latest();
  expect(input).toBe('keyboard');
  doc.getSelection()?.removeAllRanges();
  expect(await annotations.commitSelection(token, { kind: 'highlight', color: '#feedab' })).toBe(
    'dismissed',
  );
  change();
  expect(selections[1]).toBeNull();
  doc.getSelection()?.selectAllChildren(doc.documentElement);
  change();
  expect(selections).toHaveLength(2);
  expect(save.isDirty).toBe(false);
});

it('retains the selected highlight indication across chapter changes until cleared', async () => {
  const { annotations, save } = await setup([mark]);
  const { doc, outer } = chapter();
  expect(annotations.selectAnnotation(mark.id)).toBe(true);
  annotations.attach(doc, 0, outer);
  const before = doc.head.textContent;
  annotations.clearAnnotationSelection();
  expect(doc.head.textContent).not.toEqual(before);
  expect(save.isDirty).toBe(false);
});

it('reuses live ranges during comment and color edits without dropping the current search overlay', async () => {
  const { annotations, save } = await setup([mark]);
  const { doc, outer, highlights } = chapter();
  annotations.attach(doc, 0, outer);
  const first = [...highlights.values()].flat()[0];
  expect(first?.toString()).toBe('🌙');
  highlights.set('search', []);
  annotations.updateAnnotations({
    annotations: annotations.list(),
    comment: 'Draft',
    color: '#abcdef',
  });
  expect([...highlights.values()].flat()[0]).toBe(first);
  expect(doc.head.textContent).toContain('#abcdef');
  expect(highlights.has('search')).toBe(true);
  expect(save.marks).toMatchObject([{ comment: 'Draft', color: '#abcdef' }]);
});

it('refuses to create a malformed quote that cuts through a surrogate pair', async () => {
  const { annotations, save } = await setup();
  const { doc, outer, change } = chapter();
  annotations.attach(doc, 0, outer);
  const { latest } = observe(annotations);
  const moon = doc.querySelector('b')?.firstChild;
  if (moon == null) {
    throw new Error('No emoji');
  }
  const range = doc.createRange();
  range.setStart(moon, 0);
  range.setEnd(moon, 1);
  doc.getSelection()?.addRange(range);
  change();
  const result = await annotations.commitSelection(latest().token, {
    kind: 'highlight',
    color: '#123456',
  });
  expect(result).toBe('dismissed');
  expect(save.isDirty).toBe(false);
});

it('uses saved code point offsets to disambiguate identical passages', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.textContent = 'hello 🌙 world hello 🌙 world';
  expect(resolveMark(doc, { ...mark, start: 20, end: 21 })?.startOffset).toBe(21);
});

it('restores overlapping marks in their original paint and hit order after undo', async () => {
  const other = { ...mark, id: crypto.randomUUID(), color: '#123456' };
  const { annotations, save } = await setup([mark, other]);
  const { doc, outer, highlights } = chapter();
  annotations.attach(doc, 0, outer);
  const order = [...highlights.keys()];
  expect(annotations.deleteAnnotations(annotations.list().slice(0, 1))).toBe(true);
  await annotations.undo();
  expect(save.marks).toEqual([mark, other]);
  expect([...highlights.keys()]).toEqual(order);
  await annotations.redo();
  expect(save.marks).toEqual([other]);
});

it('restores a deleted highlight before its neighbour after an earlier mark is removed remotely', async () => {
  const second = { ...mark, id: crypto.randomUUID(), color: '#123456' };
  const last = { ...mark, id: crypto.randomUUID(), color: '#654321' };
  const { annotations, save, archive, latest, token } = await setup([mark, second, last]);
  annotations.deleteAnnotations(annotations.list().slice(1, 2));
  latest.mockResolvedValue({
    archive: new EpubArchive(writeState(archive, null, [second, last])),
    token,
  });
  await save.rebase(new AbortController().signal);
  expect(save.marks).toEqual([last]);
  await annotations.undo();
  expect(save.marks).toEqual([second, last]);
});

it('rejects a stale batch atomically and ignores publications after disposal', async () => {
  const other = { ...mark, id: crypto.randomUUID() };
  const { annotations, save, events } = await setup([mark, other]);
  const all = annotations.list();
  expect(annotations.deleteAnnotations(all.slice(1))).toBe(true);
  expect(annotations.updateAnnotations({ annotations: all, comment: 'stale' })).toBe(false);
  expect(save.marks).toEqual([mark]);
  expect(save.pendingRevision).toBe(1);
  annotations.destroy();
  const { doc, outer, highlights } = chapter();
  annotations.attach(doc, 0, outer);
  annotations.refresh();
  expect(highlights.size).toBe(0);
  expect(events).toHaveLength(1);
});

it('publishes the adjustable Android range on native long press, not on a scroll cancellation', async () => {
  const { annotations } = await setup();
  const { doc, win, outer, pointer, select } = chapter();
  const { selections } = observe(annotations);
  annotations.attach(doc, 0, outer);
  pointer('pointerdown', 'touch');
  pointer('pointercancel', 'touch');
  expect(selections).toEqual([]);
  pointer('pointerdown', 'touch');
  select();
  doc.dispatchEvent(new win.MouseEvent('contextmenu', { cancelable: true }));
  pointer('pointercancel', 'touch');
  expect(selections).toMatchObject([{ text: 'lo 🌙 wo', input: 'touch', adjustable: true }]);
});

it('tracks pen strokes in either direction without moving the page or committing cancelled strokes', async () => {
  const { annotations } = await setup();
  const { doc, win, outer, change } = chapter();
  const first = doc.querySelector('p')?.firstChild;
  if (first == null) throw new Error('Missing text');
  const { selections } = observe(annotations);
  annotations.attach(doc, 0, outer);
  Object.defineProperty(doc, 'caretPositionFromPoint', {
    value: (x: number) => ({ offsetNode: first, offset: x / 10 }),
  });
  function pen(type: string, x: number) {
    first?.parentElement?.dispatchEvent(
      new win.PointerEvent(type, {
        bubbles: true,
        pointerType: 'pen',
        pointerId: 6,
        clientX: x,
        button: 0,
      }),
    );
  }
  pen('pointerdown', 10);
  pen('pointermove', 40);
  change();
  expect(doc.getSelection()?.toString()).toBe('ell');
  expect(selections).toEqual([]);
  const touch = () =>
    doc.dispatchEvent(new win.Event('touchmove', { bubbles: true, cancelable: true }));
  expect(touch()).toBe(false);
  pen('pointercancel', 40);
  change();
  expect(doc.getSelection()?.toString()).toBe('');
  expect(selections).toEqual([]);
  expect(touch()).toBe(true);
  pen('pointerdown', 50);
  pen('pointermove', 10);
  pen('pointerup', 0);
  change();
  expect(selections).toMatchObject([{ input: 'pointer', text: 'hello' }]);
});

it('keeps contacts independent and supports older WebViews without a caret position API', async () => {
  const { annotations } = await setup();
  const { doc, win, outer } = chapter();
  const first = doc.querySelector('p')?.firstChild;
  if (first == null) throw new Error('Missing text');
  const { selections } = observe(annotations);
  annotations.attach(doc, 0, outer);
  Object.defineProperties(doc, {
    caretPositionFromPoint: { value: undefined },
    caretRangeFromPoint: {
      value: (x: number) => {
        if (x > 50) return null;
        const range = doc.createRange();
        range.setStart(first, Math.floor(x / 10));
        return range;
      },
    },
  });
  const contact = (type: string, x: number, id = 2) =>
    doc.dispatchEvent(
      new win.PointerEvent(type, {
        cancelable: true,
        pointerType: id === 2 ? 'pen' : 'touch',
        pointerId: id,
        clientX: x,
        button: 0,
      }),
    );
  expect(contact('pointerdown', 60)).toBe(true);
  contact('pointerup', 60);
  expect(contact('pointerdown', 10)).toBe(false);
  contact('pointermove', 12);
  contact('pointercancel', 12);
  expect(selections).toEqual([]);
  contact('pointerdown', 10);
  contact('pointerdown', 30, 3);
  contact('pointermove', 50, 3);
  contact('pointermove', 60);
  contact('pointerup', 50, 3);
  expect(selections).toEqual([]);
  contact('pointerup', 40);
  expect(selections).toMatchObject([{ input: 'pointer', text: 'ell' }]);
});

it('keeps the native copy menu available when the chapter cannot be annotated', async () => {
  const { annotations } = await setup([], false);
  const { doc, win, outer, pointer, select } = chapter();
  annotations.attach(doc, 0, outer);
  pointer('pointerdown', 'touch');
  select();
  expect(doc.dispatchEvent(new win.MouseEvent('contextmenu', { cancelable: true }))).toBe(true);
});

it('dismisses the unchanged Android selection even when the native range outlives pointerup', async () => {
  const { annotations } = await setup([mark]);
  const { doc, outer, pointer, select, click, highlights, change } = chapter();
  annotations.attach(doc, 0, outer);
  const { latest, focuses } = observe(annotations);
  let token = '';
  annotations.onAnnotationFocus((focus) => {
    if (focus === null) annotations.releaseSelection(token);
  });
  for (const x of [180, 15]) {
    pointer('pointerdown', 'touch');
    select();
    pointer('pointercancel', 'touch');
    token = latest().token;
    annotations.retainSelection(token);
    pointer('pointerdown', 'touch');
    pointer('pointerup', 'touch');
    expect(click(x, 25)).toBe(false);
    doc.getSelection()?.removeAllRanges();
    change();
    expect(highlights.has('abyss-selection')).toBe(false);
  }
  expect(focuses).toMatchObject([null, null, { editable: true, focusComment: false }]);
  expect(click(180, 25)).toBe(false);
  expect(click(180, 25)).toBe(true);
});

it('dismisses a retained translation in a read-only book before the next page tap', async () => {
  const { annotations } = await setup([], false);
  const { doc, outer, select, change, click } = chapter();
  annotations.attach(doc, 0, outer);
  let token = '';
  annotations.onSelection((value) => {
    if (value === null) annotations.releaseSelection(token);
    else {
      token = value.token;
      annotations.retainSelection(token);
    }
  });
  select();
  doc.getSelection()?.removeAllRanges();
  change();
  expect(click(200, 20)).toBe(false);
  expect(annotations.interacting).toBe(false);
  expect(click(200, 20)).toBe(true);
  select();
  annotations.dismissEditor();
  expect(annotations.interacting).toBe(false);
});

it('prefers a direct touch over the extended touch area of a neighbouring highlight', async () => {
  const adjacent = {
    ...mark,
    id: 'a46f6c4a-b8a7-45e3-9c4a-0b825ae5f090',
    start: 8,
    end: 13,
    exact: 'world',
    prefix: 'hello 🌙 ',
    suffix: '',
  };
  const { annotations } = await setup([mark, adjacent]);
  const { doc, outer, pointer, click, highlights } = chapter();
  const { focuses } = observe(annotations);
  annotations.attach(doc, 0, outer);
  const other = highlights.get(`abyss-${adjacent.id}`)?.[0];
  if (other === undefined) throw new Error('Missing second highlight');
  Object.defineProperty(other, 'getClientRects', { value: () => [new DOMRect(41, 20, 20, 10)] });
  pointer('pointerdown', 'touch');
  pointer('pointerup', 'touch');
  click(39, 25);
  expect(focuses[0]?.annotations[0]?.selectedText).toBe('🌙');
});

it('does not replace the highlight stylesheet on idle scroll dismissals', async () => {
  const { annotations } = await setup([mark]);
  const { doc, outer } = chapter();
  annotations.attach(doc, 0, outer);
  const style = doc.head.querySelector('style');
  const initial = style?.firstChild;
  expect(initial).toBeTruthy();
  annotations.dismissEditor();
  expect(style?.firstChild).toBe(initial);
  annotations.selectAnnotation(mark.id);
  expect(style?.textContent).toContain('underline');
  annotations.dismissEditor();
  expect(style?.textContent).not.toContain('underline');
  const cleared = style?.firstChild;
  annotations.dismissEditor();
  expect(style?.firstChild).toBe(cleared);
});

it('paints and selects the topmost overlapping local highlight after a rebase', async () => {
  const { annotations, save, archive, latest, token } = await setup();
  const { outer, doc, click, highlights } = chapter();
  const { focuses } = observe(annotations);
  save.edit([mark]);
  annotations.attach(doc, 0, outer);
  const remote = { ...mark, id: crypto.randomUUID(), color: '#123456' };
  latest.mockResolvedValue({
    archive: new EpubArchive(writeState(archive, null, [remote])),
    token,
  });
  await save.rebase(new AbortController().signal);
  expect(save.marks).toEqual([remote, mark]);
  expect([...highlights.keys()]).toEqual([`abyss-${remote.id}`, `abyss-${mark.id}`]);
  click();
  expect(focuses[0]?.annotations[0]?.color).toBe(mark.color);
});
