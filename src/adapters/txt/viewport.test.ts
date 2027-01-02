import { redo, undo } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ViewportEvent } from '../../document-core/document.js';
import { TxtViewport } from './viewport.js';

async function setup(text = 'a\r\nb\nc') {
  const rect = () => new DOMRect(10, 15, 35, 18);
  Object.defineProperties(Range.prototype, {
    getBoundingClientRect: { value: rect, configurable: true },
    getClientRects: { value: () => [rect()], configurable: true },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    Reflect.deleteProperty(Range.prototype, 'getClientRects');
  });
  const host = document.body.createDiv();
  const snapshots: Array<() => string> = [];
  const events: ViewportEvent[] = [];
  const view = new TxtViewport(text, (snapshot) => snapshots.push(snapshot));
  view.onEvent((event) => events.push(event));
  onTestFinished(async () => {
    await view.destroy();
    host.remove();
  });
  await view.mount(host);
  const surface = host.querySelector<HTMLElement>('.abyss-txt');
  expect(surface).toBeTruthy();
  const editor = surface === null ? null : EditorView.findFromDOM(surface);
  if (editor === null) throw new Error('Missing editor');
  const { scrollDOM, contentDOM } = editor;
  return { view, host, editor, snapshots, events, scrollDOM, contentDOM };
}

it('opens literal text without taking focus and keeps a revision and history across read mode', async () => {
  const { view, editor, snapshots, contentDOM, scrollDOM } = await setup();
  expect(scrollDOM.hasAttribute('data-document-viewport')).toBe(true);
  expect(document.activeElement).not.toBe(contentDOM);
  expect(view.textEditor.editing).toBe(true);
  expect(editor.state.readOnly).toBe(false);
  expect(snapshots).toHaveLength(0);
  editor.dispatch({
    changes: { from: 3, to: 4, insert: '!\n<em>🌙' },
    selection: { anchor: 2, head: 3 },
  });
  expect(contentDOM.querySelector('em')).toBeNull();
  view.textEditor.setEditing(false);
  expect(editor.state.readOnly).toBe(true);
  expect(contentDOM.getAttribute('contenteditable')).toBe('false');
  expect(undo(editor)).toBe(false);
  view.textEditor.setEditing(true);
  expect(
    editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to),
  ).toBe('b');
  expect(undo(editor)).toBe(true);
  expect(redo(editor)).toBe(true);
  expect(snapshots.map((read) => read())).toEqual([
    'a\r\nb!\r\n<em>🌙c',
    'a\r\nb\nc',
    'a\r\nb!\r\n<em>🌙c',
  ]);
});

it('blocks binary text, unpaired surrogates and edits splitting an emoji', async () => {
  const { editor, snapshots } = await setup('🌙');
  for (const insert of ['a\0', '\uDFFF', '\uD800'])
    editor.dispatch({ changes: { from: 0, insert } });
  editor.dispatch({ changes: { from: 1, to: 2 } });
  expect(snapshots).toHaveLength(0);
});

it('starts on mobile without a keyboard and flushes composition before leaving', async () => {
  document.body.addClass('is-mobile');
  onTestFinished(() => {
    document.body.removeClass('is-mobile');
  });
  const { view, editor, snapshots, contentDOM } = await setup('');
  expect(view.textEditor.editing).toBe(false);
  view.textEditor.setEditing(true);
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(view.textEditor.composing).toBe(true);
  editor.dispatch({ changes: { from: 0, insert: '字' }, userEvent: 'input.type.compose' });
  expect(snapshots).toHaveLength(0);
  view.textEditor.flush();
  expect(view.textEditor.composing).toBe(false);
  expect(snapshots.map((read) => read())).toEqual(['字']);
});

it('previews literal search results without moving selection and updates them on input', async () => {
  const { view, editor, events, scrollDOM, contentDOM } = await setup('[a]\n[A]');
  scrollDOM.scrollTop = 42;
  view.search('[a]');
  const results = events.find((e) => e.type === 'search-results')?.results;
  expect(results?.hits).toHaveLength(2);
  expect(scrollDOM.scrollTop).toBe(42);
  const hit = results?.hits[1];
  if (hit === undefined) throw new Error();
  await view.selectSearchHit(hit, '[a]');
  expect(editor.state.selection.main.empty).toBe(true);
  expect(contentDOM.querySelector('.abyss-txt-current')?.textContent).toBe('[A]');
  editor.dispatch({ changes: { from: 0, to: 3 } });
  await vi.waitFor(() => {
    expect(events.filter((e) => e.type === 'search-results').pop()?.results.hits).toHaveLength(1);
  });
});

