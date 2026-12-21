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
  it('rejects a changed or already patched form binding', () => {
    const changed = worker.replace(
      'stateManager: xObjStateManager,\n                includeMarkedContent,',
      'stateManager: renamed,',
    );
    expect(() => adaptPdfjsWorkerSource(changed)).toThrow(/Form text/u);
    expect(() => adaptPdfjsWorkerSource(adaptPdfjsWorkerSource(worker))).toThrow(/Form text/u);
  });
  it('recovers the marked lines once across reused nested Form XObjects', async () => {
    // Use an isolated worker so the patched module cannot leak into other PDF tests.
    const script = `
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      import { adaptPdfjsWorkerSource } from './scripts/pdfjs-worker-plugin.mjs';
      import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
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
        const [mark] = await page.getAnnotations();
        const text = await page.getTextContent();
        process.stdout.write(JSON.stringify([mark.overlaidText, text.items.map(item => item.str)]));
      } finally {
        await task.destroy();
      }
    `;
    const result = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      input: await nestedTextFixture(),
      encoding: 'utf8',
    });
    const [quote, lines] = JSON.parse(result);
    expect(lines).toEqual(['First line', 'Second line', 'First line', 'Second line']);
    expect(quote).toBe('First line\nSecond line');
  });
});
