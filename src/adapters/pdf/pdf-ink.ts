// Local bridge to the guarded hooks in scripts/pdfjs-ink.mjs. A stroke owns
// both its original PDF samples and its smoothed appearance curve.
interface InkLayer {
  readonly div: HTMLElement;
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly rotation?: number;
    convertToPdfPoint(x: number, y: number): number[];
    clone(options: { dontFlip: false }): { convertToPdfPoint(x: number, y: number): number[] };
  };
}

interface InkStyle {
  readonly stroke: string;
  readonly 'stroke-opacity': number;
  readonly 'stroke-width': number;
}
interface Stroke {
  readonly line: ArrayLike<number>;
  readonly points: ArrayLike<number>;
}
interface Outline {
  readonly box: ArrayLike<number>;
  readonly inkStrokes: readonly Stroke[];
}

interface InkEditor {
  readonly parent: InkLayer | null;
  readonly pageIndex: number;
  readonly editorType: string;
  readonly annotationElementId?: string | null;
  readonly deleted: boolean;
  readonly rotation: number;
  readonly _drawingOptions: InkStyle;
  readonly _drawOutlines: Outline;
  replaceInkStrokes(lines: readonly Stroke[]): void;
  serializeDraw(copy: boolean): { points: ReadonlyArray<ArrayLike<number>> };
  remove(): void;
}

export interface InkManager {
  addDeletedAnnotationElement(editor: InkEditor): void;
  removeDeletedAnnotationElement(editor: InkEditor): void;
  getLayer(pageIndex: number): InkLayer | undefined;
  getEditors(pageIndex: number): Iterable<InkEditor>;
  unselectAll(): void;
  rebuild(editor: InkEditor): void;
  addCommands(command: { cmd(): void; undo(): void; mustExec: true }): void;
}

interface Edit {
  editor: InkEditor;
  readonly before: readonly Stroke[];
  readonly after: readonly Stroke[];
}
interface Point {
  readonly x: number;
  readonly y: number;
}
interface ErasePath {
  readonly points: Point[];
  readonly radius: number;
}

export class PdfInk {
  pending: Promise<void> | null = null;
  private pen = false;
  private release: (() => void) | undefined;
  private last: InkEditor | null = null;
  private time = 0;
  private erasingWithPen = false;
  private cancel: (() => void) | undefined;
  constructor(private readonly manager: InkManager) {}

  usePen(): void {
    this.pen = true;
  }

  acceptsPointer(type: string): boolean {
    if (type === 'pen') this.usePen();
    return type !== 'touch' || !this.pen;
  }

  // Saving in the middle of a native path would call endCurrentEditing and
  // silently discard its tail. The native drawing scope ends on up or cancel.
  hold(signal: AbortSignal): void {
    this.release?.();
    if (signal.aborted) return;
    this.pending = new Promise<void>((resolve) => {
      const release = (): void => {
        signal.removeEventListener('abort', release);
        this.pending = null;
        this.release = undefined;
        resolve();
      };
      this.release = release;
      signal.addEventListener('abort', release, { once: true });
    });
  }

  leave(): void {
    this.pen = false;
    this.reset();
  }

  reset(): void {
    this.release?.();
    this.cancel?.();
    this.last = null;
  }

  remember(editor: InkEditor): void {
    this.last = editor;
    this.time = Date.now();
    this.manager.unselectAll();
  }

  merge(layer: InkLayer, next: Outline, style: InkStyle): boolean {
    const editor = this.last;
    if (editor?.parent !== layer || editor.deleted || Date.now() - this.time >= 10000) return false;
    if (
      !sameStyle(editor._drawingOptions, style) ||
      editor.rotation !== (layer.viewport.rotation ?? 0)
    )
      return false;
    const previous = editor._drawOutlines;
    if (!nearby(layer, previous.box, next.box)) return false;
    const before = previous.inkStrokes;
    this.commit([{ editor, before, after: [...before, ...next.inkStrokes] }]);
    this.time = Date.now();
    return true;
  }

