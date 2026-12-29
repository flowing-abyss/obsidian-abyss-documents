import { decodeAnnotationComment } from '../../annotation-tokens.js';
import type {
  AnnotationActivationResult,
  AnnotationActivationSource,
  AnnotationEditor,
  AnnotationFocus,
  AnnotationInteraction,
  AnnotationLogicalMode,
  AnnotationResolver,
  AnnotationTool,
  AnnotationUpdate,
  ProjectedAnnotation,
  SelectionAction,
  TextSelection,
} from '../../document-core/annotation-interaction.js';
import {
  asAnnotationId,
  asUtcTimestamp,
  type AnnotationCapability,
  type DocumentAnnotation,
} from '../../document-core/annotations.js';
import type { ViewportEvent } from '../../document-core/document.js';
import { TypedEventSource } from '../../document-core/events.js';
import { markSection, type FoliateBook } from './book.js';
import type { EpubMark } from './epub-state.js';
import { ChapterMarks } from './marks-chapter.js';
import { sameMark, type BookEdits } from './save.js';

export { resolveMark } from './marks-chapter.js';

const unsupported: AnnotationCapability = {
  available: false,
  reason: {
    code: 'unsupported-adapter',
    message: 'This action is unavailable for book highlights.',
  },
};

interface Change {
  before: readonly EpubMark[];
  after: readonly EpubMark[];
  restoreBefore?: Map<string, EpubMark[]>;
}

function restoreMarks(
  marks: Map<string, EpubMark>,
  restore: Map<string, EpubMark[]>,
  restored: readonly EpubMark[],
): EpubMark[] {
  const ordered = new Map<string, EpubMark>();
  for (const [id, mark] of marks) {
    for (const prior of restore.get(id) ?? []) ordered.set(prior.id, prior);
    ordered.set(id, mark);
  }
  // Tail deletions and marks whose neighbour disappeared go last.
  for (const mark of restored) ordered.set(mark.id, mark);
  return [...ordered.values()];
}

