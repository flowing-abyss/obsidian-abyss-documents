import { history, historyKeymap, insertNewline, standardKeymap } from '@codemirror/commands';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view';
import { Component } from 'obsidian';
import type {
  DocumentLocation,
  DocumentViewport,
  SearchHit,
  TextLocation,
  ViewportEvent,
} from '../../document-core/document.js';
import type { ReaderScale, ReadingAppearance } from '../../document-core/reading.js';
import { lineEndings } from './line-endings.js';
import { TxtSearch, searchMarks } from './search.js';
import { TxtSelection } from './selection.js';

interface InputObserver {
  delayedAndroidKey?: unknown;
  clearDelayedAndroidKey?(): void;
  forceFlush?(): void;
}

function mode(editing: boolean): Extension {
  return [
    EditorState.readOnly.of(!editing),
    EditorView.editable.of(editing),
    editing ? keymap.of(historyKeymap) : [],
    EditorView.contentAttributes.of({ 'aria-label': 'Plain text', tabindex: '0' }),
  ];
}

function edgeOffset(editor: EditorView, bottom = false): number {
  const { scrollDOM, contentDOM } = editor;
  if (!bottom && scrollDOM.scrollTop <= 0) return 0;
  const content = contentDOM.getBoundingClientRect();
  return editor.posAtCoords(
    {
      x: bottom ? content.right - 6 : content.left + 6,
      y: scrollDOM.getBoundingClientRect().top + (bottom ? scrollDOM.clientHeight - 1 : 1),
    },
    false,
  );
}

function extent(scroll: HTMLElement): number {
  return Math.max(0, scroll.scrollHeight - scroll.clientHeight);
}

class TextViewport implements DocumentViewport {
  readonly pageCount = 0;
  readonly selectionObserver = new TxtSelection();
  private readonly owner = new Component();
  private readonly access = new Compartment();
  private readonly listeners = new Set<(event: ViewportEvent) => void>();
  private editor: EditorView | undefined;
  private find: TxtSearch | undefined;
  private pending: (() => string) | undefined;
  private frame: number | undefined;
  private scale = 1;
  private inComposition = false;
  private detachComposition: (() => void) | undefined;
  private enabled = false;

  constructor(
    private readonly text: string,
    private readonly edit?: (snapshot: () => string) => void,
  ) {}

  get editing(): boolean {
    return this.enabled;
  }
  get composing(): boolean {
    return this.inComposition;
  }

  async mount(host: HTMLElement, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.owner.load();
    this.enabled = this.edit !== undefined && !host.doc.body.hasClass('is-mobile');
    const endings = lineEndings(this.text);
    const editor = new EditorView({
      parent: host,
      root: host.doc,
      doc: this.text,
      dispatchTransactions(transactions, view) {
        // Selection history can restore text with transaction filters disabled.
        if (transactions.some((tr) => tr.startState.readOnly && tr.docChanged)) return;
        view.update(transactions);
      },
      extensions: [
        EditorView.editorAttributes.of({ class: 'abyss-txt' }),
        EditorView.lineWrapping,
        this.access.of(mode(this.enabled)),
        endings.extension,
        history(),
        keymap.of([{ key: 'Enter', run: insertNewline, shift: insertNewline }, ...standardKeymap]),
        searchMarks,
        EditorView.updateListener.of((update) => {
          this.update(update, endings.snapshot);
        }),
      ],
    });
    this.editor = editor;
    editor.scrollDOM.dataset['documentViewport'] = '';
    editor.scrollDOM.tabIndex = -1;
    this.find = new TxtSearch(editor, (results) => {
      this.emit({ type: 'search-results', results });
    });
    this.owner.register(() => {
      this.find?.cancel();
      if (this.frame !== undefined) host.win.cancelAnimationFrame(this.frame);
      editor.destroy();
    });
    this.owner.registerDomEvent(
      editor.scrollDOM,
      'scroll',
      () => {
        this.progress();
      },
      {
        passive: true,
      },
    );
    this.observeComposition(editor.contentDOM);
    this.owner.register(() => {
      this.detachComposition?.();
      this.detachComposition = undefined;
    });
    this.selectionObserver.bind(editor, this.owner, () => this.composing);
    this.progress();
  }

  private observeComposition(content: HTMLElement & { editContext?: EventTarget | null }): void {
    this.detachComposition?.();
    const target = content.editContext ?? content;
    const start = (): void => {
      this.selectionObserver.clear();
      this.inComposition = true;
    };
    const end = (): void => {
      this.flush();
    };
    // CM may synchronously delete a multiline selection on compositionstart.
    target.addEventListener('compositionstart', start, true);
    target.addEventListener('compositionend', end);
    this.detachComposition = () => {
      target.removeEventListener('compositionstart', start, true);
      target.removeEventListener('compositionend', end);
    };
  }

  private update(update: ViewUpdate, snapshot: (state: EditorState) => () => string): void {
    if (update.docChanged) {
      this.selectionObserver.clear();
      this.pending = snapshot(update.state);
      if (!this.composing) this.commit();
      this.find?.changed();
    }
    if (update.geometryChanged || update.docChanged) this.progress();
  }

  private commit(): void {
    this.inComposition = false;
    const read = this.pending;
    this.pending = undefined;
    if (read !== undefined) this.edit?.(read);
  }

