// Serialized into the pinned PDF.js worker at build time. All PDF primitives
// below come from that module. Reuse MarkupAnnotation's object allocation,
// replacement, encryption, print and incremental update paths.
export function createMarkupClass() {
  const subtypes = new Map([
    ['area', 'Square'],
    ['rectangle', 'Square'],
    ['ellipse', 'Circle'],
    ['arrow', 'Line'],
    ['text-note', 'Text'],
    ['highlight', 'Highlight'],
    ['underline', 'Underline'],
    ['strikeout', 'StrikeOut'],
  ]);
  const numbers = (...values) => values.map(core_utils_numberToString).join(' ');

  function arrowPath([x, y, endX, endY]) {
    const length = Math.hypot(endX - x, endY - y);
    const scale = Math.min(1, 9 / length);
    const dx = (endX - x) * scale,
      dy = (endY - y) * scale;
    const left = numbers(endX - dx - dy / 2, endY - dy + dx / 2);
    const right = numbers(endX - dx + dy / 2, endY - dy - dx / 2);
    const shaftEnd = numbers(endX - dx / 2, endY - dy / 2);
    const tip = numbers(endX, endY);
    return `${numbers(x, y)} m ${shaftEnd} l S ${left} m ${tip} l ${right} l h f`;
  }

  function textLines(quadPoints, strike) {
    const lines = [];
    for (let i = 0; i < quadPoints.length; i += 8) {
      // PDF.js uses Z-order, top left/right followed by bottom left/right.
      const [x0, y0, x1, y1, x2, y2, x3, y3] = quadPoints.slice(i, i + 8);
      const offset = strike ? 0.5 : Math.min(0.5, 1 / Math.hypot(x0 - x2, y0 - y2));
      const start = numbers(x2 + (x0 - x2) * offset, y2 + (y0 - y2) * offset);
      const end = numbers(x3 + (x1 - x3) * offset, y3 + (y1 - y3) * offset);
      lines.push(`${start} m ${end} l`);
    }
    return `1 w ${lines.join(' ')} S`;
  }

  function ellipsePath(x, y, rx, ry) {
    // Cubic arcs in page coordinates keep stroke width constant at any aspect ratio.
    const dx = rx * 0.55228475,
      dy = ry * 0.55228475;
    return [
      numbers(x + rx, y),
      'm',
      numbers(x + rx, y + dy, x + dx, y + ry, x, y + ry),
      'c',
      numbers(x - dx, y + ry, x - rx, y + dy, x - rx, y),
      'c',
      numbers(x - rx, y - dy, x - dx, y - ry, x, y - ry),
      'c',
      numbers(x + dx, y - ry, x + rx, y - dy, x + rx, y),
      'c S',
    ].join(' ');
  }

  function shapePath({ abyssKind, rect, lineCoordinates, quadPoints }) {
    const [x, y, right, top] = rect;
    const w = right - x,
      h = top - y;
    const inset = Math.min(1, w / 4, h / 4);
    switch (abyssKind) {
      case 'arrow':
        return arrowPath(lineCoordinates);
      case 'underline':
      case 'strikeout':
        return textLines(quadPoints, abyssKind === 'strikeout');
      case 'ellipse':
        return ellipsePath(x + w / 2, y + h / 2, w / 2 - inset, h / 2 - inset);
      case 'text-note':
        return `${numbers(w / 20, 0, 0, h / 20, x, y)} cm
          1 1 m 14 1 l 19 6 l 19 19 l 1 19 l h f
          0.2 G 1 w 1 1 m 14 1 l 19 6 l 19 19 l 1 19 l h S
          14 1 m 14 6 l 19 6 l 4 14 m 16 14 l 4 10 m 13 10 l S`;
      default:
        return `${abyssKind === 'area' ? '[4 3] 0 d ' : ''}${numbers(x + inset, y + inset, w - 2 * inset, h - 2 * inset)} re S`;
    }
  }

  function textOutlines(quads) {
    const outlines = [];
    for (let i = 0; i < quads.length; i += 8) {
      const [a, b, c, d, e, f, g, h] = quads.slice(i, i + 8);
      outlines.push([a, b, c, d, g, h, e, f]);
    }
    return outlines;
  }

  function validNumbers(values, count) {
    return isNumberArray(values, count) && values.every(Number.isFinite);
  }

  function isTextStyle(kind) {
    return kind === 'underline' || kind === 'strikeout' || kind === 'highlight';
  }

  function validGeometry(kind, rect, line, quads) {
    if (!validNumbers(rect, 4) || rect[2] <= rect[0] || rect[3] <= rect[1]) return false;
    if (kind === 'arrow') return validNumbers(line, 4);
    if (!isTextStyle(kind)) return true;
    return validNumbers(quads, null) && quads.length > 0 && quads.length % 8 === 0;
  }

  return class extends MarkupAnnotation {
    static restricted(flags) {
      const restricted =
        AnnotationFlag.HIDDEN |
        AnnotationFlag.INVISIBLE |
        AnnotationFlag.NOVIEW |
        AnnotationFlag.LOCKED |
        AnnotationFlag.LOCKEDCONTENTS |
        AnnotationFlag.READONLY;
      return (flags & restricted) !== 0;
    }

    static owns(dict, subtype) {
      const kind = dict.get('AbyssKind')?.name;
      if (!kind || this.restricted(dict.get('F'))) return false;
      return (
        subtypes.has(kind) &&
        subtypes.get(kind) === subtype &&
        typeof dict.get('NM') === 'string' &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(
          dict.get('NM'),
        ) &&
        validNumbers(dict.getArray('C'), 3) &&
        validGeometry(kind, dict.getArray('Rect'), dict.getArray('L'), dict.getArray('QuadPoints'))
      );
    }

    // Check both identities before PDF.js resolves an edit or frees a deleted object.
    static async checkTarget(page, change) {
      const current = (await page._parsedAnnotations).find((a) => a.ref?.toString() === change.id);
      const previous = current?.data.abyssKind;
      const compatible =
        previous === change.abyssKind || (isTextStyle(previous) && isTextStyle(change.abyssKind));
      if (!compatible || !previous || current.data.abyssId !== change.abyssId) {
        throw new Error('PDF markup no longer matches the original annotation.');
      }
    }

    constructor(params) {
      super(params);
      const { dict } = params;
      this.data.abyssKind = dict.get('AbyssKind').name;
      this.data.abyssId = stringToPDFString(dict.get('NM'));
      const span = dict.get('AbyssSpan');
      if (validNumbers(span, 2)) this.data.abyssSpan = span;
      const quote = dict.get('AbyssQuote');
      if (typeof quote === 'string') this.data.abyssQuote = stringToPDFString(quote);
      // Keep skewed Z-order quads intact. PDF.js otherwise takes their bounding boxes.
      if (dict.has('QuadPoints')) this.data.quadPoints = dict.getArray('QuadPoints');
      // LineAnnotation normalizes /L as a rectangle, reversing some arrows.
      if (dict.has('L')) this.data.lineCoordinates = lookupRect(dict.getArray('L'), null);
      this.data.noHTML = true;
    }

    // The reader paints its own interactive overlay. Leave viewable (metadata)
    // and printable (embedded appearance) unchanged.
    mustBeViewed() {
      return false;
    }

    static createNewDict(annotation, xref, { ap, apRef }) {
      const { abyssKind, abyssId, abyssQuote, rect, color, comment, oldAnnotation } = annotation;
      const dict = oldAnnotation || new Dict(xref);
      dict.setIfName('Type', 'Annot');
      dict.set('Subtype', Name.get(subtypes.get(abyssKind)));
      if (isTextStyle(abyssKind)) dict.set('CA', abyssKind === 'highlight' ? 0.4 : 1);
      dict.setIfName('AbyssKind', abyssKind);
      dict.set('NM', stringToAsciiOrUTF16BE(abyssId));
      dict.set('Rect', rect);
      dict.set('C', getPdfColorArray(color));
      dict.setIfNotExists('F', AnnotationFlag.PRINT);
      const modified = `D:${getModificationDate()}Z`;
      dict.setIfNotExists('CreationDate', modified);
      dict.set('M', modified);
      dict.set('Contents', stringToAsciiOrUTF16BE(comment));
      dict.delete('RC');
      dict.setIfDefined('AbyssQuote', stringToAsciiOrUTF16BE(abyssQuote));
      dict.setIfArray('AbyssSpan', annotation.abyssSpan);
      dict.setIfArray('QuadPoints', annotation.quadPoints);
      dict.set('Border', abyssKind === 'area' ? [0, 0, 2, [4, 3]] : [0, 0, 2]);
      if (abyssKind === 'arrow') {
        dict.set('L', annotation.lineCoordinates);
        dict.set('LE', [Name.get('None'), Name.get('ClosedArrow')]);
        dict.set('IC', getPdfColorArray(color));
      }
      if (abyssKind === 'text-note') dict.setIfName('Name', 'Note');
      const appearance = new Dict(xref);
      appearance.set('N', apRef || ap);
      dict.set('AP', appearance);
      return dict;
    }

    // getQuadPoints normalizes each line to a box for the display editor.
    // Text markup cannot be dragged, so retain the original PDF coordinates
    // and author. Only the appearance needs a consistent Z ordering.
    static restoreTextGeometry(annotation, dict) {
      const rect = dict.getArray('Rect');
      const quads = dict.getArray('QuadPoints');
      if (!validGeometry(annotation.abyssTextStyle, rect, null, quads)) return;
      annotation.rect = rect;
      annotation.quadPoints = quads;
      if (dict.has('T')) delete annotation.user;
      const paint = quads.slice();
      for (let i = 0; i < paint.length; i += 8) {
        const [a, b, c, d, e, f, g, h] = paint.slice(i, i + 8);
        // Counterclockwise PDF order starts at bottom left and ends at top left.
        if ((c - a) * (g - e) + (d - b) * (h - f) < 0) paint.splice(i, 8, g, h, e, f, a, b, c, d);
      }
      if (annotation.abyssTextStyle === 'highlight') annotation.outlines = textOutlines(paint);
      else annotation.lineQuads = paint;
    }

    static textLineStream(annotation, xref) {
      const { color, rect, quadPoints, abyssTextStyle } = annotation;
      const drawing = `q ${getPdfColor(color, false)} ${textLines(annotation.lineQuads ?? quadPoints, abyssTextStyle === 'strikeout')} Q`;
      return this.stream(drawing, rect, xref);
    }

    static createNewAppearanceStream(annotation, xref) {
      const { abyssKind, abyssId, color, rect, lineCoordinates, quadPoints } = annotation;
      if (
        !subtypes.has(abyssKind) ||
        !abyssId ||
        !validNumbers(color, 3) ||
        !validGeometry(abyssKind, rect, lineCoordinates, quadPoints)
      ) {
        throw new Error('Invalid PDF markup data.');
      }
      if (abyssKind === 'highlight') {
        const outlines = textOutlines(quadPoints);
        return HighlightAnnotation.createNewAppearanceStream(
          { ...annotation, outlines, opacity: 0.4 },
          xref,
        );
      }
      const drawing = `q 2 w 1 J 1 j ${getPdfColor(color, false)} ${getPdfColor(color, true)} ${shapePath(annotation)} Q`;
      return this.stream(drawing, rect, xref);
    }

    static stream(drawing, rect, xref) {
      const stream = new Dict(xref);
      stream.setIfName('Type', 'XObject');
      stream.setIfName('Subtype', 'Form');
      stream.set('BBox', rect);
      stream.set('Resources', new Dict(xref));
      stream.set('Length', drawing.length);
      return new StringStream(drawing, stream);
    }
  };
}