function supported(action: SelectionAction | AnnotationUpdate): boolean {
  return (
    (action.textStyle ?? 'highlight') === 'highlight' &&
    (action.color === undefined || /^#[\da-f]{6}$/iu.test(action.color))
  );
}

export class BookAnnotations implements AnnotationEditor, AnnotationInteraction {
  readonly supportedTools = ['highlight'] as const;
  readonly selectionStyles = this.supportedTools;
  private readonly colors = new TypedEventSource<string>();
  private readonly modes = new TypedEventSource<AnnotationLogicalMode>();
  private readonly past: Change[] = [];
  private readonly future: Change[] = [];
  private destroyed = false;
  private selectedId: string | null = null;
  private chapter: ChapterMarks | null = null;
  private readonly selections = new TypedEventSource<TextSelection | null>();
  private readonly focuses = new TypedEventSource<AnnotationFocus | null>();

  constructor(
    private readonly book: FoliateBook,
    private readonly save: BookEdits,
    private readonly writable: boolean,
    private readonly emit: (event: ViewportEvent) => void,
  ) {}

  list(): DocumentAnnotation[] {
    return this.save.marks.map((mark) => this.annotation(mark));
  }

  private annotation(mark: EpubMark): DocumentAnnotation {
    const { id, created, color, comment, exact, prefix, suffix } = mark;
    const { tags, links } = decodeAnnotationComment(comment);
    const section = markSection(this.book, mark);
    const editable: AnnotationCapability =
      this.writable && section >= 0
        ? { available: true }
        : {
            available: false,
            reason: {
              code: 'document-read-only',
              message:
                section < 0 ? 'This highlight could not be located.' : 'This book is read-only.',
            },
          };
    return {
      identity: { kind: 'stable', id: asAnnotationId(id) },
      type: 'highlight',
      anchor: {
        kind: 'reflowable-text',
        ...(section < 0
          ? {}
          : { location: { coordinateSpace: 'text', section, address: `mark:${id}` } }),
        selector: { exact, prefix, suffix },
        progression: null,
      },
      selectedText: exact,
      createdAt: asUtcTimestamp(new Date(created).toISOString()),
      modifiedAt: null,
      author: '',
      color,
      comment,
      tags,
      links,
      capabilities: {
        color: editable,
        comment: editable,
        deletion: editable,
        geometry: unsupported,
        metadata: unsupported,
        conversions: { highlight: unsupported, underline: unsupported },
      },
    };
  }

  onSelection(listener: (selection: TextSelection | null) => void): () => void {
    return this.selections.subscribe(listener);
  }

  onAnnotationFocus(listener: (focus: AnnotationFocus | null) => void): () => void {
    return this.focuses.subscribe(listener);
  }

  attach(
    doc: Document,
    index: number,
    outerFrame: HTMLIFrameElement,
    allowHighlight: (range: Range) => boolean = () => true,
  ): void {
    if (this.destroyed) {
      return;
    }
    const section = this.book.sections[index];
    if (section === undefined) {
      throw new Error('Missing book section.');
    }
    this.chapter?.destroy();
    this.chapter = new ChapterMarks(doc, section.id, outerFrame, {
      allowHighlight,
      writable: this.writable,
      strict: section.sourceText !== undefined,
      selection: (selection) => {
        this.selections.emit(selection);
      },
      focus: (id, position, touch) => {
        const consumed = id !== null || this.interacting;
        // Let the editor finish or reject a pending draft before replacing it.
        if (id === null || this.chapter?.hasSelection === true) this.dismissEditor();
        if (id === null || this.chapter?.hasSelection === true) return consumed;
        const mark = this.save.marks.find((m) => m.id === id);
        this.indicate(id);
        this.focuses.emit(
          mark === undefined
            ? null
            : {
                editable: this.writable,
                annotations: [this.annotation(mark)],
                position,
                focusComment: this.writable && !touch,
              },
        );
        return consumed;
      },
      error: (cause) => {
        this.emit({
          type: 'reader-error',
          message: 'Could not display book highlights. Try reopening the book.',
          cause,
        });
      },
    });
    this.chapter.paint(this.save.marks, this.selectedId);
  }

  retainSelection(token: string): boolean {
    return this.chapter?.retain(token) ?? false;
  }

  releaseSelection(token: string): boolean {
    return this.chapter?.release(token) ?? false;
  }

  resolveAnnotationAnchor(id: string): DOMRect | null {
    return this.chapter?.anchor(id) ?? null;
  }

  resolveSelectionAnchor(token: string): DOMRect | null {
    return this.chapter?.anchor(token) ?? null;
  }

  positionComments(): void {
    this.chapter?.positionComments();
  }

  refreshOrder(): void {
    // Both CSS highlight precedence and hit testing follow registration order.
    this.chapter?.clearMarks();
    this.refresh();
  }

  refresh(): void {
    if (this.destroyed) {
      return;
    }
    this.chapter?.paint(this.save.marks, this.selectedId);
    this.emit({ type: 'annotations-updated', annotations: this.list() });
  }

  onMode(listener: (mode: AnnotationLogicalMode) => void): () => void {
    return this.modes.subscribe(listener);
  }

  onColor(listener: (color: string) => void): () => void {
    return this.colors.subscribe(listener);
  }

  async setTool(tool: AnnotationTool): Promise<void> {
    if (tool !== 'highlight' && tool !== 'select') {
      throw new Error('Unsupported book annotation tool.');
    }
    this.modes.emit('neutral');
  }

  async setParameter(
    parameter: 'highlight-color' | 'ink-color' | 'freetext-color',
    color: string,
  ): Promise<void> {
    if (parameter === 'highlight-color') {
      this.colors.emit(color);
    }
  }

  async setQuickHighlight(state: { enabled: boolean; color: string }): Promise<void> {
    // The controller converts one settled selection while the renderer stays in selection mode.
    await this.setTool('select');
    if (state.enabled) {
      await this.setParameter('highlight-color', state.color);
    }
  }
  setAnnotationProjection(_annotations: readonly ProjectedAnnotation[]): void {
    // Book IDs have no native editor aliases.
  }

  setAnnotationResolver(_resolver: AnnotationResolver | null): void {
    // All marks are available from the save session, including unmounted chapters.
  }

  private indicate(id: string | null): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.chapter?.indicate(id);
  }

  get interacting(): boolean {
    return this.selectedId !== null || this.chapter?.hasSelection === true;
  }
  dismissEditor(): void {
    this.clearAnnotationSelection();
    if (!this.writable && this.chapter?.hasSelection === true) this.selections.emit(null);
    this.focuses.emit(null);
  }

  clearAnnotationSelection(): void {
    this.indicate(null);
  }

  async abortInteraction(_message: string): Promise<void> {
    this.clearAnnotationSelection();
  }

  selectAnnotation(id: string): boolean {
    if (this.destroyed || this.locatedMark(id) === undefined) {
      return false;
    }
    this.indicate(id);
    return true;
  }

  private locatedMark(id: string): EpubMark | undefined {
    return this.save.marks.find((mark) => mark.id === id && markSection(this.book, mark) >= 0);
  }

  private focusPoint(id: string): { x: number; y: number } | null {
    const rect = this.resolveAnnotationAnchor(id);
    return rect === null ? null : { x: rect.left, y: rect.bottom };
  }

  async focusAnnotation(
    id: string,
    source: AnnotationActivationSource,
  ): Promise<AnnotationActivationResult> {
    if (this.destroyed || source.signal?.aborted === true) {
      return 'cancelled';
    }
    const mark = this.locatedMark(id);
    if (mark === undefined) {
      return 'cancelled';
    }
    const position = source.clientPosition ?? this.focusPoint(id);
    if (position === null) {
      return 'cancelled';
    }
    const sidebar = source.kind === 'sidebar';
    this.focuses.emit({
      annotations: [this.annotation(mark)],
      editable: this.writable,
      position,
      focusComment: sidebar,
      activation:
        sidebar && source.rowId !== undefined
          ? { kind: 'sidebar', rowId: source.rowId }
          : undefined,
    });
    return this.writable ? 'editable' : 'readonly';
  }

  async commitSelection(
    token: string,
    action: SelectionAction,
    signal?: AbortSignal,
  ): Promise<DocumentAnnotation | 'dismissed'> {
    if (!this.writable || signal?.aborted === true || !supported(action)) {
      return 'dismissed';
    }
    const quote = this.chapter?.selectedText(token);
    if (quote == null) {
      return 'dismissed';
    }
    const mark = {
      ...quote,
      id: crypto.randomUUID(),
      created: new Date().toISOString(),
      color: action.color,
      comment: action.kind === 'comment' ? action.seed : '',
    };
    this.edit({ before: [], after: [mark] });
    this.releaseSelection(token);
    this.indicate(mark.id);
    return this.annotation(mark);
  }

  private targets(annotations: readonly DocumentAnnotation[]): EpubMark[] | null {
    if (this.destroyed || !this.writable || annotations.length === 0) {
      return null;
    }
    const ids = new Set<string | null>(
      annotations.map(({ identity }) => (identity.kind === 'stable' ? identity.id : null)),
    );
    const marks = this.save.marks.filter(
      (mark) => ids.has(mark.id) && markSection(this.book, mark) >= 0,
    );
    return marks.length === annotations.length ? marks : null;
  }

  updateAnnotations(update: AnnotationUpdate): boolean {
    const before = this.targets(update.annotations);
    if (before === null || !supported(update)) {
      return false;
    }
    const after = before.map((mark) => ({
      ...mark,
      color: update.color ?? mark.color,
      comment: update.comment ?? mark.comment,
    }));
    if (
      after.some((mark, i) => mark.color !== before[i]?.color || mark.comment !== before[i].comment)
    ) {
      this.edit({ before, after });
    }
    return true;
  }

  canDeleteWithoutActivation(id: string): boolean {
    return this.writable && !this.destroyed && this.locatedMark(id) !== undefined;
  }

  deleteAnnotations(annotations: readonly DocumentAnnotation[]): boolean {
    const before = this.targets(annotations);
    if (before === null) {
      return false;
    }
    const deleted = new Set(before);
    // Anchor each run to the next surviving ID. Other tabs can remove
    // earlier marks while this deletion is still in the undo history.
    const restoreBefore = new Map<string, EpubMark[]>();
    let run: EpubMark[] = [];
    for (const mark of this.save.marks) {
      if (deleted.has(mark)) run.push(mark);
      else if (run.length > 0) {
        restoreBefore.set(mark.id, run);
        run = [];
      }
    }
    this.edit({ before, after: [], restoreBefore });
    return true;
  }

  private edit(change: Change): void {
    this.apply(change);
    this.past.push(change);
    this.future.length = 0;
  }

  private apply(change: Change, restore?: Map<string, EpubMark[]>): void {
    const marks = new Map(this.save.marks.map((mark) => [mark.id, mark]));
    // A rebase may replace a committed mark that an older undo entry still references.
    if (
      change.before.some((mark) => !sameMark(mark, marks.get(mark.id))) ||
      (change.before.length === 0 && change.after.some((mark) => marks.has(mark.id)))
    ) {
      throw new Error('This highlight changed in another copy. Reopen the book before editing it.');
    }
    if (restore !== undefined) {
      this.save.edit(restoreMarks(marks, restore, change.after));
      this.refreshOrder();
      return;
    }
    for (const mark of change.after) marks.set(mark.id, mark);
    if (change.after.length === 0) {
      for (const mark of change.before) {
        marks.delete(mark.id);
      }
    }

    this.save.edit([...marks.values()]);
    this.refresh();
  }

  async undo(): Promise<void> {
    const change = this.past.pop();
    if (change !== undefined) {
      this.apply({ before: change.after, after: change.before }, change.restoreBefore);
      this.future.push(change);
    }
  }
  async redo(): Promise<void> {
    const change = this.future.pop();
    if (change !== undefined) {
      this.apply(change);
      this.past.push(change);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.past.length = 0;
    this.future.length = 0;
    this.colors.clear();
    this.modes.clear();
    this.selections.clear();
    this.focuses.clear();
    this.chapter?.destroy();
    this.chapter = null;
  }
}
