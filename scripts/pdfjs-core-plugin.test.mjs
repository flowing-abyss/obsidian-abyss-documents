import { readFileSync } from 'node:fs';
import { ReadableStream } from 'node:stream/web';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { PdfInk } from '../src/adapters/pdf/pdf-ink.ts';
import { adaptPdfjsCoreSource, adaptPdfjsLayerDimensions } from './pdfjs-core-plugin.mjs';

const coreSource = readFileSync(
  new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs')),
  'utf8',
);

function loadPinnedFixture(source, context = {}) {
  // eslint-disable-next-line sonarjs/code-eval -- Only local functions from the pinned PDF.js dependency with isolated test globals.
  return runInNewContext(source, context);
}

describe('PDF.js rendering with the main window hidden', () => {
  it('restores focus without scrolling the document when the drawing layer resumes', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('  pause(on) {', source.indexOf('class AnnotationEditorLayer {'));
    const end = source.indexOf('  endDrawingSession(', start);
    const focus = vi.fn();
    const ownerDocument = { activeElement: { focus } };
    const Layer = loadPinnedFixture(
      `(class {
      #focusedElement;
      div = { ownerDocument: document, contains: () => true };
      ${source.slice(start, end)}
    })`,
      { document: ownerDocument, setTimeout: (callback) => callback() },
    );
    const layer = new Layer();
    layer.pause(true);
    layer.pause(false);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  });

  it('lets the page keep a drawing through repaint while releasing the PDF.js mapping', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('  remove(id) {', source.indexOf('class DrawLayer {'));
    const end = source.indexOf('  destroy() {', start);
    const Layer = loadPinnedFixture(`(class {
      #parent;
      #mapping = new Map();
      #toUpdate = new Map();
      constructor(parent) { this.#parent = parent; }
      add(id, drawing) { this.#mapping.set(id, drawing); this.#toUpdate.set(id, drawing); }
      has(id) { return this.#mapping.has(id) || this.#toUpdate.has(id); }
      ${source.slice(start, end)}
    })`);
    const held = { remove: vi.fn() };
    const other = { remove: vi.fn() };
    const layer = new Layer({ abyssRetainDrawing: (node) => node === held });
    layer.add(1, held);
    layer.add(2, other);
    layer.remove(1);
    layer.remove(2);
    expect(layer.has(1)).toBe(false);
    expect(layer.has(2)).toBe(false);
    expect(held.remove).not.toHaveBeenCalled();
    expect(other.remove).toHaveBeenCalledOnce();
    const ordinary = new Layer({});
    ordinary.add(1, held);
    ordinary.remove(1);
    expect(held.remove).toHaveBeenCalledOnce();
    const removal = 'this.#mapping.get(id).remove();';
    expect(() => adaptPdfjsCoreSource(coreSource.replace(removal, ''))).toThrow(/drawing/iu);
  });

  it('keeps multiline hit geometry intact and adds just one native undo step per style change', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('class HighlightOutline extends Outline');
    const end = source.indexOf('class FreeHighlightOutliner', start);
    const editor = source.indexOf('  get abyssTextStyle()');
    expect(editor).toBeGreaterThan(0);
    const Outline = loadPinnedFixture(source.slice(start, end) + '; HighlightOutline', {
      Outline: class {},
      HighlightOutliner: class {
        getOutlines() {
          return new Outline([], [0, 0, 1, 1]);
        }
      },
    });
    const Editor = loadPinnedFixture(
      '(class {' + source.slice(editor, source.indexOf('  get colorType()', editor)) + '})',
    );
    const mark = new Editor();
    mark._drawOutlines = Outline.build(
      [
        { x: 0.1, y: 0.2, width: 0.7, height: 0.1 },
        { x: 0.1, y: 0.4, width: 0.2, height: 0.1 },
      ],
      true,
    );
    mark.addToAnnotationStorage = vi.fn();
    const history = [];
    mark.addCommands = (cmd) => {
      history.push(cmd);
      cmd.cmd();
    };
    mark.setAbyssTextStyle('underline');
    expect(mark.abyssTextStyle).toBe('underline');
    expect(mark._drawOutlines.abyssLine().match(/M/gu)).toHaveLength(2);
    mark.setAbyssTextStyle('strikeout');
    const strike = mark._drawOutlines.abyssLine();
    history[1].undo();
    expect(mark._drawOutlines.abyssLine()).not.toBe(strike);
    history[0].undo();
    expect(mark.abyssTextStyle).toBe('highlight');
    expect(mark._drawOutlines.abyssLine()).toBe('');
    mark.setAbyssTextStyle('strikeout', true);
    expect(mark.abyssTextStyle).toBe('strikeout');
    expect(history).toHaveLength(2);
  });

  it('uses a translucent marker and caps only the SVG presentation of imported colors', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('class DrawingOptions {');
    const end = source.indexOf('class DrawingEditor extends', start);
    const highlights = source.indexOf('class HighlightDrawingOptions extends');
    const editor = source.indexOf('class HighlightEditor extends', highlights);
    const Options = loadPinnedFixture(
      `${source.slice(start, end)}${source.slice(highlights, editor)}; HighlightDrawingOptions`,
    );
    expect(source.slice(editor, editor + 500)).toContain('static _DEFAULT_OPACITY = 0.4;');
    for (const opacity of [0.18, 0.4, 1]) {
      const options = new Options({ 'fill-opacity': opacity, fill: '#5fb236' });
      expect(options.toSVGProperties().root).toMatchObject({
        'fill-opacity': Math.min(opacity, 0.4),
        fill: '#5fb236',
      });
      expect(options['fill-opacity']).toBe(opacity);
    }
    expect(() =>
      adaptPdfjsCoreSource(
        coreSource.replace('class HighlightDrawingOptions extends', 'class Unknown extends'),
      ),
    ).toThrow(/highlight/iu);
  });

  it('does not move the caret back into PDF text while a comment is being entered', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf(
      '  #setCaret(start) {',
      source.indexOf('class HighlightEditor extends'),
    );
    const end = source.indexOf('  unselect() {', start);
    const Highlight = loadPinnedFixture(`(class {
      #anchorNode; #focusNode; #anchorOffset=0; #focusOffset=2;
      constructor(node) {this.#focusNode=this.#anchorNode=node;}
      run(){this.#setCaret(false)}
      ${source.slice(start, end)}
    })`);
    const host = document.body.createDiv();
    host.dataset.abyssDocument = '';
    const span = host.createSpan({ text: 'Selected' });
    const field = host.createEl('textarea', { cls: 'abyss-annotation-editor-comment' });
    const editor = new Highlight(span.firstChild);
    try {
      field.focus();
      editor.run();
      expect(document.getSelection()?.anchorNode).not.toBe(span.firstChild);
      field.blur();
      editor.run();
      expect(document.getSelection()?.anchorNode).toBe(span.firstChild);
    } finally {
      host.remove();
    }
  });

  it('keeps focus in the same reader’s comment when PDF.js restores an editor after saving', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('  focus() {', source.indexOf('class AnnotationEditor {'));
    const end = source.indexOf('  unselect() {', start);
    vi.useFakeTimers();
    const Editor = loadPinnedFixture(`(class { ${source.slice(start, end)} })`, {
      document,
      setTimeout,
    });
    const reader = document.body.createDiv();
    reader.dataset.abyssDocument = '';
    const comment = reader.createEl('textarea', { cls: 'abyss-annotation-editor-comment' });
    const div = reader.createEl('button');
    const editor = Object.assign(new Editor(), { div });
    try {
      editor.focus();
      comment.focus();
      vi.runOnlyPendingTimers();
      expect(document.activeElement).toBe(comment);
      editor.focus();
      vi.runOnlyPendingTimers();
      expect(document.activeElement).toBe(comment);
      comment.blur();
      editor.focus();
      vi.runOnlyPendingTimers();
      expect(document.activeElement).toBe(div);
    } finally {
      vi.useRealTimers();
      reader.remove();
    }
  });

  it('leaves the live comment focused when its highlight enters the page', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf(
      '  onceAdded(focus) {',
      source.indexOf('class HighlightEditor extends'),
    );
    const end = source.indexOf('  remove() {', start);
    const Highlight = loadPinnedFixture(`(class { ${source.slice(start, end)} })`);
    const reader = document.body.createDiv();
    reader.dataset.abyssDocument = '';
    const comment = reader.createEl('textarea', { cls: 'abyss-annotation-editor-comment' });
    const div = reader.createEl('button');
    const parent = { addUndoableEditor: vi.fn() };
    const editor = Object.assign(new Highlight(), { parent, div });
    try {
      comment.focus();
      editor.onceAdded(true);
      expect(document.activeElement).toBe(comment);
      expect(parent.addUndoableEditor).toHaveBeenCalledOnce();
      comment.blur();
      editor.onceAdded(true);
      expect(document.activeElement).toBe(div);
    } finally {
      reader.remove();
    }
  });

  it('commits managed handwriting without selecting it or scrolling to its bounds', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf(
      '  onceAdded(focus) {',
      source.indexOf('class DrawingEditor extends'),
    );
    const end = source.indexOf('  remove() {', start);
    const Pen = loadPinnedFixture(
      `(class InkEditor { #mustBeCommitted=true; ${source.slice(start, end)} })`,
    );
    for (const managed of [true, false]) {
      const parent = {
        addUndoableEditor: vi.fn(),
        setSelected: vi.fn(),
        abyssInk: managed ? {} : null,
      };
      const editor = Object.assign(new Pen(), {
        parent,
        commit: vi.fn(),
        div: { focus: vi.fn() },
        isOnScreen: true,
      });
      editor.onceAdded(true);
      expect(parent.addUndoableEditor).toHaveBeenCalledOnce();
      expect(editor.commit).toHaveBeenCalledOnce();
      expect(parent.setSelected).toHaveBeenCalledTimes(managed ? 0 : 1);
      expect(editor.div.focus).toHaveBeenCalledTimes(managed ? 0 : 1);
    }
  });
  it('selects separate pen options for each manager before drawing', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const options = source.slice(
      source.indexOf('class DrawingOptions {'),
      source.indexOf('class DrawingEditor extends'),
    );
    const ink = source.slice(
      source.indexOf('class InkDrawingOptions extends'),
      source.indexOf(
        '  static get supportMultipleDrawings()',
        source.indexOf('class InkEditor extends'),
      ),
    );
    const Ink = loadPinnedFixture(`${options}${ink}}; InkEditor`, {
      AnnotationEditor: { _defaultLineColor: '#000000' },
      DrawingEditor: class {},
      AnnotationEditorType: { INK: 15 },
    });
    const a = { viewParameters: { realScale: 2 } };
    const b = { viewParameters: { realScale: 1 } };
    Ink.usePen(a);
    Ink._defaultDrawingOptions.updateProperties({
      stroke: '#55dd33',
      'stroke-opacity': 0.25,
      'stroke-width': 8,
    });
    Ink.usePen(b);
    expect(Ink.getDefaultDrawingOptions().toSVGProperties().root).toMatchObject({
      stroke: '#000000',
      'stroke-opacity': 1,
      'stroke-width': 1,
    });
    Ink.usePen(a);
    expect(Ink.getDefaultDrawingOptions().toSVGProperties().root).toMatchObject({
      stroke: '#55dd33',
      'stroke-opacity': 0.25,
      'stroke-width': 16,
    });
    expect(source).toContain('if (this === InkEditor) InkEditor.usePen(uiManager);');
    expect(source).toContain('if (editorType === InkEditor) InkEditor.usePen(this);');
  });

  it('finishes a live finger stroke when the pen touches the page', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf(
      '  pointerup(event) {',
      source.indexOf('class AnnotationEditorLayer {'),
    );
    const end = source.indexOf('  startDrawingSession(event) {', start);
    const pointers = source.slice(
      source.indexOf('class CurrentPointers {'),
      source.indexOf('class IdManager {'),
    );
    const strokes = [];
    const ink = new PdfInk({});
    const Layer = loadPinnedFixture(
      `${pointers}
      class InkEditor {
        static isDrawer = true;
        static supportMultipleDrawings = true;
      }
      (class {
        #hadPointerDown = false;
        #currentEditorType = InkEditor;
        #uiManager = { getMode: () => 15, abyssInk: ink };
        #allowClick;
        div = {};
        ${source.slice(start, end)}
        startDrawingSession(event) {
          InkEditor._currentParent = this;
          CurrentPointers.setPointer(event.pointerType, event.pointerId);
          strokes.push(event.pointerType);
        }
        endDrawingSession() {
          InkEditor._currentParent = null;
          CurrentPointers.clearPointerIds();
          strokes.push("finish");
        }
      })`,
      { FeatureTest: { platform: {} }, AnnotationEditorType: { HIGHLIGHT: 9 }, ink, strokes },
    );
    const layer = new Layer();
    const touch = { pointerType: 'touch', pointerId: 1, target: layer.div, button: 0 };
    const pen = { ...touch, pointerType: 'pen', pointerId: 2 };
    layer.pointerdown(touch);
    layer.pointerdown(pen);
    expect(strokes).toEqual(['touch', 'finish', 'pen']);
    layer.pointerup(touch);
    layer.pointerup(pen);
    layer.pointerdown(touch);
    expect(strokes).toHaveLength(3);
    ink.leave();
    layer.pointerdown({ ...pen, button: 2 });
    layer.pointerdown({ ...pen, target: {} });
    layer.pointerdown(touch);
    expect(strokes).toEqual(['touch', 'finish', 'pen', 'touch']);
  });

  it('guards ink hooks and scopes drawing listeners to the layer owner', () => {
    const source = adaptPdfjsCoreSource(coreSource);
    expect(source).toContain('parent.div.ownerDocument.defaultView.addEventListener("pointerup"');
    expect(source).toContain('replaceInkStrokes');
    expect(source).toContain('this.abyssInk.acceptsPointer(event.pointerType)');
    expect(source).toContain(
      '!DrawingEditor.#currentDrawingAC) CurrentPointers.clearPointerType()',
    );
    expect(() =>
      adaptPdfjsCoreSource(
        coreSource.replace('class InkDrawOutline extends Outline {', 'class OtherOutline {'),
      ),
    ).toThrow(/ink/iu);
  });
  it.each(['canvas', 'context'])('schedules and cancels rendering in the %s owner', (kind) => {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('class InternalRenderTask {');
    const end = source.indexOf('const api_version =', start);
    const host = { requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn() };
    const owner = { requestAnimationFrame: vi.fn(() => 41), cancelAnimationFrame: vi.fn() };
    const canvas = { ownerDocument: { defaultView: owner } };
    const params = kind === 'context' ? { canvasContext: { canvas } } : { canvas };
    // Exercise the actual pinned render scheduler with a main window that never paints.
    const Render = loadPinnedFixture(`(${source.slice(start, end)})`, {
      window: host,
      RenderTask: class {},
      Promise,
    });
    const task = new Render({ params, useRequestAnimationFrame: true, callback: vi.fn() });
    task._scheduleNext();
    expect(owner.requestAnimationFrame).toHaveBeenCalledOnce();
    canvas.ownerDocument.defaultView = host;
    task.cancel(new Error('Closed'));
    expect(owner.cancelAnimationFrame).toHaveBeenCalledWith(41);
    expect(host.requestAnimationFrame).not.toHaveBeenCalled();
    expect(host.cancelAnimationFrame).not.toHaveBeenCalled();
  });
});