  flush(): void {
    // CM6 has no public synchronous DOM flush. Drain queued IME mutations on
    // builds with this hook, then commit the latest transaction in all builds.
    const observer = (this.editor as (EditorView & { observer?: InputObserver }) | undefined)
      ?.observer;
    if (observer?.delayedAndroidKey != null) observer.clearDelayedAndroidKey?.();
    observer?.forceFlush?.();
    this.commit();
  }

  setEditing(enabled: boolean): void {
    if (this.edit === undefined || this.enabled === enabled) return;
    const editor = this.editor;
    this.enabled = enabled;
    if (editor === undefined) return;
    if (!enabled) editor.contentDOM.blur();
    editor.dispatch({ effects: this.access.reconfigure(mode(enabled)) });
    this.observeComposition(editor.contentDOM);
  }

  focus(): void {
    const editor = this.editor;
    if (editor === undefined) return;
    if (!this.editing) {
      editor.scrollDOM.focus({ preventScroll: true });
      return;
    }
    const { scrollDOM } = editor;
    const { scrollTop } = scrollDOM;
    const selection = editor.state.selection.main;
    const top = edgeOffset(editor);
    if (
      selection.empty &&
      (selection.head < top ||
        (scrollDOM.clientHeight > 0 && selection.head > edgeOffset(editor, true)))
    )
      editor.dispatch({ selection: { anchor: top } });
    editor.focus();
    scrollDOM.scrollTop = scrollTop;
  }

  private progress(): void {
    const editor = this.editor;
    if (this.frame !== undefined || editor === undefined) return;
    this.frame = editor.dom.win.requestAnimationFrame(() => {
      this.frame = undefined;
      const total = extent(editor.scrollDOM);
      const top = Math.max(0, editor.scrollDOM.scrollTop);
      let fraction = Number(editor.state.doc.length > 0);
      if (total > 0) fraction = total - top <= 1 ? 1 : top / total;
      this.emit({ type: 'reading-progress', fraction, chapter: '' });
    });
  }

  get resumeLocation(): TextLocation | null {
    return this.editor !== undefined
      ? { coordinateSpace: 'text', section: 0, address: String(edgeOffset(this.editor)) }
      : null;
  }

  async goTo(location: DocumentLocation): Promise<void> {
    const editor = this.editor;
    if (editor === undefined || location.coordinateSpace !== 'text') return;
    const offset = Number(location.address);
    if (Number.isSafeInteger(offset) && offset >= 0)
      editor.dispatch({
        effects: EditorView.scrollIntoView(Math.min(offset, editor.state.doc.length), {
          y: 'start',
          yMargin: 0,
        }),
      });
  }

  async goToFraction(fraction: number): Promise<void> {
    const scroll = this.editor?.scrollDOM;
    if (scroll === undefined) return;
    scroll.scrollTop = Math.max(0, Math.min(1, fraction)) * extent(scroll);
    this.progress();
  }

  async turn(direction: 1 | -1): Promise<void> {
    const scroll = this.editor?.scrollDOM;
    if (scroll === undefined) return;
    scroll.scrollTop = Math.max(
      0,
      Math.min(extent(scroll), scroll.scrollTop + scroll.clientHeight * 0.9 * direction),
    );
    this.progress();
  }

  setScale(scale: ReaderScale): void {
    this.scale = typeof scale === 'number' ? Math.max(0.7, Math.min(2, scale)) : 1;
    const editor = this.editor;
    if (editor !== undefined) {
      const offset = edgeOffset(editor);
      editor.dom.style.setProperty('--abyss-txt-scale', String(this.scale));
      editor.requestMeasure();
      if (offset > 0)
        editor.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'start', yMargin: 0 }) });
      this.progress();
    }
    this.emit({ type: 'scale-change', scale: this.scale });
  }

  stepScale(direction: 1 | -1): void {
    this.setScale(Math.round(this.scale * 10 + direction) / 10);
  }

  setReadingColors(appearance: ReadingAppearance): void {
    const colors = 'pageColors' in appearance ? appearance.pageColors : appearance;
    this.editor?.dom.setCssProps({
      '--abyss-txt-ink': colors?.foreground ?? 'var(--text-normal)',
      '--abyss-txt-paper': colors?.background ?? 'var(--background-primary)',
      '--abyss-reader-brightness': String(appearance.brightness),
      '--abyss-reader-contrast': String(appearance.contrast),
    });
  }

  setSearchVisible(visible: boolean): void {
    this.find?.setVisible(visible);
  }

  search(query: string): void {
    this.find?.search(query);
  }
  async selectSearchHit(hit: SearchHit, query: string): Promise<void> {
    this.find?.select(hit, query);
  }

  onEvent(listener: (event: ViewportEvent) => void): () => void {
    this.listeners.add(listener);
    this.progress();
    return () => this.listeners.delete(listener);
  }

  private emit(event: ViewportEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async destroy(): Promise<void> {
    this.owner.unload();
    this.editor = undefined;
    this.find = undefined;
    this.listeners.clear();
  }
}

export function readOnlyText(text: string): DocumentViewport {
  return new TextViewport(text);
}

export class TxtViewport extends TextViewport {
  get textEditor(): NonNullable<DocumentViewport['textEditor']> {
    return this;
  }
}
