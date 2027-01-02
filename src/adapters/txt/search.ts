import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type {
  PreviewMatchRange,
  SearchHit,
  SearchResultSet,
} from '../../document-core/document.js';
import { findPassage } from '../../document-core/passage.js';
import { createSearchPreview } from '../../document-core/search-preview.js';

const paint = StateEffect.define<DecorationSet>();
const match = Decoration.mark({ class: 'abyss-txt-match' });
const current = Decoration.mark({ class: 'abyss-txt-match abyss-txt-current' });

export const searchMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(paint)) return effect.value;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export class TxtSearch {
  private query = '';
  private ranges: PreviewMatchRange[] = [];
  private timer: number | undefined;
  private cue: number | undefined;
  private visible = true;
  private stale = false;

  constructor(
    private readonly editor: EditorView,
    private readonly publish: (results: SearchResultSet) => void,
  ) {}

  cancel(): void {
    this.editor.dom.win.clearTimeout(this.timer);
    this.editor.dom.win.clearTimeout(this.cue);
    this.ranges = [];
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) this.editor.dom.win.clearTimeout(this.timer);
    else if (this.stale) this.search(this.query);
  }

  changed(): void {
    this.cancel();
    this.stale = this.query.length > 0;
    if (this.visible && this.stale)
      this.timer = this.editor.dom.win.setTimeout(() => {
        this.search(this.query);
      }, 160);
  }

  search(query: string): void {
    this.cancel();
    this.query = query;
    this.stale = false;
    let complete = true;
    const hits: SearchHit[] = [];
    const needle = query
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      .replace(/\s+/gu, '\\s+');
    if (needle.length > 0) {
      const text = this.editor.state.sliceDoc();
      try {
        for (const result of text.matchAll(new RegExp(needle, 'giu'))) {
          if (this.ranges.length === 2000) {
            complete = false;
            break;
          }
          this.ranges.push({ start: result.index, end: result.index + result[0].length });
        }
      } catch {
        // A runtime regexp size error can include the entire query.
        this.cancel();
        this.editor.dispatch({ effects: paint.of(Decoration.none) });
        this.publish({ query, hits: [], complete: true, failed: true });
        return;
      }
      const preview = createSearchPreview(text, this.ranges);
      this.ranges.forEach((range, matchIndex) => {
        const { text: snippet, matches } = preview(range);
        hits.push({
          id: String(range.start),
          matchIndex,
          preview: snippet,
          previewMatches: matches,
        });
      });
    }
    this.editor.dispatch({ effects: this.marks(-1) });
    this.publish({ query, hits, complete });
  }

  select(hit: SearchHit, query: string): void {
    this.editor.dom.win.clearTimeout(this.cue);
    if (hit.passage !== undefined) {
      const match =
        hit.passage.source === 'body'
          ? findPassage(this.editor.state.sliceDoc(), hit.passage)
          : undefined;
      if (match === undefined) {
        this.editor.dispatch({ effects: this.marks(-1) });
        throw new Error('The selected passage could not be located.');
      }
      this.editor.dispatch({
        effects: [
          paint.of(Decoration.set([current.range(match.start, match.end)])),
          EditorView.scrollIntoView(match.start, { y: 'center' }),
        ],
      });
      this.cue = this.editor.dom.win.setTimeout(() => {
        this.editor.dispatch({ effects: this.marks(-1) });
      }, 5000);
      return;
    }
    const range = this.ranges[hit.matchIndex];
    if (range === undefined || query !== this.query || String(range.start) !== hit.id) return;
    this.editor.dispatch({
      effects: [
        this.marks(hit.matchIndex),
        EditorView.scrollIntoView(range.start, { y: 'center' }),
      ],
    });
  }

  private marks(active: number): StateEffect<DecorationSet> {
    return paint.of(
      Decoration.set(
        this.ranges.map(({ start, end }, i) => (i === active ? current : match).range(start, end)),
      ),
    );
  }
}
