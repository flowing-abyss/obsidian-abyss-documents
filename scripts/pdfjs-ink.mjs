// PDF.js 6.5.438 has no public stroke editing API. Expose only the paired
// samples and curves and a commit hook. Policy and undo live in pdf-ink.ts.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/editor/draw.js
export function adaptInk(source) {
  function replace(before, after, expected = 1) {
    const count = source.split(before).length - 1;
    if (count !== expected) throw new Error(`PDF.js ink binding changed: ${before} (${count})`);
    source = source.replaceAll(before, after);
  }
  // PDF.js shares InkEditor defaults between leaves. Bind each stroke to its
  // own manager's color, pen and viewport scale before creating the outliner.
  // https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/editor/ink.js
  replace(
    'class InkEditor extends DrawingEditor {',
    `$&
  static #pens = new WeakMap();
  static usePen(manager) {
    let pen = this.#pens.get(manager);
    if (!pen) {
      pen = new InkDrawingOptions(manager.viewParameters);
      this.#pens.set(manager, pen);
    }
    this._defaultDrawingOptions = pen;
  }`,
  );
  replace(
    'editorType.updateDefaultParams(type, value);',
    'if (editorType === InkEditor) InkEditor.usePen(this);\n        $&',
  );
  replace(
    'static startDrawing(parent, uiManager, isLTR, event) {',
    '$&\n    if (this === InkEditor) InkEditor.usePen(uiManager);',
  );
  // PDF.js ignores a second press during a stroke. Finish this reader's
  // finger stroke before the pen starts, even if the finger is still down.
  replace(
    '    if (this.#hadPointerDown) {',
    `    if (this.#currentEditorType === InkEditor && this.abyssInk) {
      if (event.button !== 0 || event.target !== this.div || event.ctrlKey && FeatureTest.platform.isMac ||
          !this.abyssInk.acceptsPointer(event.pointerType)) return;
      const active = InkEditor._currentParent;
      if (event.pointerType === "pen" && active?.abyssInk === this.abyssInk && CurrentPointers.isSamePointerType("touch")) {
        active.#hadPointerDown = false;
        active.endDrawingSession();
      }
    }
$&`,
  );
  replace(
    '    if (CurrentPointers.isInitializedAndDifferentPointerType(pointerType)) {',
    `    if (this === InkEditor && parent.abyssInk && !DrawingEditor.#currentDrawingAC) CurrentPointers.clearPointerType();
$&`,
  );
  const start = source.indexOf('class DrawingEditor extends AnnotationEditor {');
  const end = source.indexOf('static _drawMove(event)', start);
  const draw = source.slice(start, end);
  if (draw.split('window.addEventListener(').length !== 5)
    throw new Error('PDF.js ink window listeners changed');
  source =
    source.slice(0, start) +
    draw.replaceAll(
      'window.addEventListener(',
      'parent.div.ownerDocument.defaultView.addEventListener(',
    ) +
    source.slice(end);
  replace(
    'class InkDrawOutline extends Outline {',
    `$&
  get inkStrokes(){return this.#lines;}
  replaceInkStrokes(lines){this.#lines=lines;this.#computeBbox();}`,
  );
  replace(
    'class DrawingEditor extends AnnotationEditor {',
    `$&
  replaceInkStrokes(lines){
    this._drawOutlines.replaceInkStrokes(lines);
    this.#updateBbox(this._drawOutlines.box);
    this.addToAnnotationStorage();
  }`,
  );
  replace(
    '  startDrawingSession(event) {',
    `  get abyssInk(){return this.#uiManager.abyssInk;}
  startDrawingSession(event) {`,
  );
  replace(
    '    if (this.supportMultipleDrawings) {',
    `    if (this === InkEditor && event && parent.abyssInk) {
      this._endDrawingSession();
      return;
    }
$&`,
  );
  replace(
    '    CurrentPointers.setPointer(pointerType, pointerId);\n    parent.div.ownerDocument.defaultView.addEventListener("pointerup"',
    '    if(this===InkEditor)parent.abyssInk?.hold(signal);\n$&',
  );
  replace(
    'class InkEditor extends DrawingEditor {',
    `$&
  resetAnnotationElement(annotation) {
    super.resetAnnotationElement(annotation);
    const original = this._initialData;
    if(original)annotation.updateEdited({points:original.paths.points,rect:original.rect,thickness:original.thickness});
  }`,
  );
  // Managed strokes are committed immediately. A transient selection here
  // would focus the new editor and scroll the page between pen lifts.
  replace(
    '      this.parent.setSelected(this);\n      if (focus && this.isOnScreen) {',
    '      if (this instanceof InkEditor && this.parent?.abyssInk) return;\n$&',
  );
  const outline =
    'DrawingEditor.#currentDraw.getOutlines(pageWidth * scale, pageHeight * scale, scale, this._INNER_MARGIN)';
  replace(`drawOutlines: ${outline}`, 'drawOutlines');
  replace(
    '      const editor = parent.createAndAddNewEditor({',
    `      const drawOutlines = ${outline};
      const ink = this === InkEditor && !isAborted ? parent.abyssInk : null;
      if(ink?.merge(parent,drawOutlines,DrawingEditor.#currentDrawingOptions)){
        parent.drawLayer.remove(this._currentDrawId);
        this._cleanup(true);
        return null;
      }
$&`,
  );
  replace(
    '      this._cleanup(true);\n      return editor;',
    `      if(editor)ink?.remember(editor);
$&`,
  );
  replace(
    'this._hasBeenResized || serialized.color.some((c, i) => c !== color[i]) || serialized.thickness',
    'this._hasBeenResized || serialized.paths.points.length !== this._initialData.paths.points.length || serialized.color.some((c, i) => c !== color[i]) || serialized.thickness',
  );
  replace(
    'this.#polylines[i].setAttribute("points", points[i].join(","))',
    'this.#polylines[i].setAttribute("points", points[i]?.join(",") ?? "")',
  );
  return source;
}
