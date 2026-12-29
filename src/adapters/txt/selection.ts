import type { EditorView } from '@codemirror/view';
import type { Component } from 'obsidian';
import type { TextSelection } from '../../document-core/annotation-interaction.js';

type Listener = (selection: TextSelection | null) => void;

export class TxtSelection {
  private readonly listeners = new Set<Listener>();
  private token = 0;
  private active = false;
  private input: TextSelection['input'] | null = null;
  private finish: (() => void) | undefined;

  onSelection(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  bind(editor: EditorView, owner: Component, composing: () => boolean): void {
    const { contentDOM: host } = editor;
    const { doc, win } = host;
    let timer: number | undefined;
    this.finish = () => {
      win.clearTimeout(timer);
    };
    const complete = (): void => {
      if (this.input === null) return;
      this.finish?.();
      timer = win.setTimeout(() => {
        this.publish(editor);
      }, 80);
    };
    owner.registerDomEvent(
      host,
      'pointerdown',
      (e) => {
        this.clear();
        if (composing()) return;
        this.input = e.pointerType === 'touch' ? 'touch' : 'pointer';
      },
      true,
    );
    owner.registerDomEvent(doc, 'pointerup', complete, true);
    owner.registerDomEvent(
      doc,
      'pointercancel',
      () => {
        this.clear();
      },
      true,
    );
    owner.registerDomEvent(
      host,
      'keydown',
      (e) => {
        if (e.key === 'Shift') return;
        this.clear();
        if (e.isComposing || composing()) return;
        if (
          (e.shiftKey && /^(?:Arrow|Home|End|Page)/u.test(e.key)) ||
          ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a')
        )
          this.input = 'keyboard';
      },
      true,
    );
    owner.registerDomEvent(host, 'keyup', complete);
    owner.registerDomEvent(host, 'beforeinput', () => {
      this.clear();
    });
    owner.registerDomEvent(doc, 'selectionchange', () => {
      if (this.active) this.clear();
    });
    owner.registerDomEvent(win, 'blur', () => {
      this.clear();
    });
    owner.register(() => {
      this.finish?.();
      this.listeners.clear();
    });
  }

  clear(): void {
    this.finish?.();
    this.input = null;
    if (!this.active) return;
    this.active = false;
    for (const listener of this.listeners) listener(null);
  }

  private publish(editor: EditorView): void {
    const input = this.input;
    this.input = null;
    const { contentDOM: host } = editor;
    const selection = host.doc.getSelection();
    if (
      input === null ||
      selection === null ||
      selection.isCollapsed ||
      !host.contains(selection.anchorNode) ||
      !host.contains(selection.focusNode)
    )
      return;
    const range = selection.getRangeAt(0);
    const start = editor.posAtDOM(range.startContainer, range.startOffset);
    const end = editor.posAtDOM(range.endContainer, range.endOffset);
    const text = editor.state.sliceDoc(start, end);
    if (text.trim().length === 0) return;
    this.active = true;
    const value = {
      input,
      text,
      token: String(++this.token),
      clientRect: range.getBoundingClientRect(),
      clientRects: Array.from(range.getClientRects()),
    };
    for (const listener of this.listeners) listener(value);
  }
}
