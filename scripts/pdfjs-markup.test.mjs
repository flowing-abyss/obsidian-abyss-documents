import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { decodePDFRawStream, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { adaptPdfjsWorkerSource } from './pdfjs-worker-plugin.mjs';

// Run the real patched worker in a child so other PDF.js tests keep the stock one.
function saveAndReopen(bytes, changes) {
  const script = `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { AnnotationMode, getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
    import { transformSync } from 'esbuild';
    import { compactPdfjsWorker } from './scripts/pdfjs-worker-plugin.mjs';
    const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    registerHooks({
      load(url, context, next) {
        const result = next(url, context);
        if (url !== worker) return result;
        return { ...result, source: compactPdfjsWorker(result.source.toString(),transformSync) };
      },
    });
    const { input, changes } = JSON.parse(readFileSync(0, 'utf8'));
    const open = data => getDocument({ data: new Uint8Array(data), verbosity: 0 });
    const first = open(Buffer.from(input, 'base64'));
    const pdf = await first.promise;
    for (const change of changes) {
      pdf.annotationStorage.setValue('pdfjs_internal_editor_' + change.abyssId + '@' + change.pageIndex, change);
    }
    let saved;
    try {
      saved = await pdf.saveDocument();
    } catch (error) {
      await first.destroy();
      process.stdout.write(JSON.stringify({ error: error.message }));
      process.exit(0);
    }
    const pending = await (await pdf.getPage(1)).getOperatorList({
      intent: 'print', annotationMode: AnnotationMode.ENABLE_STORAGE,
    });
    await first.destroy();
    const second = open(saved);
    const page = await (await second.promise).getPage(1);
    const annotations = await page.getAnnotations({ intent: 'display' });
    async function painted(intent) {
      const ops = await page.getOperatorList({ intent });
      return ops.argsArray.filter((_, i) => ops.fnArray[i] === OPS.beginAnnotation).map(args => args[0]);
    }
    const result = {
      annotations,
      secondPage: (await second.promise).numPages > 1 ? await (await (await second.promise).getPage(2)).getAnnotations() : [],
      display: await painted('display'),
      print: await painted('print'),
      pendingPrint: pending.fnArray.filter(fn => fn === OPS.beginAnnotation).length,
      output: Buffer.from(saved).toString('base64'),
    };
    process.stdout.write(JSON.stringify(result, (_, value) => ArrayBuffer.isView(value) ? Array.from(value) : value));
    await second.destroy();
  `;
  const result = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    input: JSON.stringify({ input: Buffer.from(bytes).toString('base64'), changes }),
    encoding: 'utf8',
  });
  const { output, ...data } = JSON.parse(result);
  if (data.error) throw new Error(data.error);
  return { ...data, bytes: Buffer.from(output, 'base64') };
}

const quads = [20, 70, 90, 70, 20, 60, 90, 60, 20, 50, 80, 52, 20, 40, 80, 42];
const quote = 'Две строки\n第二行';
const arrow = [90, 30, 20, 70];
const cases = [
  ['area', 5, 'Square', {}, '[4 3] 0 d 11 21 88 58 re S'],
  ['rectangle', 5, 'Square', {}, 're S'],
  ['ellipse', 6, 'Circle', {}, '99 50 m 99 66.02'],
  ['arrow', 4, 'Line', { lineCoordinates: arrow }, '20 70 l'],
  ['text-note', 1, 'Text', {}, ' f'],
  [
    'underline',
    10,
    'Underline',
    { quadPoints: quads, abyssQuote: quote },
    '20 61 m 90 61 l 20 41 m 80 43 l',
  ],
  [
    'strikeout',
    12,
    'StrikeOut',
    { quadPoints: quads, abyssQuote: quote },
    '20 65 m 90 65 l 20 45 m 80 47 l',
  ],
];
const changes = cases.map(([abyssKind, annotationType, , geometry], index) => ({
  abyssKind,
  annotationType,
  ...geometry,
  abyssId: `fa78485a-07f4-4af3-b487-2034323ce79${index}`,
  rect: [10, 20, 100, 80],
  color: [255, 0, 0],
  comment: 'Заметка (📝)\n漢字',
  pageIndex: 0,
}));