it('refreshes a hidden search only on reopen and distinguishes exactly 2000 hits from more', async () => {
  const { view, editor, events } = await setup('a '.repeat(2001));
  view.search('a');
  const results = () => events.filter((e) => e.type === 'search-results').map((e) => e.results);
  expect(results()[0]?.complete).toBe(false);
  expect(results()[0]?.hits).toHaveLength(2000);
  editor.dispatch({ changes: { from: 0, to: 2 } });
  view.setSearchVisible(false);
  await new Promise((resolve) => window.setTimeout(resolve, 210));
  expect(results()).toHaveLength(1);
  view.setSearchVisible(true);
  expect(results()[1]?.hits).toHaveLength(2000);
  expect(results()[1]?.complete).toBe(true);
});

it('measures reading progress and jumps and turns relative to scrollable height', async () => {
  const { view, scrollDOM, events } = await setup();
  Object.defineProperties(scrollDOM, {
    scrollHeight: { value: 600 },
    clientHeight: { value: 200 },
  });
  await view.goToFraction(0.5);
  expect(scrollDOM.scrollTop).toBe(200);
  await vi.waitFor(() => {
    expect(events).toContainEqual({ type: 'reading-progress', fraction: 0.5, chapter: '' });
  });
  await view.turn(1);
  expect(scrollDOM.scrollTop).toBeGreaterThan(300);
  expect(scrollDOM.scrollTop).toBeLessThan(400);
  view.stepScale(1);
  expect(events).toContainEqual({ type: 'scale-change', scale: 1.1 });
});

it('handles simultaneous edits and preserves CRs, mixed terminators and trailing blanks through undo', async () => {
  const { editor, snapshots } = await setup('a\nb\rc\r\nd\re  ');
  editor.dispatch({
    changes: [
      { from: 0, insert: '🗂\r\n' },
      { from: 3, to: 6, insert: ' ' },
      { from: 11, insert: '\n' },
    ],
  });
  undo(editor);
  redo(editor);
  expect(snapshots.map((read) => read())).toEqual([
    '🗂\ra\nb d\re  \r',
    'a\nb\rc\r\nd\re  ',
    '🗂\ra\nb d\re  \r',
  ]);
});

it('treats Enter literally and keeps undo local while leaving reader shortcuts free', async () => {
  const { view, editor, contentDOM, snapshots } = await setup('  book   ');
  view.focus();
  editor.dispatch({ selection: { anchor: 6 } });
  const press = (key: string, ctrlKey = false) => {
    const event = new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true });
    contentDOM.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(press('Enter')).toBe(true);
  expect(snapshots[0]?.()).toBe('  book\n   ');
  expect(press('z', true)).toBe(true);
  expect(snapshots[1]?.()).toBe('  book   ');
  expect(press('s', true)).toBe(false);
  expect(press('f', true)).toBe(false);
});

it('captures unobserved DOM changes on synchronous flush and suppresses duplicate composition ends', async () => {
  const { editor, contentDOM, snapshots, view } = await setup('中');
  view.focus();
  editor.dispatch({ selection: { anchor: 1 } });
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  const text = contentDOM.querySelector('.cm-line')?.firstChild;
  if (text == null) throw new Error('Empty line');
  text.nodeValue = '中文';
  view.textEditor.flush();
  contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  expect(snapshots.map((read) => read())).toEqual(['中文']);
});

it('defers successive preedit transactions and publishes one revision on composition end', async () => {
  const { editor, contentDOM, snapshots } = await setup('');
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  editor.dispatch({ changes: { from: 0, insert: 'に' } });
  editor.dispatch({ changes: { from: 0, to: 1, insert: '日' } });
  expect(snapshots).toHaveLength(0);
  contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  expect(snapshots.map((read) => read())).toEqual(['日']);
});

it('drops stale matches without selecting, scrolling or reporting a text selection', async () => {
  const { view, editor, contentDOM, events } = await setup('ёж\r\n🐈');
  const onSelection = vi.fn();
  const off = view.selectionObserver.onSelection(onSelection);
  view.search('ЁЖ  🐈');
  const hit = events.find((e) => e.type === 'search-results')?.results.hits[0];
  expect(hit?.preview).toBe('ёж 🐈');
  if (hit === undefined) throw new Error('Missing result');
  await view.selectSearchHit(hit, 'missing');
  await view.selectSearchHit({ ...hit, id: 'bad' }, 'ЁЖ  🐈');
  view.search(' ');
  await view.selectSearchHit(hit, 'ЁЖ  🐈');
  expect(contentDOM.querySelector('.abyss-txt-match')).toBeNull();
  editor.dispatch({ selection: { anchor: 0, head: 2 } });
  expect(onSelection).not.toHaveBeenCalled();
  off();
});

