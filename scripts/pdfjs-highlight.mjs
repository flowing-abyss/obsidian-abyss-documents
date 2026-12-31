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
  // Mode restoration schedules a second focus after the comment has regained the keyboard.
  const commentFocused = `field?.matches(".abyss-annotation-editor-comment") &&
        this.div.closest("[data-abyss-document]")?.contains(field)`;
  source = replaceOnce(
    source,
    `if (this.div && !this.div.contains(document.activeElement)) {
      setTimeout(() => this.div?.focus({
        preventScroll: true
      }), 0);`,
    `if (this.div && !this.div.contains(this.div.ownerDocument.activeElement)) {
      this.div.ownerDocument.defaultView?.setTimeout(() => {
        const field = this.div?.ownerDocument.activeElement;
        if (!(${commentFocused})) this.div?.focus({ preventScroll: true });
      }, 0);`,
  );
  // PDF.js focuses a new highlight during the first comment keystroke.
  // Keep the keyboard in this reader's comment field through the mode switch.
  source = replaceOnce(
    source,
    'this.parent.addUndoableEditor(this);\n    }\n    if (focus) {\n      this.div.focus();',
    `this.parent.addUndoableEditor(this);
    }
    const field = this.div.ownerDocument.activeElement;
    if (focus && !(${commentFocused})) {
      this.div.focus();`,
  );
  source = replaceOnce(
    source,
    '  #setCaret(start) {\n    if (!this.#anchorNode) {',
    `  #setCaret(start) {
    if (!this.#anchorNode || this.#anchorNode.ownerDocument.activeElement?.matches(".abyss-annotation-editor-comment")) {`,
  );
  const preset = 'static _DEFAULT_OPACITY = 1;\n  static _DEFAULT_THICKNESS = 12;';
  return replaceOnce(
    adaptTextStyles(source.replace(options, svg)),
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

// PDF.js 6.5 uses the same SVG path to paint a highlight and clip its hit
// surface. Draw the line separately so clicks anywhere in the text still work.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/draw_layer.js
function adaptTextStyles(source) {
  function replace(marker, value) {
    source = replaceOnce(source, marker, value);
  }
  replace(
    'const subtype = parameters.data.annotationType;',
    `
    if(parameters.data.abyssTextStyle) return new HighlightAnnotationElement(parameters);
    $&`,
  );
  replace(
    'this.container.classList.add("highlightAnnotation");',
    `
    if(this.data.abyssTextStyle) this.container.dataset.textStyle = this.data.abyssTextStyle;
    $&`,
  );
  replace(
    'class HighlightOutline extends Outline {',
    `$&
  abyssLine(){
    if(!this.style || this.style==="highlight") return "";
    const [left,top,w,h]=this.#box;
    const k=this.style==="strikeout" ? 0.5 : 0.91;
    return this.#boxes.map(({x,y,width,height})=>{
      const a=(x-left)/w,b=(y-top+height*k)/h,t=height*0.085/h;
      return "M"+a+" "+b+"h"+width/w+"v"+t+"H"+a+"Z";
    }).join("");
  }`,
  );
  replace(
    'function getHighlightSVGProperties(outline) {\n  return {',
    `$&
    abyssLine:outline.abyssLine?.(),`,
  );
  replace(
    'this.#updateProperties(element, root);\n    }\n    if (bbox)',
    `this.#updateProperties(element, root);
    }
    if(properties.abyssLine !== undefined){
      element.querySelector(".abyss-text-line")?.remove();
      const use=element.querySelector(":scope > use");
      if(use) use.style.display=properties.abyssLine?"none":"";
      if(properties.abyssLine){
        const line=DrawLayer._svgFactory.createElement("path");
        line.setAttribute("class","abyss-text-line");
        line.setAttribute("d",properties.abyssLine);
        line.setAttribute("fill-opacity","1");
        element.append(line);
      }
    }
    if (bbox)`,
  );
  replace(
    '  get colorType() {\n    return AnnotationEditorParamsType.HIGHLIGHT_COLOR;',
    `  get abyssTextStyle() {
    return this._drawOutlines?.isFree ? null : (this._drawOutlines?.style || "highlight");
  }
  setAbyssTextStyle(next,initial=false) {
    const previous=this.abyssTextStyle;
    if(previous===null || previous===next) return;
    const apply=style=>{
      this._drawOutlines.style=style;
      this.parent?.drawLayer.updateProperties(this._drawId,{abyssLine:this._drawOutlines.abyssLine()});
      this.addToAnnotationStorage();
    };
    if(initial) apply(next);
    else this.addCommands({cmd:()=>apply(next),undo:()=>apply(previous),mustExec:true});
  }
$&`,
  );
  replace(
    'return HighlightOutline.build(boxes, uiManager.direction === "ltr");',
    `
      const outline = HighlightOutline.build(boxes, uiManager.direction === "ltr");
      outline.style=data.abyssTextStyle;
      return outline;`,
  );
  replace(
    'if (data instanceof HighlightAnnotationElement) {\n      const {',
    `$&
        data:{abyssTextStyle},`,
  );
  replace(
    'color: Array.from(color),\n        opacity,\n        quadPoints,',
    `color: Array.from(color || [0,0,0]),
        abyssTextStyle,
        opacity,
        quadPoints,`,
  );
  replace(
    'quadPoints: this._drawOutlines.serializeQuadPoints(this.pageTranslation, this.pageDimensions),',
    `$&
      abyssTextStyle:this.abyssTextStyle,`,
  );
  replace(
    'return this.hasEditedComment || serialized.color.some((c, i) => c !== color[i]);',
    `
    return (this.abyssTextStyle && this.abyssTextStyle!==(this._initialData.abyssTextStyle || "highlight")) ||
      this.hasEditedComment || serialized.color.some((c, i) => c !== color[i]);`,
  );
  replace(
    'opacity: this.opacity,\n      thickness: this._drawingOptions.thickness,\n      quadPoints:',
    `opacity: !this.abyssTextStyle ? this.opacity : this.abyssTextStyle==="highlight" ? (this._initialData?.abyssTextStyle ? 0.4 : this.opacity) : 1,
      thickness: this._drawingOptions.thickness,
      quadPoints:`,
  );
  return source;
}
