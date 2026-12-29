// @vitest-environment-options {"userAgent":"Mozilla/5.0 (Linux; Android 14) Chrome/141.0 Mobile"}
import { EditorView } from '@codemirror/view';
import { expect, it, onTestFinished, vi } from 'vitest';
import { TxtViewport } from './viewport.js';

async function setup() {
  const host = document.body.createDiv();
  document.body.addClass('is-mobile');
  const snapshots: Array<() => string> = [];
  const view = new TxtViewport('hello world', (read) => snapshots.push(read));
  onTestFinished(async () => {
    await view.destroy();
    host.remove();
    document.body.removeClass('is-mobile');
  });
  await view.mount(host);
  const surface = host.querySelector<HTMLElement>('.abyss-txt');
  if (surface === null) throw new Error('Missing editor');
  const editor = EditorView.findFromDOM(surface);
  if (editor === null) throw new Error('Missing view');
  const { contentDOM } = editor;
  view.textEditor.setEditing(true);
  return { view, editor, contentDOM, snapshots };
}

it('flushes the last Android Backspace before disabling editing', async () => {
  const { view, editor, contentDOM, snapshots } = await setup();
  view.focus();
  editor.dispatch({ selection: { anchor: 11 } });
  contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  contentDOM.dispatchEvent(
    new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true }),
  );
  const text = contentDOM.querySelector('.cm-line')?.firstChild;
  if (text == null) throw new Error('Missing text');
  text.nodeValue = 'hello worl';
  view.textEditor.flush();
  view.textEditor.setEditing(false);
  expect(snapshots.map((read) => read())).toEqual(['hello worl']);
});

it('waits for Android EditContext composition and detaches its handlers', async () => {
  vi.stubGlobal(
    'EditContext',
    class extends EventTarget {
      constructor(options: object) {
        super();
        Object.assign(this, options);
      }
      updateText(): void {}
      updateSelection(): void {}
    },
  );
  const { view, contentDOM, snapshots, editor } = await setup();
  const context = (contentDOM as HTMLElement & { editContext: EventTarget }).editContext;
  context.dispatchEvent(new Event('compositionstart'));
  editor.dispatch({ changes: { from: 0, to: 5, insert: '你好' } });
  expect(snapshots).toHaveLength(0);
  context.dispatchEvent(new Event('compositionend'));
  expect(snapshots.map((read) => read())).toEqual(['你好 world']);
  await view.destroy();
  context.dispatchEvent(new Event('compositionstart'));
  expect(view.textEditor.composing).toBe(false);
});