describe('incremental PDF markup', () => {
  let input, reopened, dictionaries;
  beforeAll(async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([200, 200]);
    const external = pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Square',
      Rect: [100, 100, 150, 150],
      F: 4,
      Border: [0, 0, 2],
      C: [1, 0, 0],
      NM: PDFString.of('external'),
      Contents: PDFString.of('Untouched'),
    });
    page.node.addAnnot(pdf.context.register(external));
    input = await pdf.save();
    reopened = saveAndReopen(input, changes);
    const saved = await PDFDocument.load(new Uint8Array(reopened.bytes));
    dictionaries = saved
      .getPage(0)
      .node.Annots()
      .asArray()
      .map((ref) => saved.context.lookup(ref));
  });

  it('honors Invisible only for unknown subtypes in the minified worker', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([200, 200]);
    for (const [subtype, flags] of [
      ['UnknownMark', 1],
      ['OtherMark', 0],
      ['Square', 1],
    ]) {
      const mark = pdf.context.obj({
        Type: 'Annot',
        Subtype: subtype,
        Rect: [10, 20, 100, 80],
        F: flags,
      });
      page.node.addAnnot(pdf.context.register(mark));
    }
    const { annotations } = saveAndReopen(await pdf.save(), []);
    expect(annotations.map((mark) => mark.subtype)).toEqual(['OtherMark', 'Square']);
  });

  it('keeps protected Ink on the page when erasing editable strokes', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([200, 200]);
    const changes = [644, 68, 4].map((flags, i) => {
      const x = 10 + i * 20;
      const ref = pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Ink',
          F: flags,
          Rect: [x, 10, x + 12, 30],
          C: [1, 0, 0],
          InkList: [[x, 10, x + 10, 25]],
        }),
      );
      page.node.addAnnot(ref);
      return { id: `${ref.objectNumber}R`, deleted: true, pageIndex: 0, annotationType: 15 };
    });
    const input = await pdf.save();
    const opened = saveAndReopen(input, []);
    expect(opened.annotations.map((a) => a.isEditable)).toEqual([false, false, true]);
    const editable = changes.filter((_, i) => opened.annotations[i].isEditable);
    const erased = saveAndReopen(input, editable);
    expect(erased.display).toEqual(changes.slice(0, 2).map((c) => c.id));
    expect(erased.annotations.map((a) => a.inkLists)).toEqual(
      opened.annotations.slice(0, 2).map((a) => a.inkLists),
    );
    expect(() => saveAndReopen(input, [changes[0]])).toThrow(/protected annotation/iu);
  });

  it('appends changes and leaves only unmanaged artwork to the display canvas', () => {
    expect(reopened.bytes.subarray(0, input.length)).toEqual(Buffer.from(input));
    const [external] = reopened.annotations;
    expect(external).toMatchObject({ noHTML: false, contentsObj: { str: 'Untouched' } });
    expect(external.abyssKind).toBeUndefined();
    expect(reopened.display).toEqual([external.id]);
    expect(reopened.print).toHaveLength(8);
    expect(reopened.pendingPrint).toBe(8);
    expect(reopened.print).toEqual(reopened.annotations.map((a) => a.id));
  });

  it.each(cases)(
    'writes a standard %s annotation and reopens its geometry',
    (kind, type, subtype, geometry, paint) => {
      const change = changes.find((c) => c.abyssKind === kind);
      const mark = reopened.annotations.find((a) => a.abyssId === change.abyssId);
      expect(mark).toMatchObject({
        abyssKind: kind,
        annotationType: type,
        subtype,
        noHTML: true,
        rect: change.rect,
        color: change.color,
        contentsObj: { str: change.comment },
        ...geometry,
      });

      const dict = dictionaries.find(
        (d) => d.get(PDFName.of('NM'))?.decodeText() === change.abyssId,
      );
      expect(dict.get(PDFName.of('Subtype')).decodeText()).toBe(subtype);
      expect(dict.get(PDFName.of('Contents')).decodeText()).toBe(change.comment);
      expect(dict.get(PDFName.of('Rect')).asRectangle()).toEqual({
        x: 10,
        y: 20,
        width: 90,
        height: 60,
      });
      if (geometry.quadPoints) {
        expect(
          dict
            .get(PDFName.of('QuadPoints'))
            .asArray()
            .map((n) => n.asNumber()),
        ).toEqual(quads);
      }
      if (kind === 'arrow') {
        expect(
          dict
            .get(PDFName.of('L'))
            .asArray()
            .map((n) => n.asNumber()),
        ).toEqual(arrow);
        expect(
          dict
            .get(PDFName.of('LE'))
            .asArray()
            .map((n) => n.decodeText()),
        ).toEqual(['None', 'ClosedArrow']);
      }
      const stream = dict.lookup(PDFName.of('AP')).lookup(PDFName.of('N'));
      expect(stream.dict.get(PDFName.of('Subtype')).decodeText()).toBe('Form');
      const drawing = Buffer.from(decodePDFRawStream(stream).decode()).toString();
      expect(drawing).toContain(paint);
      if (kind === 'arrow') {
        // A round line cap at the endpoint would stick out beyond the filled head.
        expect(drawing).not.toContain('20 70 l S');
        expect(drawing).toContain('h f');
      }
    },
  );

  it('changes a managed line to a translucent standard highlight and back, preserving the PDF identity', async () => {
    const previous = changes.find((change) => change.abyssKind === 'underline');
    const original = reopened.annotations.find((mark) => mark.abyssKind === 'underline');
    const highlight = { ...previous, id: original.id, abyssKind: 'highlight', annotationType: 9 };
    const saved = saveAndReopen(reopened.bytes, [highlight]);
    const mark = saved.annotations.find((a) => a.id === original.id);
    expect(mark).toMatchObject({
      abyssKind: 'highlight',
      abyssId: previous.abyssId,
      quadPoints: quads,
      abyssQuote: quote,
    });
    const pdf = await PDFDocument.load(new Uint8Array(saved.bytes));
    const dict = pdf.context.lookup(
      pdf.getPage(0).node.Annots().get(reopened.annotations.indexOf(original)),
    );
    expect(dict.get(PDFName.of('Subtype')).toString()).toBe('/Highlight');
    expect(dict.get(PDFName.of('CA')).asNumber()).toBeCloseTo(0.4);
    const strike = saveAndReopen(saved.bytes, [
      { ...highlight, abyssKind: 'strikeout', annotationType: 12 },
    ]);
    expect(strike.annotations.find((a) => a.id === original.id)).toMatchObject({
      abyssKind: 'strikeout',
      quadPoints: quads,
    });
  });

  it('edits third-party text markup in place without claiming its name or dropping its comment', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([200, 200]);
    const ref = pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Underline',
        Rect: [10, 20, 100, 80],
        QuadPoints: quads,
        F: 4,
        C: [0, 1, 0],
        NM: PDFString.of('other-reader'),
        T: PDFString.of('Reviewer'),
        Contents: PDFString.of('review'),
      }),
    );
    page.node.addAnnot(ref);
    const input = await pdf.save();
    const id = `${ref.objectNumber}R`;
    expect(saveAndReopen(input, []).annotations[0]).toMatchObject({
      id,
      annotationType: 10,
      isEditable: true,
    });
    const edit = {
      id,
      annotationType: 9,
      abyssTextStyle: 'strikeout',
      pageIndex: 0,
      color: [0, 255, 0],
      opacity: 1,
      user: 'Editor',
      rect: [20, 40, 90, 70],
      // The display editor normalizes a tilted line to its bounding box.
      quadPoints: [20, 70, 90, 70, 20, 60, 90, 60, 20, 52, 80, 52, 20, 40, 80, 40],
      outlines: [[20, 70, 90, 70, 90, 60, 20, 60]],
    };
    const saved = saveAndReopen(input, [edit]);
    expect(saved.annotations[0]).toMatchObject({
      id,
      annotationType: 12,
      isEditable: true,
      contentsObj: { str: 'review' },
    });
    const next = await PDFDocument.load(new Uint8Array(saved.bytes));
    const dict = next.context.lookup(ref);
    expect(dict.get(PDFName.of('NM')).decodeText()).toBe('other-reader');
    expect(
      dict
        .get(PDFName.of('QuadPoints'))
        .asArray()
        .map((n) => n.asNumber()),
    ).toEqual(quads);
    expect(
      dict
        .get(PDFName.of('Rect'))
        .asArray()
        .map((n) => n.asNumber()),
    ).toEqual([10, 20, 100, 80]);
    expect(dict.get(PDFName.of('T')).decodeText()).toBe('Reviewer');
    expect(dict.has(PDFName.of('AbyssKind'))).toBe(false);
    const reverted = saveAndReopen(saved.bytes, [
      { ...edit, abyssTextStyle: 'highlight', opacity: 0.4 },
    ]);
    expect(reverted.annotations[0]).toMatchObject({
      id,
      annotationType: 9,
      contentsObj: { str: 'review' },
    });
  });
  it('edits in place and deletes only the selected object', () => {
    const [external, area, rectangle] = reopened.annotations;
    expect(area?.abyssKind).toBe('area');
    expect(rectangle?.abyssKind).toBe('rectangle');
    const next = saveAndReopen(reopened.bytes, [
      { ...changes[0], id: area.id, color: [0, 255, 0], comment: '変更', rect: [2, 4, 100, 100] },
      { ...changes[1], id: rectangle.id, deleted: true },
    ]);
    expect(next.annotations).toHaveLength(7);
    expect(next.annotations[0]).toEqual(external);
    expect(next.annotations[1]).toMatchObject({
      id: area.id,
      abyssId: area.abyssId,
      color: [0, 255, 0],
      contentsObj: { str: '変更' },
      rect: [2, 4, 100, 100],
    });
    expect(next.annotations.some((a) => a.id === rectangle.id)).toBe(false);
  });

  it('refuses to overwrite a foreign annotation when its object number is reused', () => {
    const [external] = reopened.annotations;
    expect(() => saveAndReopen(reopened.bytes, [{ ...changes[0], id: external.id }])).toThrow(
      /markup/i,
    );
  });

  it('refuses to delete a different annotation under a stale object number', () => {
    const [, area] = reopened.annotations;
    expect(() =>
      saveAndReopen(reopened.bytes, [
        { ...changes[0], id: area.id, abyssId: changes[1].abyssId, deleted: true },
      ]),
    ).toThrow(/markup/i);
  });

  it('rejects incomplete text geometry before generating an invalid appearance', () => {
    expect(() => saveAndReopen(input, [{ ...changes[5], quadPoints: [1, 2, 3, 4] }])).toThrow(
      /markup/i,
    );
  });

  it('rejects a worker with a changed save binding', () => {
    const source = readFileSync(
      new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')),
      'utf8',
    );
    const changed = source.replace(
      'if (!annotation.appearanceRef && !baseFontRef)',
      'if (!baseFontRef)',
    );
    expect(() => adaptPdfjsWorkerSource(changed)).toThrow(/markup/i);
  });
});

