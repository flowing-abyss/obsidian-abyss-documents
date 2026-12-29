import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type {
  PreviewMatchRange,
  SearchHit,
  SearchResultSet,
} from '../../document-core/document.js';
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

  constructor(
    private readonly editor: EditorView,
    private readonly publish: (results: SearchResultSet) => void,
  ) {}

  cancel(): void {
    this.editor.dom.win.clearTimeout(this.timer);
    this.ranges = [];
  }

  changed(): void {
    this.cancel();
    if (this.query.length > 0)
      this.timer = this.editor.dom.win.setTimeout(() => {
        this.search(this.query);
      }, 160);
  }

  search(query: string): void {
    this.cancel();
    this.query = query;
    const hits: SearchHit[] = [];
    const needle = query
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      .replace(/\s+/gu, '\\s+');
    if (needle.length > 0) {
      const text = this.editor.state.sliceDoc();
      try {
        for (const result of text.matchAll(new RegExp(needle, 'giu'))) {
          this.ranges.push({ start: result.index, end: result.index + result[0].length });
          if (this.ranges.length === 2000) break;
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
    this.publish({ query, hits, complete: true });
  }

  select(hit: SearchHit, query: string): void {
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