it('does not expose automatic, incomplete or cancelled selections, and clears on typing', async () => {
  const { view, contentDOM, editor } = await setup('book keeper');
  const onSelection = vi.fn();
  view.selectionObserver.onSelection(onSelection);
  contentDOM.dispatchEvent(
    new PointerEvent('pointerdown', { isPrimary: true, pointerType: 'pen' }),
  );
  selectText(contentDOM, 0, 4);
  expect(onSelection).not.toHaveBeenCalled();
  document.dispatchEvent(new PointerEvent('pointerup'));
  await vi.waitFor(() => {
    expect(onSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: 'pointer', text: 'book' }),
    );
  });
  contentDOM.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'v' }));
  expect(onSelection).toHaveBeenLastCalledWith(null);
  contentDOM.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }));
  selectText(contentDOM, 0, 5);
  document.dispatchEvent(new PointerEvent('pointercancel'));
  document.dispatchEvent(new PointerEvent('pointerup'));
  editor.dispatch({ changes: { from: 0, insert: 'z' }, selection: { anchor: 1, head: 3 } });
  document.dispatchEvent(new Event('selectionchange'));
  await new Promise((resolve) => window.setTimeout(resolve, 110));
  expect(onSelection).toHaveBeenCalledTimes(2);
});

function selectText(host: HTMLElement, from: number, to: number): void {
  const node = host.querySelector('.cm-line')?.firstChild;
  if (node == null) throw new Error('Missing text');
  host.doc.getSelection()?.setBaseAndExtent(node, from, node, to);
}

it('reports deliberate touch and keyboard selections and dismisses on blur or range changes', async () => {
  const { view, contentDOM } = await setup('book keeper');
  const onSelection = vi.fn();
  view.selectionObserver.onSelection(onSelection);
  view.textEditor.setEditing(false);
  contentDOM.dispatchEvent(
    new PointerEvent('pointerdown', { isPrimary: true, pointerType: 'touch' }),
  );
  selectText(contentDOM, 5, 11);
  document.dispatchEvent(new PointerEvent('pointerup'));
  await vi.waitFor(() => {
    expect(onSelection).toHaveBeenCalledWith(
      expect.objectContaining({ input: 'touch', text: 'keeper' }),
    );
  });
  document.dispatchEvent(new Event('selectionchange'));
  expect(onSelection).toHaveBeenLastCalledWith(null);
  contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
  contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true }));
  selectText(contentDOM, 0, 1);
  contentDOM.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }));
  await vi.waitFor(() => {
    expect(onSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: 'keyboard', text: 'b' }),
    );
  });
  window.dispatchEvent(new Event('blur'));
  expect(onSelection).toHaveBeenLastCalledWith(null);
});

it('does not translate whitespace, a caret or a composition', async () => {
  const { view, contentDOM } = await setup('book keeper');
  const onSelection = vi.fn();
  view.selectionObserver.onSelection(onSelection);
  for (const end of [4, 5, 9]) {
    contentDOM.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }));
    selectText(contentDOM, 4, end);
    document.dispatchEvent(new PointerEvent('pointerup'));
    if (end === 9) contentDOM.dispatchEvent(new CompositionEvent('compositionstart'));
    await new Promise((resolve) => window.setTimeout(resolve, 110));
  }
  expect(onSelection).not.toHaveBeenCalled();
});

it('keeps focus and resume anchors local and preserves reading position across a toggle', async () => {
  const { view, editor, scrollDOM, contentDOM } = await setup('book\nkeeper');
  expect(view.resumeLocation).toEqual({ coordinateSpace: 'text', section: 0, address: '0' });
  view.textEditor.setEditing(false);
  view.focus();
  expect(document.activeElement).toBe(scrollDOM);
  vi.spyOn(editor, 'posAtCoords').mockReturnValue(5);
  scrollDOM.scrollTop = 100;
  view.textEditor.setEditing(true);
  expect(document.activeElement).toBe(scrollDOM);
  view.focus();
  expect(editor.state.selection.main.anchor).toBe(5);
  expect(document.activeElement).toBe(contentDOM);
  expect(scrollDOM.scrollTop).toBe(100);
  expect(view.resumeLocation?.address).toBe('5');
  view.stepScale(1);
  expect(editor.dom.style.getPropertyValue('--abyss-txt-scale')).toBe('1.1');
  view.setScale('page-fit');
  expect(editor.dom.style.getPropertyValue('--abyss-txt-scale')).toBe('1');
  await view.goTo({ coordinateSpace: 'text', section: 0, address: '5000' });
  await view.goTo({ coordinateSpace: 'text', section: 0, address: 'x' });
  await view.goTo({ pageIndex: 0 });
  expect(editor.state.selection.main.anchor).toBe(5);
});

