import { execFileSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import { expect, it } from 'vitest';

// An 8x8 red JPEG 2000 codestream and a JBIG2 mask with an MMR-coded half-page stripe.
async function scanFixture() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([8, 8]);
  const ctx = doc.context;
  const red = Buffer.from(
    '/0//UQAvAAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAADBwEBBwEBBwEB/1IADAAAAAEAAwQEAAH/XAANQEBISFBISFBISFD/ZAAlAAFDcmVhdGVkIGJ5IE9wZW5KUEVHIHZlcnNpb24gMi41LjT/kAAKAAAAAAAjAAH/k8+0BADfgAgH34AIB4CAgICAgICAgP/Z',
    'base64',
  );
  const stripe = Buffer.from(
    '0000000130000100000013' +
      '00000008000000080000000000000000000000' +
      '000000022600010000001a' +
      '000000080000000800000000000000000001' +
      '26affffff0010010' +
      '0000000331000100000000',
    'hex',
  );
  const image = { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8 };
  const mask = ctx.register(
    ctx.stream(Uint8Array.from(stripe), {
      ...image,
      Filter: 'JBIG2Decode',
      ColorSpace: 'DeviceGray',
      BitsPerComponent: 1,
    }),
  );
  const scan = ctx.register(
    ctx.stream(Uint8Array.from(red), {
      ...image,
      Filter: 'JPXDecode',
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
      SMask: mask,
    }),
  );
  page.node.set(ctx.obj('Resources'), ctx.obj({ XObject: { Scan: scan } }));
  page.node.set(ctx.obj('Contents'), ctx.register(ctx.stream('q 8 0 0 8 0 0 cm /Scan Do Q')));
  return doc.save();
}

it('renders JPEG 2000 scans with JBIG2 soft masks using only packaged decoders', async () => {
  const script = `
    import { build } from 'esbuild';
    import { readFileSync } from 'node:fs';
    import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
    import { createPdfjsWorkerPlugin } from './scripts/pdfjs-worker-plugin.mjs';
    const result = await build({
      entryPoints: ['src/adapters/pdf/pdf-adapter.ts'],
      format: 'esm', bundle: true, write: false, define: {window: 'globalThis'},
      plugins: [createPdfjsWorkerPlugin()],
    });
    const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64');
    const { PdfDocumentAdapter } = await import(moduleUrl);
    const bytes = new Uint8Array(readFileSync(0));
    const adapter = new PdfDocumentAdapter(
      { readBinary: async () => bytes.buffer },
      { load: async () => ({ pdfjsLib }) },
      async pdf => {
        const page = await pdf.getPage(1);
        const { canvas, context } = pdf.canvasFactory.create(8, 8);
        await page.render({ canvas, viewport: page.getViewport({ scale: 1 }) }).promise;
        const pixel = x => [...context.getImageData(x, 4, 1, 1).data];
        console.log(JSON.stringify([pixel(1), pixel(6)]));
        return { destroy() {} };
      },
    );
    const session = await adapter.open({path: 'scan.pdf', stat: {mtime: 1}}, new AbortController().signal);
    await session.createViewport();
    await session.close();
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    input: await scanFixture(),
    encoding: 'utf8',
  });
  expect(JSON.parse(output.trim().split('\n').at(-1))).toEqual([
    [255, 255, 255, 255],
    [255, 0, 0, 255],
  ]);
});