  begin(event: PointerEvent, active: () => boolean, fail: (cause: unknown) => void): void {
    if (this.erasingWithPen) return;
    this.reset();
    if (event.button !== 0 || !event.isPrimary) return;
    const target = event.target;
    if (target === null || !('closest' in target)) return;
    const page = (target as Element).closest<HTMLElement>('[data-page-number]');
    if (page === null) return;
    const index = Number(page.dataset['pageNumber']) - 1;
    const layer = this.manager.getLayer(index);
    if (layer === undefined || !page.contains(layer.div)) return;
    const bounds = layer.div.getBoundingClientRect();
    if (emptyBounds(bounds)) return;
    const path = erasePath(layer, bounds, event);
    this.track(layer, event, path, () => {
      if (!active() || this.manager.getLayer(index) !== layer) return;
      try {
        this.erase(index, layer, path);
      } catch (cause) {
        fail(cause);
      }
    });
  }

  private track(layer: InkLayer, event: PointerEvent, path: ErasePath, finish: () => void): void {
    const id = event.pointerId;
    const owner = layer.div.win;
    const scope = new AbortController();
    this.hold(scope.signal);
    const stop = (): void => {
      owner.removeEventListener('pointermove', move, true);
      owner.removeEventListener('pointerup', up, true);
      owner.removeEventListener('pointercancel', cancel, true);
      owner.removeEventListener('blur', stop);
      scope.abort();
      this.erasingWithPen = false;
      this.cancel = undefined;
    };
    const move = (e: PointerEvent): void => {
      if (e.pointerId === id) path.points.push({ x: e.clientX, y: e.clientY });
    };
    const up = (e: PointerEvent): void => {
      if (e.pointerId !== id) return;
      move(e);
      stop();
      finish();
    };
    const cancel = (e: PointerEvent): void => {
      if (e.pointerId === id) stop();
    };
    this.erasingWithPen = event.pointerType === 'pen';
    this.cancel = stop;
    owner.addEventListener('pointermove', move, true);
    owner.addEventListener('pointerup', up, true);
    owner.addEventListener('pointercancel', cancel, true);
    owner.addEventListener('blur', stop);
  }

  private erase(index: number, layer: InkLayer, path: ErasePath): void {
    const points = toPdf(layer, path);
    const edits: Edit[] = [];
    for (const editor of this.manager.getEditors(index)) {
      if (editor.editorType !== 'ink' || editor.deleted || editor.parent !== layer) continue;
      const before = editor._drawOutlines.inkStrokes;
      const paths = editor.serializeDraw(false).points;
      if (paths.length !== before.length) continue;
      const radius = path.radius + editor._drawingOptions['stroke-width'] / 2;
      const after = before.filter((_, i) => !intersectsInk(paths[i], points, radius));
      if (after.length < before.length) edits.push({ editor, before, after });
    }
    if (edits.length > 0) this.commit(edits);
  }

  private commit(edits: Edit[]): void {
    const replay = (undo: boolean): void => {
      this.manager.unselectAll();
      for (const edit of edits) this.apply(edit, undo);
    };
    this.manager.addCommands({
      cmd: () => {
        replay(false);
      },
      undo: () => {
        replay(true);
      },
      mustExec: true,
    });
  }

  // The layer normally maintains the native deletion set on attach/detach.
  // History can be replayed after that page has been evicted.
  private syncEvictedDeletion(editor: InkEditor, undo: boolean): void {
    if (
      (editor.annotationElementId ?? '').length === 0 ||
      this.manager.getLayer(editor.pageIndex) !== undefined
    )
      return;
    if (undo) this.manager.removeDeletedAnnotationElement(editor);
    else this.manager.addDeletedAnnotationElement(editor);
  }