it('reports short document progress on input and snaps within one pixel at the bottom', async () => {
  const { view, editor, scrollDOM, events } = await setup('');
  const fractions = () =>
    events.filter((event) => event.type === 'reading-progress').map((event) => event.fraction);
  await vi.waitFor(() => {
    expect(fractions().pop()).toBe(0);
  });
  editor.dispatch({ changes: { from: 0, insert: 'x' } });
  await vi.waitFor(() => {
    expect(fractions().pop()).toBe(1);
  });
  Object.defineProperties(scrollDOM, {
    scrollHeight: { value: 300 },
    clientHeight: { value: 200 },
  });
  await view.goToFraction(-1);
  await vi.waitFor(() => {
    expect(fractions().pop()).toBe(0);
  });
  scrollDOM.scrollTop = 99.5;
  scrollDOM.dispatchEvent(new Event('scroll'));
  await vi.waitFor(() => {
    expect(fractions().pop()).toBe(1);
  });
});

it('applies reading colors and removes the editor, search refresh and change listeners', async () => {
  const { view, editor, host, events } = await setup();
  const changed = vi.fn();
  const off = view.onEvent(changed);
  view.setReadingColors({
    foreground: '#334455',
    background: '#fafafa',
    brightness: 1,
    contrast: 1,
    imageDim: 0,
  });
  expect(editor.dom.style.getPropertyValue('--abyss-txt-ink')).toBe('#334455');
  view.setReadingColors({ pageColors: null, brightness: 1, contrast: 1, imageDim: 0 });
  expect(editor.dom.style.getPropertyValue('--abyss-txt-paper')).toBe('var(--background-primary)');
  off();
  view.search('a');
  editor.dispatch({ changes: { from: 0, insert: 'a' } });
  await view.destroy();
  await new Promise((resolve) => window.setTimeout(resolve, 210));
  expect(view.resumeLocation).toBeNull();
  expect(host.querySelector('.abyss-txt')).toBeNull();
  expect(events.filter((event) => event.type === 'search-results')).toHaveLength(1);
  expect(changed).not.toHaveBeenCalled();
});

it('leaves mixed endings intact when pasting the existing text over itself', async () => {
  const { editor, snapshots } = await setup('a\nb\r\nc');
  editor.dispatch({ changes: { from: 0, to: 5, insert: 'a\nb\nc' }, selection: { anchor: 5 } });
  expect(snapshots).toHaveLength(0);
  editor.dispatch({ changes: { from: 5, insert: '.' } });
  expect(snapshots[0]?.()).toBe('a\nb\r\nc.');
});

it('does not send an IME candidate range for translation', async () => {
  const { view, contentDOM } = await setup('word');
  const onSelection = vi.fn();
  view.selectionObserver.onSelection(onSelection);
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart'));
  contentDOM.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, isComposing: true }),
  );
  selectText(contentDOM, 0, 4);
  contentDOM.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', isComposing: true }));
  await new Promise((resolve) => window.setTimeout(resolve, 110));
  expect(onSelection).not.toHaveBeenCalled();
});

it.each([false, true])(
  'keeps read mode immutable through history shortcuts and native history (redo=%s)',
  async (undone) => {
    const { view, editor, contentDOM, snapshots } = await setup('word');
    editor.dispatch({ changes: { from: 4, insert: 's' } });
    if (undone) undo(editor);
    view.textEditor.setEditing(false);
    contentDOM.focus();
    const expected = undone ? 'word' : 'words';
    contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'u',
        ctrlKey: !undone,
        altKey: undone,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(editor.state.sliceDoc()).toBe(expected);
    contentDOM.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: undone ? 'historyRedo' : 'historyUndo',
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(editor.state.sliceDoc()).toBe(expected);
    editor.dispatch({ changes: { from: 0, insert: 'x' }, filter: false });
    expect(editor.state.sliceDoc()).toBe(expected);
    expect(snapshots).toHaveLength(undone ? 2 : 1);
    view.textEditor.setEditing(true);
    if (undone) expect(redo(editor)).toBe(true);
    else expect(undo(editor)).toBe(true);
    expect(editor.state.sliceDoc()).toBe(undone ? 'words' : 'word');
  },
);