class PageViewport {
  rawDims = { pageWidth: 612, pageHeight: 792 };
  constructor(rotation) {
    this.rotation = rotation;
  }
}

function loadLayerDimensions(supportsRounding) {
  const source = adaptPdfjsLayerDimensions(coreSource);
  const start = source.indexOf('function setLayerDimensions(');
  const end = source.indexOf('\n}\n', start) + 2;
  return loadPinnedFixture(`${source.slice(start, end)};setLayerDimensions;`, {
    PageViewport,
    CSS: { supports: () => supportsRounding },
  });
}

describe('PDF.js layer dimensions on older Obsidian installers', () => {
  it.each([0, 90, 180, 270])(
    'preserves scale variables and rotation %i without CSS round',
    (rotation) => {
      const setLayerDimensions = loadLayerDimensions(false);
      const div = document.createElement('div');

      setLayerDimensions(div, new PageViewport(rotation), true);

      const flipped = rotation % 180 !== 0;
      expect(div.style.width).toBe(`calc(var(--total-scale-factor) * ${flipped ? 792 : 612}px)`);
      expect(div.style.height).toBe(`calc(var(--total-scale-factor) * ${flipped ? 612 : 792}px)`);
      expect(div.dataset.mainRotation).toBe(String(rotation));
    },
  );

  it('preserves native pixel rounding on capable engines', () => {
    const setLayerDimensions = loadLayerDimensions(true);
    const div = document.createElement('div');

    setLayerDimensions(div, new PageViewport(0));

    expect(div.style.width).toBe(
      'round(down, var(--total-scale-factor) * 612px, var(--scale-round-x))',
    );
    expect(div.style.height).toBe(
      'round(down, var(--total-scale-factor) * 792px, var(--scale-round-y))',
    );
  });

  it('fails the build if an upgrade changes the adapted boundary', () => {
    expect(() => adaptPdfjsLayerDimensions('')).toThrow(/dimension expression/u);
    expect(() => adaptPdfjsLayerDimensions(coreSource + coreSource)).toThrow(
      /dimension expression/u,
    );
  });
});

