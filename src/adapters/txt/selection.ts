import type { EditorView } from '@codemirror/view';
import type { Component } from 'obsidian';
import type { TextSelection } from '../../document-core/annotation-interaction.js';

type Listener = (selection: TextSelection | null) => void;

interface Span {
  start: number;
  end: number;
}
interface Gesture {
  input: TextSelection['input'] | 'pen';
  previous: Span | null;
  adjustable: boolean;
}

function selected(editor: EditorView): (Span & { range: Range }) | null {
  const { contentDOM: host } = editor;
  const selection = host.doc.getSelection();
  if (
    selection === null ||
    selection.isCollapsed ||
    !host.contains(selection.anchorNode) ||
    !host.contains(selection.focusNode)
  )
    return null;
  const range = selection.getRangeAt(0);
  return {
    range,
    start: editor.posAtDOM(range.startContainer, range.startOffset),
    end: editor.posAtDOM(range.endContainer, range.endOffset),
  };
}

function unchanged(previous: Span | null, next: Span): boolean {
  return previous?.start === next.start && previous.end === next.end;
}

export class TxtSelection {
  private readonly listeners = new Set<Listener>();
  private token = 0;
  private active = false;
  private gesture: Gesture | null = null;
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
      if (this.gesture === null) return;
      this.finish?.();
      timer = win.setTimeout(() => {
        this.publish(editor);
      }, 80);
    };
    const cancel = (): void => {
      if (this.gesture?.adjustable !== true) this.clear();
    };
    owner.registerDomEvent(
      host,
      'pointerdown',
      (e) => {
        this.clear();
        if (e.button !== 0 || !e.isPrimary || composing()) return;
        const input =
          e.pointerType === 'touch' || e.pointerType === 'pen' ? e.pointerType : 'pointer';
        this.gesture = { input, previous: selected(editor), adjustable: false };
      },
      true,
    );
    // Android transfers a long press to native handles with contextmenu
    // followed by pointercancel and touchcancel. Scrolling skips contextmenu.
    owner.registerDomEvent(
      host,
      'contextmenu',
      () => {
        const gesture = this.gesture;
        if (gesture?.input !== 'touch' && gesture?.input !== 'pen') return;
        const span = selected(editor);
        if (span === null || unchanged(gesture.previous, span)) return;
        gesture.input = 'touch';
        gesture.adjustable = true;
        complete();
      },
      true,
    );
    owner.registerDomEvent(win, 'pointerup', complete, true);
    owner.registerDomEvent(win, 'touchend', complete, true);
    owner.registerDomEvent(win, 'pointercancel', cancel, true);
    owner.registerDomEvent(win, 'touchcancel', cancel, true);
    this.bindKeyboard(editor, owner, composing, complete);
    owner.registerDomEvent(doc, 'selectionchange', () => {
      const gesture = this.gesture;
      if (gesture?.adjustable !== true) {
        this.dismiss();
        return;
      }
      const span = selected(editor);
      if (span === null) this.clear();
      else if (!unchanged(gesture.previous, span)) {
        this.dismiss();
        complete();
      }
    });
    owner.registerDomEvent(win, 'blur', () => {
      this.clear();
    });
    owner.register(() => {
      this.finish?.();
      this.listeners.clear();
    });
  }

  private bindKeyboard(
    editor: EditorView,
    owner: Component,
    composing: () => boolean,
    complete: () => void,
  ): void {
    const host = editor.contentDOM;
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
          this.gesture = { input: 'keyboard', previous: selected(editor), adjustable: false };
      },
      true,
    );
    owner.registerDomEvent(host, 'keyup', complete);
    owner.registerDomEvent(host, 'beforeinput', () => {
      this.clear();
    });
  }

  clear(): void {
    this.finish?.();
    this.gesture = null;
    this.dismiss();
  }

  private dismiss(): void {
    if (!this.active) return;
    this.active = false;
    for (const listener of this.listeners) listener(null);
  }

  private publish(editor: EditorView): void {
    const gesture = this.gesture;
    if (gesture === null) return;
    if (!gesture.adjustable) this.gesture = null;
    const span = selected(editor);
    if (span === null || unchanged(gesture.previous, span)) return;
    const { start, end, range } = span;
    gesture.previous = { start, end };
    const text = editor.state.sliceDoc(start, end);
    if (text.trim().length === 0) return;
    this.active = true;
    const value: TextSelection = {
      input: gesture.input === 'pen' ? 'pointer' : gesture.input,
      adjustable: gesture.adjustable,
      text,
      token: String(++this.token),
      clientRect: range.getBoundingClientRect(),
      clientRects: Array.from(range.getClientRects()),
    };
    for (const listener of this.listeners) listener(value);
  }
}