it.each([
  { source: 'a\rb\nc', changes: { from: 2, to: 3 }, written: 'a\r\r\nc', logical: 'a\n\nc' },
  {
    source: 'a\rb\nc\nd',
    changes: { from: 2, insert: '\n' },
    written: 'a\r\r\nb\nc\nd',
    logical: 'a\n\nb\nc\nd',
  },
])(
  'keeps independent CR and LF when they become adjacent (%#)',
  async ({ source, changes, written, logical }) => {
    const { editor, snapshots } = await setup(source);
    editor.dispatch({ changes });
    expect(editor.state.sliceDoc()).toBe(logical);
    undo(editor);
    redo(editor);
    const saves = snapshots.map((read) => read());
    expect(saves).toEqual([written, source, written]);
    expect(saves.map((doc) => EditorState.create({ doc }).sliceDoc())).toEqual([
      logical,
      source.replace(/\r/gu, '\n'),
      logical,
    ]);
  },
);

it.each(['touch', 'pen'])(
  'follows native Android %s handles across long-press cancellation and suspends on input',
  async (pointerType) => {
    const { view, contentDOM, editor } = await setup('word choice');
    const onSelection = vi.fn();
    view.selectionObserver.onSelection(onSelection);
    view.textEditor.setEditing(false);
    contentDOM.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true, pointerType }));
    if (pointerType === 'touch')
      contentDOM.dispatchEvent(
        Object.assign(new Event('touchstart', { bubbles: true }), { targetTouches: [] }),
      );
    selectText(contentDOM, 0, 4);
    contentDOM.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    contentDOM.dispatchEvent(new PointerEvent('pointercancel', { pointerType, bubbles: true }));
    if (pointerType === 'touch')
      contentDOM.dispatchEvent(new Event('touchcancel', { bubbles: true }));
    await vi.waitFor(() => {
      expect(onSelection).toHaveBeenLastCalledWith(
        expect.objectContaining({ input: 'touch', text: 'word', adjustable: true }),
      );
    });
    selectText(contentDOM, 0, 7);
    document.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).toHaveBeenLastCalledWith(null);
    selectText(contentDOM, 0, 11);
    document.dispatchEvent(new Event('selectionchange'));
    await vi.waitFor(() => {
      expect(onSelection).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: 'word choice', adjustable: true }),
      );
    });
    expect(onSelection).toHaveBeenCalledTimes(3);
    view.textEditor.setEditing(true);
    editor.dispatch({ changes: { from: 0, insert: 'x' }, selection: { anchor: 0, head: 2 } });
    selectText(contentDOM, 0, 2);
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise((resolve) => window.setTimeout(resolve, 110));
    expect(onSelection).toHaveBeenLastCalledWith(null);
    expect(onSelection).toHaveBeenCalledTimes(4);
  },
);

it.each(['tap', 'scroll'])('does not republish a stale selection on %s', async (gesture) => {
  const { view, contentDOM } = await setup('word choice');
  const onSelection = vi.fn();
  view.selectionObserver.onSelection(onSelection);
  view.textEditor.setEditing(false);
  selectText(contentDOM, 0, 4);
  contentDOM.dispatchEvent(
    new PointerEvent('pointerdown', { isPrimary: true, pointerType: 'touch' }),
  );
  if (gesture === 'scroll') {
    selectText(contentDOM, 0, 6);
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch' }));
    contentDOM.dispatchEvent(new Event('touchend', { bubbles: true }));
  }
  document.dispatchEvent(new PointerEvent('pointerup'));
  document.dispatchEvent(new Event('selectionchange'));
  await new Promise((resolve) => window.setTimeout(resolve, 110));
  expect(onSelection).not.toHaveBeenCalled();
});

it.each([
  { button: 2, isPrimary: true },
  { button: 0, isPrimary: false },
])('ignores a secondary button or pointer (%#)', async (options) => {
  const { view, contentDOM } = await setup('word choice');
  const onSelection = vi.fn();
  view.selectionObserver.onSelection(onSelection);
  selectText(contentDOM, 0, 4);
  contentDOM.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', ...options }));
  if (options.button === 0) selectText(contentDOM, 0, 11);
  document.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', ...options }));
  await new Promise((resolve) => window.setTimeout(resolve, 110));
  expect(onSelection).not.toHaveBeenCalled();
});