describe('embedded Skim text comments', () => {
  const comment = 'Изменено в Skim — Café [[Notes]]';
  const contents = PDFName.of('Contents');
  const privateContents = PDFName.of('SkimContents');
  let input, ref, both;

  beforeAll(async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([200, 200]);
    // skimpdf 1.4.7 embed emits a UTF-16BE string without Type, Contents or Popup.
    function add(subtype, fields = {}) {
      const dict = pdf.context.obj({
        Subtype: subtype,
        Rect: [10, 20, 100, 80],
        QuadPoints: quads,
        F: 4,
        C: [1, 1, 0],
        SkimContents: PDFHexString.fromText(comment),
        ...fields,
      });
      const target = pdf.context.register(dict);
      page.node.addAnnot(target);
      return target;
    }
    ref = add('Highlight');
    add('Underline');
    add('StrikeOut', { F: 132 });
    both = add('Highlight', { Contents: PDFString.of('Standard') });
    add('Highlight', { Contents: PDFString.of('') });
    add('Highlight', { SkimContents: PDFName.of('NotText') });
    add('FreeText');
    input = await pdf.save();
  });

  async function save(change, target = ref) {
    const id = `${target.objectNumber}R`;
    const edit = {
      id,
      annotationType: 9,
      abyssTextStyle: 'highlight',
      pageIndex: 0,
      color: [255, 255, 0],
      opacity: 0.4,
      rect: [10, 20, 100, 80],
      quadPoints: quads,
      ...change,
    };
    const saved = saveAndReopen(input, [edit]);
    const pdf = await PDFDocument.load(new Uint8Array(saved.bytes));
    return {
      mark: saved.annotations.find((mark) => mark.id === id),
      dict: pdf.context.lookup(target),
    };
  }

  it('reads private text only when standard contents are absent and preserves locks and bytes', () => {
    const opened = saveAndReopen(input, []);
    expect(opened.bytes).toEqual(Buffer.from(input));
    expect(opened.annotations).toMatchObject([
      { subtype: 'Highlight', isEditable: true, contentsObj: { str: comment } },
      { subtype: 'Underline', isEditable: true, contentsObj: { str: comment } },
      { subtype: 'StrikeOut', isEditable: false, contentsObj: { str: comment } },
      { contentsObj: { str: 'Standard' } },
      { contentsObj: { str: '' } },
      { contentsObj: { str: '' } },
      { subtype: 'FreeText', contentsObj: { str: '' } },
    ]);
  });

  it('keeps the original private string on a style-only edit', async () => {
    const { mark, dict } = await save({ abyssTextStyle: 'underline', opacity: 1 });
    expect(dict.has(contents)).toBe(false);
    expect(dict.get(privateContents).decodeText()).toBe(comment);
    expect(mark).toMatchObject({ subtype: 'Underline', contentsObj: { str: comment } });
  });

  it('replaces the private string with the edited standard comment', async () => {
    const popup = { contents: 'Обновлено 📝', deleted: false, rect: [201, 0, 381, 100] };
    const { mark, dict } = await save({ popup });
    expect(dict.get(contents).decodeText()).toBe(popup.contents);
    expect(dict.has(privateContents)).toBe(false);
    expect(mark.contentsObj.str).toBe(popup.contents);
  });

  it.each(['SkimContents only', 'both keys'])(
    'does not resurrect a cleared comment when reopened with %s in the original',
    async (source) => {
      const target = source === 'both keys' ? both : ref;
      const { mark, dict } = await save({ popup: { deleted: true, contents: '' } }, target);
      expect(dict.has(contents)).toBe(false);
      expect(dict.has(privateContents)).toBe(false);
      expect(mark.contentsObj.str).toBe('');
    },
  );

  it('rejects a worker with a changed comment reader', () => {
    const source = readFileSync(
      new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')),
      'utf8',
    );
    const changed = source.replace(
      'this.setContents(dict.get("Contents"));',
      'this.setContents(null);',
    );
    expect(() => adaptPdfjsWorkerSource(changed)).toThrow(/markup/i);
  });
});

it('round trips linked highlight fragments as standard objects on distinct pages', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  pdf.addPage([200, 200]);
  const parts = [0, 1].map((pageIndex) => ({
    ...changes[5],
    pageIndex,
    abyssKind: 'highlight',
    annotationType: 9,
    abyssSpan: [pageIndex, 2],
  }));
  const result = saveAndReopen(await pdf.save(), parts);
  expect(result.annotations).toMatchObject([
    { abyssSpan: [0, 2], abyssKind: 'highlight', abyssQuote: quote },
  ]);
  expect(result.secondPage).toMatchObject([
    { abyssSpan: [1, 2], abyssKind: 'highlight', abyssQuote: quote },
  ]);
  const changed = saveAndReopen(
    result.bytes,
    parts.map((p, i) => ({
      ...p,
      id: [result.annotations, result.secondPage][i][0].id,
      comment: 'edited',
    })),
  );
  for (const page of [changed.annotations, changed.secondPage])
    expect(page).toMatchObject([{ contentsObj: { str: 'edited' } }]);
});
