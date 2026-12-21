import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { decodePDFRawStream, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { adaptPdfjsWorkerSource } from './pdfjs-worker-plugin.mjs';

// Run the real patched worker in a child so other PDF.js tests keep the stock one.
function saveAndReopen(bytes, changes) {
  const script = `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { AnnotationMode, getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
    import { adaptPdfjsWorkerSource } from './scripts/pdfjs-worker-plugin.mjs';
    const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    registerHooks({
      load(url, context, next) {
        const result = next(url, context);
        if (url !== worker) return result;
        return { ...result, source: adaptPdfjsWorkerSource(result.source.toString()) };
      },
    });
    const { input, changes } = JSON.parse(readFileSync(0, 'utf8'));
    const open = data => getDocument({ data: new Uint8Array(data), verbosity: 0 });
    const first = open(Buffer.from(input, 'base64'));
    const pdf = await first.promise;
    for (const change of changes) {
      pdf.annotationStorage.setValue('pdfjs_internal_editor_' + change.abyssId, change);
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