it('clears matches and reports an oversized search without throwing', async () => {
  const { view, events, contentDOM } = await setup('SYNTHETIC.'.repeat(4100));
  view.search('SYNTHETIC.');
  expect(contentDOM.querySelector('.abyss-txt-match')).not.toBeNull();
  const query = 'SYNTHETIC.'.repeat(4000);
  view.search(query);
  expect(events.pop()).toEqual({
    type: 'search-results',
    results: { query, hits: [], complete: true, failed: true },
  });
  expect(contentDOM.querySelector('.abyss-txt-match')).toBeNull();
});

it('starts editing in the visible text after reading back toward the beginning', async () => {
  const { view, editor, scrollDOM } = await setup('word\nchapter\nend');
  editor.dispatch({ selection: { anchor: 16 } });
  view.textEditor.setEditing(false);
  scrollDOM.scrollTop = 0;
  Object.defineProperty(scrollDOM, 'clientHeight', { value: 120 });
  vi.spyOn(editor, 'posAtCoords').mockReturnValue(11);
  view.textEditor.setEditing(true);
  view.focus();
  expect(editor.state.selection.main.anchor).toBe(0);
  expect(scrollDOM.scrollTop).toBe(0);
});

it('does not save a temporary deletion when composition replaces multiple lines', async () => {
  const { editor, snapshots, contentDOM } = await setup('hello\nworld');
  editor.focus();
  editor.dispatch({ selection: { anchor: 0, head: 11 } });
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(snapshots).toHaveLength(0);
  editor.dispatch(editor.state.replaceSelection('日'));
  contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  expect(snapshots.map((read) => read())).toEqual(['日']);
});

it('drains the final composition DOM mutation before publishing a revision', async () => {
  const { editor, snapshots, contentDOM } = await setup('hello\nworld');
  editor.focus();
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  editor.dispatch({ changes: { from: 0, insert: 'に' } });
  const first = contentDOM.querySelector('.cm-line')?.firstChild;
  if (first == null) throw new Error('Missing line');
  first.nodeValue = '日hello';
  contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  await Promise.resolve();
  expect(snapshots.map((read) => read())).toEqual(['日hello\nworld']);
});

it('highlights a passage across CRLF and emoji without editing or selecting it', async () => {
  const { view, editor, contentDOM, snapshots } = await setup('night\r\n🧭 again night!');
  const passage = {
    section: 0,
    source: 'body',
    exact: 'night',
    prefix: '🧭 again ',
    suffix: '!',
    start: 0,
    end: 5,
    kind: 'literal',
    version: '1',
    heading: 'Night',
  } as const;
  const hit = { id: 'doc', matchIndex: 1, preview: 'night', previewMatches: [], passage };
  await view.selectSearchHit(hit, '');
  expect(contentDOM.querySelector('.abyss-txt-current')?.textContent).toBe('night');
  expect(contentDOM.querySelector('.cm-line:last-child .abyss-txt-current')).not.toBeNull();
  expect(editor.state.selection.main.empty).toBe(true);
  expect(snapshots).toHaveLength(0);
  await expect(
    view.selectSearchHit({ ...hit, passage: { ...passage, exact: 'absent' } }, ''),
  ).rejects.toThrow();
  expect(contentDOM.querySelector('.abyss-txt-current')).toBeNull();
  await expect(
    view.selectSearchHit({ ...hit, passage: { ...passage, source: 'other' } }, ''),
  ).rejects.toThrow();
});

it('restores native decorations after an external passage cue expires', async () => {
  const { view, contentDOM } = await setup('night again night!');
  view.search('again');
  const passage = {
    section: 0,
    source: 'body',
    exact: 'night',
    prefix: 'again ',
    suffix: '!',
    start: 0,
    end: 5,
    kind: 'literal',
    version: '1',
    heading: 'Night',
  } as const;
  const hit = { id: 'doc', matchIndex: 1, preview: 'night', previewMatches: [], passage };
  vi.useFakeTimers();
  try {
    await view.selectSearchHit(hit, '');
    expect(contentDOM.querySelector('.abyss-txt-current')?.textContent).toBe('night');
    vi.advanceTimersByTime(5100);
    expect(contentDOM.querySelector('.abyss-txt-current')).toBeNull();
    expect(contentDOM.querySelector('.abyss-txt-match')?.textContent).toBe('again');
  } finally {
    vi.useRealTimers();
  }
});
