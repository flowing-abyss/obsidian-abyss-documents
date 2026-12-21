const HIGHLIGHT_OPACITY = 0.4;

function replaceOnce(source, marker, replacement) {
  if (source.split(marker).length !== 2)
    throw new Error(`PDF.js highlight binding changed at ${marker}`);
  return source.replace(marker, replacement);
}

// HighlightDrawingOptions stores the actual PDF opacity separately from SVG presentation.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/editor/highlight.js
export function adaptHighlightEditor(source) {
  const start = 'class HighlightDrawingOptions extends DrawingOptions {';
  const end = 'class HighlightEditor extends DrawingEditor {';
  const options = source.slice(source.indexOf(start), source.indexOf(end));
  const svg = replaceOnce(
    options,
    'super.updateSVGProperty(name, value);',
    `super.updateSVGProperty(name, name === "fill-opacity" ? Math.min(value, ${HIGHLIGHT_OPACITY}) : value);`,
  );
  const preset = 'static _DEFAULT_OPACITY = 1;\n  static _DEFAULT_THICKNESS = 12;';
  return replaceOnce(
    source.replace(options, svg),
    preset,
    preset.replace('= 1;', `= ${HIGHLIGHT_OPACITY};`),
  );
}

// A saved appearance stream may set its own graphics state after beginAnnotation.
// Cap only display operations and never mutate cached resources, print data or the dictionary.
export function adaptHighlightDisplay(source) {
  const begin =
    'opList.addOp(OPS.beginAnnotation, [id, rect, transform, matrix, isUsingOwnCanvas]);';
  const end =
    'fallbackFontDict: this._fallbackFontDict\n    });\n    opList.addOp(OPS.endAnnotation, []);';
  const seeded = replaceOnce(
    source,
    begin,
    `${begin}
    const soften = this.data.annotationType === AnnotationType.HIGHLIGHT && (intent & RenderingIntentFlag.DISPLAY);
    const limit = Math.min(this.data.opacity ?? 1, ${HIGHLIGHT_OPACITY});
    if (soften) opList.addOp(OPS.setGState, [[["ca", limit], ["CA", limit]]]);`,
  );
  return replaceOnce(
    seeded,
    end,
    `fallbackFontDict: this._fallbackFontDict
    });
    if (soften) {
      for (let i=0; i<opList.fnArray.length; i++) {
        if (opList.fnArray[i] !== OPS.setGState) continue;
        const [states] = opList.argsArray[i];
        opList.argsArray[i] = [states.map(pair => {
          const [name,value] = pair;
          return (name === 'ca' || name === 'CA') && value > limit ? [name,limit] : pair;
        })];
      }
    }
    opList.addOp(OPS.endAnnotation, []);`,
  );
}
