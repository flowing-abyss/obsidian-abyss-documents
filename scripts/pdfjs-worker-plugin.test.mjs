import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { adaptPdfjsWorkerSource } from './pdfjs-worker-plugin.mjs';

const worker = readFileSync(
  new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')),
  'utf8',
);

function freeTextWriter() {
  const source = adaptPdfjsWorkerSource(worker);
  const start = source.indexOf(
    'static createNewDict(',
    source.indexOf('class FreeTextAnnotation '),
  );
  const end = source.indexOf('static getPrintData(', start);
  class Dict extends Map {
    setIfNotExists() {}
    setIfArray() {}
    setIfNumber() {}
    setIfDefined(key, value) {
      if (value !== undefined) this.set(key, value);
    }
  }
  // eslint-disable-next-line sonarjs/code-eval -- Exercise the pinned worker's actual dictionary writer with local PDF primitives.
  const Writer = runInNewContext(`(class {${source.slice(start, end)}})`, {
    Dict,
    Name: { get: (value) => value },
    getModificationDate: () => '',
    getPdfColor: () => '',
    stringToAsciiOrUTF16BE: (value) => value,
  });
  return (apRef) => {
    const oldAnnotation = new Dict([['AP', 'old glyphs']]);
    return Writer.createNewDict({ oldAnnotation, value: 'Изменено' }, null, { apRef });
  };
}

it('rejects a changed worker binding for the Invisible flag', () => {
  const changed = worker.replace('this.constructor.name !== "Annotation"', 'true');
  expect(() => adaptPdfjsWorkerSource(changed)).toThrow(/Invisible/u);
});

describe('PDF.js FreeText persistence', () => {
  it('discards the previous appearance if the font cannot encode the edited label', () => {
    const write = freeTextWriter();
    const label = write(null);
    expect(label.get('Contents')).toBe('Изменено');
    expect(label.has('AP')).toBe(false);
    expect(write('replacement').get('AP').get('N')).toBe('replacement');
  });
  it('rejects a changed or duplicated worker binding', () => {
    expect(() => adaptPdfjsWorkerSource('')).toThrow(/FreeText/u);
    expect(() => adaptPdfjsWorkerSource(worker + worker)).toThrow(/FreeText/u);
  });
});

// Two columns reuse a nested form. Only the right column is highlighted.
async function nestedTextFixture() {
  const pdf = await PDFDocument.create();
  const context = pdf.context;
  const page = pdf.addPage([600, 800]);
  const font = context.register(
    context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }),
  );
  const form = (data, resources) =>
    context.register(
      context.flateStream(data, {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 180, 80],
        Resources: resources,
      }),
    );
  const text = form('BT /F1 12 Tf 10 54 Td (First line) Tj 0 -18 Td (Second line) Tj ET', {
    Font: { F1: font },
  });
  const column = form('/Text Do', { XObject: { Text: text } });
  const stream = context.register(
    context.flateStream('q 1 0 0 1 40 400 cm /Column Do Q q 1 0 0 1 310 400 cm /Column Do Q'),
  );
  const mark = context.register(
    context.obj({
      Type: 'Annot',
      Subtype: 'Highlight',
      Rect: [318, 432, 406, 465],
      QuadPoints: [318, 465, 406, 465, 318, 451, 406, 451, 318, 447, 406, 447, 318, 432, 406, 432],
      P: page.ref,
    }),
  );
  page.node.set(context.obj('Resources'), context.obj({ XObject: { Column: column } }));
  page.node.set(context.obj('Contents'), stream);
  page.node.set(context.obj('Annots'), context.obj([mark]));
  return pdf.save();
}

describe('PDF.js highlight text', () => {
  it('caps opaque appearance streams for display without changing stored opacity, printing or other marks', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    const ctx = pdf.context;
    const marks = [
      ['Highlight', 1],
      ['Highlight', 0.17],
      ['Highlight', null],
      ['Underline', 1],
    ];
    const annots = marks.map(([Subtype, opacity], i) => {
      const left = 10 + i * 120;
      const mark = {
        Type: 'Annot',
        Subtype,
        Rect: [left, 10, left + 100, 30],
        QuadPoints: [left, 30, left + 100, 30, left, 10, left + 100, 10],
        C: [0, 1, 0],
        F: 4,
        P: page.ref,
      };
      if (opacity !== null) {
        mark.CA = opacity;
        const ap = ctx.register(
          ctx.stream('/GS gs 0 1 0 rg 0 0 100 20 re f', {
            Subtype: 'Form',
            Type: 'XObject',
            BBox: [0, 0, 100, 20],
            Resources: { ExtGState: { GS: { ca: opacity, BM: 'Multiply' } } },
          }),
        );
        mark.AP = { N: ap };
      }
      return ctx.register(ctx.obj(mark));
    });
    page.node.set(ctx.obj('Annots'), ctx.obj(annots));
    const result = await inspectWorker(
      await pdf.save(),
      `
      const alphas=async intent=>{
        const {fnArray,argsArray}=await page.getOperatorList({intent});
        let alpha=1;
        const values=[];
        fnArray.forEach((op,index)=>{
          if(op===OPS.beginAnnotation)alpha=1;
          if(op===OPS.setGState)for(const [type,value] of argsArray[index][0])if(type==='ca')alpha=value;
          if(op===OPS.endAnnotation)values.push(alpha);
        });
        return values;
      };
      const display=await alphas('display');
      const print=await alphas('print');
      const raw=(await page.getAnnotations()).map(mark=>mark.opacity);
      process.stdout.write(JSON.stringify({display,print,raw}));`,
    );
    expect(result.print).toEqual([1, 0.17, 1, 1]);
    expect(result.raw.slice(0, 3)).toEqual([1, 0.17, 1]);
    expect(result.display).toEqual([0.4, 0.17, 0.4, 1]);
  });

  it('rejects a changed or already patched form binding', () => {
    const changed = worker.replace(
      'stateManager: xObjStateManager,\n                includeMarkedContent,',
      'stateManager: renamed,',
    );
    expect(() => adaptPdfjsWorkerSource(changed)).toThrow(/Form text/u);
    expect(() => adaptPdfjsWorkerSource(adaptPdfjsWorkerSource(worker))).toThrow(/Form text/u);
  });
  it('recovers the marked lines once across reused nested Form XObjects', async () => {
    const [quote, lines] = inspectWorker(
      await nestedTextFixture(),
      `
        const [mark] = await page.getAnnotations();
        const text = await page.getTextContent();
        process.stdout.write(JSON.stringify([mark.overlaidText, text.items.map(item => item.str)]));
`,
    );
    expect(lines).toEqual(['First line', 'Second line', 'First line', 'Second line']);
    expect(quote).toBe('First line\nSecond line');
  });
});

function inspectWorker(input, inspect) {
  // Use an isolated worker so the patched module cannot leak into other PDF tests.
  const script = `
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      import { adaptPdfjsWorkerSource } from './scripts/pdfjs-worker-plugin.mjs';
      import { getDocument,OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
      const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
      registerHooks({
        load(url, context, next) {
          const result = next(url, context);
          if (url !== worker) return result;
          return { ...result, source: adaptPdfjsWorkerSource(result.source.toString()) };
        },
      });
      const task = getDocument({ data: new Uint8Array(readFileSync(0)), verbosity: 0 });
      try {
        const page = await (await task.promise).getPage(1);
        ${inspect}
      } finally {
        await task.destroy();
      }
    `;
  const result = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    input,
    encoding: 'utf8',
  });
  return JSON.parse(result);
}
