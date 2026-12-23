// The pinned viewer is shared by all leaves. Electron suspends the main window's
// animation frames when a pop-out covers it. Keep each render task and scroll
// listener on its own window, including cancellation after the leaf moves.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/api.js
function replaceExact(source, original, replacement, expected = 1) {
  const count = source.split(original).length - 1;
  if (count !== expected)
    throw new Error(
      `PDF.js owner window binding expected ${expected} occurrences of ${original}, found ${count}.`,
    );
  return source.replaceAll(original, replacement);
}

export function adaptViewerOwner(source) {
  source = replaceExact(
    source,
    'this.canvas = document.createElement("canvas")',
    'this.canvas = this.div.ownerDocument.createElement("canvas")',
  );
  source = replaceExact(
    source,
    'function watchScroll(viewAreaElement, callback, abortSignal = undefined) {',
    '$&\n  const scrollWindow = viewAreaElement.ownerDocument.defaultView ?? window;',
  );
  source = replaceExact(
    source,
    'window.requestAnimationFrame(onRAF)',
    'scrollWindow.requestAnimationFrame(onRAF)',
  );
  source = replaceExact(
    source,
    'window.cancelAnimationFrame(rAF)',
    'scrollWindow.cancelAnimationFrame(rAF)',
  );
  return replaceExact(
    source,
    'clearSelection() {\n    const selection = document.getSelection();',
    'clearSelection() {\n    const selection = this.viewer.ownerDocument.getSelection();',
  );
}

function bindEditorOwner(source) {
  // Restrict listeners to the manager instance for this PDF. Other PDF.js
  // classes have different owners, including static helpers with no container.
  const start = source.indexOf('class AnnotationEditorUIManager {');
  const end = source.indexOf('class AltText {', start);
  let editor = source.slice(start, end);
  editor = replaceExact(
    editor,
    'document.getSelection()',
    'this.#container.ownerDocument.getSelection()',
    4,
  );
  editor = replaceExact(
    editor,
    'document.addEventListener(',
    'this.#container.ownerDocument.addEventListener(',
    6,
  );
  editor = replaceExact(
    editor,
    'window.addEventListener(',
    'this.#container.ownerDocument.defaultView.addEventListener(',
    9,
  );
  editor = replaceExact(
    editor,
    'self.#container.contains(document.activeElement)',
    'self.#container.contains(self.#container.ownerDocument.activeElement)',
    2,
  );
  editor = replaceExact(
    editor,
    'document.activeElement.tagName',
    'self.#container.ownerDocument.activeElement.tagName',
  );
  editor = replaceExact(
    editor,
    'editor.div.contains(document.activeElement)',
    'editor.div.contains(editor.div.ownerDocument.activeElement)',
  );
  return source.slice(0, start) + editor + source.slice(end);
}

export function adaptCoreOwner(source) {
  // A mode switch temporarily hides the layer. Its deferred focus must not
  // align an entire page with the viewport when the reader straddles pages.
  // https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/editor/annotation_editor_layer.js
  source = replaceExact(
    source,
    'this.#focusedElement?.focus();',
    'this.#focusedElement?.focus({ preventScroll: true });',
  );
  source = bindEditorOwner(source);
  source = replaceExact(
    source,
    'const selection = window.getSelection();\n    if (start) {',
    'const selection = this.#anchorNode.ownerDocument.getSelection();\n    if (start) {',
  );
  source = replaceExact(source, 'class InternalRenderTask {', '$&\n  #frameWindow;');
  source = replaceExact(
    source,
    'this._canvas = params.canvas;',
    '$&\n    this.#frameWindow = (params.canvas ?? params.canvasContext?.canvas)?.ownerDocument?.defaultView ?? globalThis;',
  );
  source = replaceExact(
    source,
    'window.requestAnimationFrame(() => {',
    'this.#frameWindow.requestAnimationFrame(() => {',
  );
  return replaceExact(
    source,
    'window.cancelAnimationFrame(this.#rAF)',
    'this.#frameWindow.cancelAnimationFrame(this.#rAF)',
  );
}