describe('PDF.js text extraction on older Obsidian installers', () => {
  it('rejects a changed text accumulator before emitting an incomplete wrapper', () => {
    const changed = coreSource.replace(
      /getReader\(\);\s+const textContent =/u,
      'getReader(); let textContent =',
    );
    expect(() => adaptPdfjsCoreSource(changed)).toThrow(/text stream reader/u);
  });

  function loadTextContent() {
    const source = adaptPdfjsCoreSource(coreSource);
    const start = source.indexOf('  async getTextContent(params = {}) {');
    const end = source.indexOf('\n  getStructTree()', start);
    return loadPinnedFixture(`({${source.slice(start, end)}}).getTextContent;`);
  }

  it('extracts streamed text without ReadableStream async iteration', async () => {
    const getTextContent = loadTextContent();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ items: [{ str: 'fixture' }], styles: { font: {} }, lang: 'en' });
        controller.enqueue({ items: [{ str: ' text' }], styles: { second: {} }, lang: null });
        controller.close();
      },
    });
    Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined });

    const content = await getTextContent.call({ _transport: {}, streamTextContent: () => stream });

    expect(content).toEqual({
      items: [{ str: 'fixture' }, { str: ' text' }],
      styles: { font: {}, second: {} },
      lang: 'en',
    });
    expect(stream.locked).toBe(false);
  });

  it('releases the stream lock before awaiting cancellation after malformed content', async () => {
    const getTextContent = loadTextContent();
    let finishCancellation;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ items: undefined, styles: {}, lang: 'en' });
      },
      cancel() {
        return new Promise((resolve) => {
          finishCancellation = resolve;
        });
      },
    });
    Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined });
    const operation = getTextContent
      .call({ _transport: {}, streamTextContent: () => stream })
      .catch((error) => error);
    await vi.waitFor(() => expect(finishCancellation).toBeTypeOf('function'));
    try {
      expect(stream.locked).toBe(false);
    } finally {
      finishCancellation();
    }
    expect((await operation).name).toBe('TypeError');
  });
});
