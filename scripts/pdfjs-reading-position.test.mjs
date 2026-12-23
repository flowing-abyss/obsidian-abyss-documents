import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { adaptPdfjsCoreSource } from './pdfjs-core-plugin.mjs';
import { adaptPdfjsWorkerSource } from './pdfjs-worker-plugin.mjs';

// Keep the patched PDF.js and its in-process worker isolated from the stock test runtime.
function exercise(input, stockWorker = false) {
  const script = `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { transformSync } from 'esbuild';
    import { adaptPdfjsCoreSource } from './scripts/pdfjs-core-plugin.mjs';
    import { compactPdfjsWorker } from './scripts/pdfjs-worker-plugin.mjs';
    import { readPdfReadingPosition, savePdfWithPosition } from './src/adapters/pdf/pdf-reading-position.ts';
    const core = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs');
    const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    globalThis.pageSaves = 0;
    registerHooks({
      load(url, context, next) {
        const result = next(url, context);
        if (url === core) return {...result, source: adaptPdfjsCoreSource(result.source.toString())};
        if (url !== worker || ${stockWorker}) return result;
        const instrumented = result.source.toString().replace('return page.save(handler,', 'globalThis.pageSaves++; return page.save(handler,');
        return {...result, source: compactPdfjsWorker(instrumented, transformSync)};
      },
    });
    const { getDocument } = await import(core);
    const open = data => getDocument({data: new Uint8Array(data), verbosity: 0});
    const task = open(readFileSync(0));
    const pdf = await task.promise;
    const position = await readPdfReadingPosition(pdf);
    const result = { writable: position.writable, initial: position.location };
    const storage = pdf.annotationStorage;
    storage.setValue('pdfjs_internal_editor_1', {
      abyssKind: 'text-note', annotationType: 1, pageIndex: 0,
      abyssId:'fa78485a-07f4-4af3-b487-2034323ce790', rect:[10,20,40,50],
      color:[255,0,0], comment:'Заметка'
    });
    const json = position.writable
      ? position.encode({pageIndex: 1, coordinateSpace:'page-points-top-left', y:184.5})
      : '{"version":1,"page":2}';
    try {
      Object.defineProperty(pdf._transport, 'annotationStorage', {
        configurable:true, get(){ throw new Error('Position save touched annotation storage'); }
      });
      const bytes = await savePdfWithPosition(pdf, json, true);
      result.only = Buffer.from(bytes).toString('base64');
      result.onlyPageSaves = globalThis.pageSaves;
      const reopened = open(bytes);
      try {
        result.reopened = (await readPdfReadingPosition(await reopened.promise)).location;
      } finally {
        await reopened.destroy();
      }
    } catch (error) {
      result.error = error.message;
    } finally {
      Object.defineProperty(pdf._transport, 'annotationStorage', {value: storage});
    }
    try {
      if (!result.error) {
        const combined = await savePdfWithPosition(pdf, json, false);
        result.combined = Buffer.from(combined).toString('base64');
        result.pageSaves = globalThis.pageSaves;
      }
    } finally {
      await task.destroy();
    }
    process.stdout.write(JSON.stringify(result));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      input,
      encoding: 'utf8',
    }),
  );
}

const xmp =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>';

async function fixture(useObjectStreams, info) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage();
  pdf.addPage();
  const context = pdf.context;
  if (info) context.trailerInfo.Info = context.register(context.obj(info));
  const packet = context.stream(xmp, { Type: 'Metadata', Subtype: 'XML' });
  pdf.catalog.set(PDFName.of('Metadata'), context.register(packet));
  return pdf.save({ useObjectStreams });
}

describe('PDF.js incremental reading position', () => {
  it.each([true, false])(
    'appends a new Info dictionary without scanning pages (xref stream: %s)',
    async (stream) => {
      const input = await fixture(stream);
      const saved = exercise(input);
      expect(saved.error).toBeUndefined();
      expect(saved).toMatchObject({
        writable: true,
        initial: null,
        onlyPageSaves: 0,
        pageSaves: 2,
        reopened: { pageIndex: 1, coordinateSpace: 'page-points-top-left', y: 184.5 },
      });
      const bytes = Buffer.from(saved.only, 'base64');
      expect(bytes.subarray(0, input.length)).toEqual(Buffer.from(input));
      const pdf = await PDFDocument.load(new Uint8Array(bytes), { updateMetadata: false });
      expect(pdf.getPage(0).node.Annots()).toBeUndefined();
      const info = pdf.context.lookup(pdf.context.trailerInfo.Info);
      expect(info.keys()).toEqual([PDFName.of('ReadingPosition')]);
      expect(info.lookup(PDFName.of('ReadingPosition')).decodeText()).toBe(
        '{"version":1,"page":2,"y":184.5}',
      );
      const packet = pdf.catalog.lookup(PDFName.of('Metadata'));
      expect(Buffer.from(packet.getContents()).toString()).toBe(xmp);
    },
  );

  it.each([true, false])(
    'keeps existing Info entries and writes pending edits with the position (xref stream: %s)',
    async (stream) => {
      const saved = exercise(
        await fixture(stream, {
          Title: PDFHexString.fromText('Книга 🗺'),
          Trapped: 'False',
          Other: PDFString.of('foreign'),
          ReadingPosition: PDFHexString.fromText('{"version":1,"page":1,"extra":"章 (1)"}'),
        }),
      );
      expect(saved.error).toBeUndefined();
      expect(saved.initial).toEqual({ pageIndex: 0 });
      const bytes = new Uint8Array(Buffer.from(saved.combined, 'base64'));
      const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
      const info = pdf.context.lookup(pdf.context.trailerInfo.Info);
      expect(pdf.getTitle()).toBe('Книга 🗺');
      expect(info.lookup(PDFName.of('Trapped'))).toEqual(PDFName.of('False'));
      expect(info.lookup(PDFName.of('Other')).decodeText()).toBe('foreign');
      expect(JSON.parse(info.lookup(PDFName.of('ReadingPosition')).decodeText())).toEqual({
        version: 1,
        page: 2,
        y: 184.5,
        extra: '章 (1)',
      });
      const marks = pdf.getPage(0).node.Annots();
      expect(marks.size()).toBe(1);
      expect(marks.lookup(0).lookup(PDFName.of('Contents')).decodeText()).toBe('Заметка');
    },
  );

  it.each([
    ['invalid Info', PDFString.of('bad')],
    ['unsupported custom field', { ReadingPosition: [1, 2] }],
    ['newer schema', { ReadingPosition: PDFString.of('{"version":2,"page":1}') }],
  ])('refuses to overwrite %s even if the caller bypasses the codec', async (_, info) => {
    const result = exercise(await fixture(false, info));
    expect(result).toMatchObject({
      writable: false,
      initial: null,
      error: expect.stringMatching(/reading position/iu),
    });
  });

  it.each(['signature', 'certification', 'xfa'])(
    'protects %s even without a parsed signature or enabled form renderer',
    async (kind) => {
      const pdf = await PDFDocument.create({ updateMetadata: false });
      pdf.addPage();
      pdf.addPage();
      const context = pdf.context;
      if (kind === 'certification')
        pdf.catalog.set(PDFName.of('Perms'), context.obj({ DocMDP: { Type: 'Sig' } }));
      else {
        const flags =
          kind === 'xfa' ? { XFA: context.register(context.stream('<xfa/>')) } : { SigFlags: 3 };
        pdf.catalog.set(PDFName.of('AcroForm'), context.obj({ Fields: [], ...flags }));
      }
      const result = exercise(await pdf.save());
      expect(result).toMatchObject({
        writable: false,
        error: expect.stringMatching(/reading position/iu),
      });
    },
  );

  it('avoids writing a position in a recovered document with a missing startxref', async () => {
    const input = Buffer.from(await fixture(false));
    const result = exercise(input.subarray(0, input.lastIndexOf('startxref')));
    expect(result).toMatchObject({
      writable: false,
      error: expect.stringMatching(/reading position/iu),
    });
  });

  it('rejects a stock worker that silently ignores metadata', async () => {
    expect(exercise(await fixture(false), true).error).toMatch(/reading position/iu);
  });

  it.each([
    ['pdf', adaptPdfjsCoreSource, 'saveDocument(printToPDF = null)'],
    ['pdf.worker', adaptPdfjsWorkerSource, 'handler.on("SaveDocument", async function ({'],
  ])('rejects missing and ambiguous %s bindings during the build', (name, adapt, marker) => {
    const source = readFileSync(
      new URL(import.meta.resolve(`pdfjs-dist/legacy/build/${name}.mjs`)),
      'utf8',
    );
    expect(() => adapt(source.replace(marker, ''))).toThrow(/reading position/iu);
    expect(() => adapt(source + marker)).toThrow(/reading position/iu);
  });
});