  private apply(edit: Edit, undo: boolean): void {
    // Disabling edit mode can discard unchanged imported editors. Resolve
    // their current instance on replay without depending on a transient DOM id.
    const id = edit.editor.annotationElementId;
    if (id !== null && id !== undefined) {
      const current = Array.from(this.manager.getEditors(edit.editor.pageIndex)).find(
        (candidate) => candidate.editorType === 'ink' && candidate.annotationElementId === id,
      );
      if (current !== undefined) edit.editor = current;
    }
    const editor = edit.editor;
    if (edit.after.length === 0) {
      this.syncEvictedDeletion(editor, undo);
      if (undo) this.manager.rebuild(editor);
      else editor.remove();
      return;
    }
    if (editor.parent === null) this.manager.rebuild(editor);
    editor.replaceInkStrokes(undo ? edit.before : edit.after);
  }
}

function sameStyle(a: InkStyle, b: InkStyle): boolean {
  return (
    a.stroke === b.stroke &&
    a['stroke-width'] === b['stroke-width'] &&
    a['stroke-opacity'] === b['stroke-opacity']
  );
}

function nearby(layer: InkLayer, a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  const gap = (axis: number): number =>
    Math.max(
      0,
      Number(a[axis]) - Number(b[axis]) - Number(b[axis + 2]),
      Number(b[axis]) - Number(a[axis]) - Number(a[axis + 2]),
    );
  const v = layer.viewport;
  const [x = 0, y = 0] = v.convertToPdfPoint(0, 0);
  const [endX = 0, endY = 0] = v.convertToPdfPoint(gap(0) * v.width, gap(1) * v.height);
  return Math.hypot(endX - x, endY - y) < 50;
}

function emptyBounds(rect: DOMRect): boolean {
  return rect.width <= 0 || rect.height <= 0;
}

function erasePath(layer: InkLayer, rect: DOMRect, event: PointerEvent): ErasePath {
  const v = layer.viewport;
  const [x = 0, y = 0] = v.convertToPdfPoint(0, 0);
  const [endX = 0, endY = 0] = v.convertToPdfPoint(
    ((event.pointerType === 'touch' ? 12 : 6) * v.width) / rect.width,
    0,
  );
  return {
    points: [{ x: event.clientX, y: event.clientY }],
    radius: Math.hypot(endX - x, endY - y),
  };
}

function toPdf(layer: InkLayer, path: ErasePath): Point[] {
  const rect = layer.div.getBoundingClientRect();
  const v = layer.viewport;
  // The PDF.js editor layer gets a dontFlip viewport (top-left origin).
  // InkList uses the normal page transform, including rotation and crop.
  const page = v.clone({ dontFlip: false });
  const points: Point[] = [];
  if (emptyBounds(rect)) return points;
  // Interpolate fast movements so a stroke between pointer samples is still hit.
  for (const p of path.points) {
    const [x = 0, y = 0] = page.convertToPdfPoint(
      ((p.x - rect.left) * v.width) / rect.width,
      ((p.y - rect.top) * v.height) / rect.height,
    );
    const last = points[points.length - 1];
    if (last !== undefined) {
      const count = Math.ceil(Math.hypot(x - last.x, y - last.y) / Math.max(0.1, path.radius));
      for (let i = 1; i < count; i++)
        points.push({
          x: last.x + ((x - last.x) * i) / count,
          y: last.y + ((y - last.y) * i) / count,
        });
    }
    points.push({ x, y });
  }
  return points;
}

function intersectsInk(
  stroke: ArrayLike<number> | undefined,
  path: Point[],
  radius: number,
): boolean {
  if (stroke === undefined || stroke.length < 2 || stroke.length % 2 !== 0) return false;
  let x = Number(stroke[0]),
    y = Number(stroke[1]);
  for (let i = 0; i < stroke.length; i += 2) {
    const nextX = Number(stroke[i]),
      nextY = Number(stroke[i + 1]);
    const dx = nextX - x,
      dy = nextY - y;
    const length = dx * dx + dy * dy;
    for (const p of path) {
      const t =
        length === 0 ? 0 : Math.min(1, Math.max(0, ((p.x - x) * dx + (p.y - y) * dy) / length));
      if (Math.hypot(p.x - x - t * dx, p.y - y - t * dy) <= radius) return true;
    }
    x = nextX;
    y = nextY;
  }
  return false;
}
