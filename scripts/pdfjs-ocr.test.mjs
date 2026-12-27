import { execFileSync } from 'node:child_process';
import { PDFDocument, PDFName, PDFString, degrees } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

// Keep the compact worker and core bindings isolated from the stock test runtime.
function run(original, requests) {
  const script = `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { transformSync } from 'esbuild';
    import { adaptPdfjsCoreSource } from './scripts/pdfjs-core-plugin.mjs';
    import { compactPdfjsWorker } from './scripts/pdfjs-worker-plugin.mjs';
    const core = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs');
    const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    registerHooks({load(url, context, next) {
      const result = next(url, context);
      if (url === core) return {...result, source: adaptPdfjsCoreSource(result.source.toString())};
      if (url === worker) return {...result, source: compactPdfjsWorker(result.source.toString(), transformSync)};
      return result;
    }});
    const { getDocument } = await import(core);
    const { original, requests } = JSON.parse(readFileSync(0,'utf8'));
    const bytes = data => new Uint8Array(Buffer.from(data, 'base64'));
    const open = data => getDocument({data: bytes(data), verbosity: 0});
    const results = [];
    for (const {input = original, output, index, repeat} of requests) {
      const task = open(input);
      const source = await task.promise;
      try {
        const saved = await source.abyssOcr(output && bytes(output), index);
        if (!saved) { results.push(null); continue; }
        const reopened = open(saved);
        try {
          const pdf = await reopened.promise;
          const pages = [];
          for (let n = 1; n <= pdf.numPages; n++) {
            const page = await pdf.getPage(n);
            const {items} = await page.getTextContent();
            pages.push({text: items.map(x => x.str).join(''), position:items[0]?.transform.slice(-2),
              annotations:(await page.getAnnotations()).map(a => a.id), rotate:page.rotate, view:page.view});
          }
          results.push({pages, saved:Buffer.from(saved).toString('base64'),
            repeated:repeat && await pdf.abyssOcr(saved)});
        } finally { await reopened.destroy(); }
      } catch (error) {
        results.push({error:error.message});
      } finally { await task.destroy(); }
    }
    process.stdout.write(JSON.stringify(results));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      input: JSON.stringify({ original, requests }),
      encoding: 'utf8',
    }),
  );
}

const contents = '2 J 0.57 w BT 3 Tr 45 100 Td 100 Tz /F1 12 Tf <0041> Tj ET';
const placement = 'q 1 0 0 1 7 11 cm /OCR-test Do Q\n';

function pageContents(layer, prefix, index, native) {
  const original = native ? 'BT 45 100 Td /F1 12 Tf <0041> Tj ET' : '0 0\n10 10 re f';
  if (!layer) return original;
  const prepend = index === 1 && prefix === placement ? 'q /OCR-test Do Q\n' : prefix;
  return prepend + original;
}

async function fixture({
  count = 2,
  layer = false,
  commands = contents,
  prefix = placement,
  form = {},
  font = {},
  indirectEncoding = false,
  resources = {},
  xObjects = {},
  catalog = {},
  encrypted = false,
  rotate = 90,
  crop = 10,
  unit = 1,
  native = false,
  split = false,
  annotated = false,
  objectStreams = true,
} = {}) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  const ctx = pdf.context;
  const indirect = (value) => ctx.register(ctx.obj(value));
  const stream = (text, dict = {}) => ctx.register(ctx.flateStream(text, dict));
  for (const [key, value] of Object.entries(catalog))
    pdf.catalog.set(PDFName.of(key), ctx.obj(value));
  if (encrypted) ctx.trailerInfo.Encrypt = PDFName.of('Unsupported');
  const cid = indirect({
    Type: 'Font',
    Subtype: 'CIDFontType2',
    BaseFont: 'NotoSans',
    CIDSystemInfo: {
      Registry: PDFString.of('Adobe'),
      Ordering: PDFString.of('UCS'),
      Supplement: 0,
    },
    DW: 600,
    W: [65, [600]],
    CIDToGIDMap: stream('\0\0'),
    FontDescriptor: indirect({
      Type: 'FontDescriptor',
      FontName: 'NotoSans',
      FontBBox: [0, 0, 500, 700],
      Flags: 4,
      Ascent: 700,
      Descent: -100,
      CapHeight: 700,
      ItalicAngle: 0,
      StemV: 80,
    }),
  });
  const type0 = indirect({
    Type: 'Font',
    Subtype: 'Type0',
    BaseFont: 'NotoSans',
    Encoding: indirectEncoding ? indirect('Identity-H') : 'Identity-H',
    DescendantFonts: [cid],
    ToUnicode: stream(
      '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0041> <0041> endbfchar',
    ),
    ...font,
  });
  const layerRef = stream(commands, {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, 200, 300],
    Resources: { Font: { F1: type0 }, ...resources },
    ...form,
  });
  const objects = layer ? { 'OCR-test': layerRef, ...xObjects } : xObjects;
  pdf.catalog.Pages().set(
    PDFName.of('Resources'),
    ctx.obj({
      XObject: objects,
      Font: { F1: type0 },
    }),
  );
  for (let i = 0; i < count; i++) {
    const page = pdf.addPage([200, 300]);
    page.node.delete(PDFName.of('Resources'));
    if (i === 1) {
      page.setRotation(degrees(rotate));
      page.setCropBox(crop, 20, 170, 260);
      page.node.set(PDFName.of('UserUnit'), ctx.obj(unit));
    }
    const data = pageContents(layer, prefix, i, native);
    const ref = split ? ctx.obj([stream('0 0\n'), stream('10 10 re f')]) : stream(data);
    page.node.set(PDFName.of('Contents'), ref);
    if (annotated)
      page.node.addAnnot(indirect({ Type: 'Annot', Subtype: 'Text', Rect: [10, 20, 30, 40] }));
  }
  return Buffer.from(await pdf.save({ useObjectStreams: objectStreams })).toString('base64');
}

describe('PDF.js incremental OCR', () => {
  it.each([true, false])(
    'prepares an annotation-free copy and appends searchable text (xref stream %s)',
    async (objectStreams) => {
      const original = await fixture({ annotated: true, objectStreams });
      const output = await fixture({ layer: true });
      const [prepared, full, single, skipped] = run(original, [
        {},
        { output, repeat: true },
        { output, index: 1 },
        { output: original },
      ]);
      expect(prepared.error).toBeUndefined();
      expect(prepared.pages.map((p) => p.annotations)).toEqual([[], []]);
      expect(full.error).toBeUndefined();
      const source = Buffer.from(original, 'base64');
      expect(Buffer.from(full.saved, 'base64').subarray(0, source.length)).toEqual(source);
      expect(full.pages).toMatchObject([
        { text: 'A', position: [52, 111], annotations: ['11R'] },
        {
          text: 'A',
          position: [45, 100],
          annotations: ['14R'],
          rotate: 90,
          view: [10, 20, 180, 280],
        },
      ]);
      expect(single.pages.map((p) => p.text)).toEqual(['', 'A']);
      expect(full.repeated).toBeNull();
      expect(skipped).toBeNull();
    },
  );

  it('skips selectable pages even if the output proposes another layer', async () => {
    const original = await fixture({ native: true });
    expect(run(original, [{ output: await fixture({ native: true, layer: true }) }])).toEqual([
      null,
    ]);
  });

  it('skips the fontless, empty form emitted for a blank scan', async () => {
    const output = await fixture({
      layer: true,
      commands: '2 J\n0.57 w\n',
      form: { Resources: {} },
    });
    expect(run(await fixture(), [{ output }])).toEqual([null]);
  });

  it('handles qpdf coalescing page streams that already end in a newline', async () => {
    const input = await fixture({ split: true });
    const output = await fixture({ layer: true });
    const [saved] = run(input, [{ output }]);
    expect(saved.error).toBeUndefined();
    expect(saved.pages.map((page) => page.text)).toEqual(['A', 'A']);
  });

  it('rejects protected or unsupported inputs before preparation, including signatures without SigFlags', async () => {
    const cases = [
      { catalog: { Perms: {} } },
      { catalog: { AcroForm: { SigFlags: 1 } } },
      { catalog: { AcroForm: { Fields: [{ Kids: [{ FT: 'Sig' }] }] } } },
      { catalog: { AcroForm: { XFA: [PDFString.of('unsupported')] } } },
      { encrypted: true, objectStreams: false },
    ];
    const results = run(
      null,
      await Promise.all(cases.map(async (options) => ({ input: await fixture(options) }))),
    );
    for (const result of results)
      expect(result?.error).toMatch(/signed|protected|encrypted|unsupported/i);
  });

  it('rejects mismatched geometry, even outside the requested page, and invalid page selection', async () => {
    const original = await fixture();
    const cases = [{ count: 1 }, { rotate: 0 }, { crop: 15 }, { unit: 2 }];
    const results = run(original, [
      ...(await Promise.all(
        cases.map(async (options) => ({
          output: await fixture({ ...options, layer: true }),
          index: 0,
        })),
      )),
      { output: original, index: 2 },
    ]);
    for (const result of results) expect(result?.error).toMatch(/page/i);
  });

  it('refuses foreign or ambiguous resources, actions, painting and invalid transforms', async () => {
    const action = { S: 'JavaScript', JS: PDFString.of('foreign') };
    const cases = [
      { prefix: 'q /Other Do Q\n' },
      { prefix: placement + placement },
      { prefix: placement.replace('1 0', '9'.repeat(320) + ' 0') },
      { form: { Subtype: 'Image' } },
      { form: { AA: action } },
      { resources: { XObject: { Foreign: action } } },
      { font: { A: action } },
      { font: { Subtype: 'Type3' } },
      { font: { DescendantFonts: [action] } },
      { indirectEncoding: true },
      { xObjects: { 'OCR-extra': {} } },
      { commands: contents.replace('3 Tr', '0 Tr') },
      { commands: contents.replace('3 Tr', '') },
      { commands: contents + ' 0 0 10 10 re f' },
      { commands: contents + ' /Other Do' },
      { commands: contents + ' Q' },
    ];
    const original = await fixture();
    const results = run(original, [
      ...(await Promise.all(
        cases.map(async (options) => ({ output: await fixture({ ...options, layer: true }) })),
      )),
      {
        input: await fixture({ xObjects: { 'OCR-test': {} } }),
        output: await fixture({ layer: true }),
      },
    ]);
    for (const result of results) expect(result?.error).toMatch(/OCRmyPDF/i);
  });
});
