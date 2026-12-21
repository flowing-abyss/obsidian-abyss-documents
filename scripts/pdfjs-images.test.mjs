import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { adaptPdfjsCoreSource } from './pdfjs-core-plugin.mjs';

const original = readFileSync(
  new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs')),
  'utf8',
);
const source = adaptPdfjsCoreSource(original);

function create(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return { canvas, context: canvas.getContext('2d') };
}

function renderer(native, pageColors = { invertImages: true }) {
  const transforms = source.slice(
    source.indexOf('function getCurrentTransform(ctx)'),
    source.indexOf('class OutputScale {'),
  );
  const graphics = source.slice(
    source.indexOf('const MIN_FONT_SIZE = 16;'),
    source.indexOf('for (const op in OPS)'),
  );
  // eslint-disable-next-line sonarjs/code-eval -- Exercise the pinned drawing methods on a real canvas with both browser capabilities.
  const { CanvasGraphics, TransferMapsFallback } = runInNewContext(
    `${transforms}\n${graphics}\n({CanvasGraphics, TransferMapsFallback})`,
    {
      FeatureTest: { isCanvasFilterSupported: native },
      TextRenderingMode: { FILL: 0 },
      ImageKind: { RGBA_32BPP: 3 },
      FONT_IDENTITY_MATRIX: [0.001, 0, 0, 0.001, 0, 0],
      F32_BBOX_INIT: new Float32Array(4),
      Util: { identity0to256Map: Uint8Array.from({ length: 256 }, (_, i) => i) },
    },
  );
  const shared = new Map();
  const { context } = create(3, 1);
  if (!native) Object.defineProperty(context, 'filter', { value: undefined, writable: true });
  const factory = {
    create,
    destroy: ({ canvas }) => {
      canvas.width = 0;
    },
  };
  const painter = new CanvasGraphics(
    context,
    shared,
    new Map(),
    factory,
    null,
    { pixelRatio: 1 },
    null,
    pageColors,
  );
  return { painter, shared, context, TransferMapsFallback };
}

function pixel(context, x = 0) {
  return Array.from(context.getImageData(x, 0, 1, 1).data);
}

function inlineImage() {
  return { width: 1, height: 1, interpolate: true, kind: 3, data: Uint8Array.of(0, 0, 255, 128) };
}

describe.each([true, false])('PDF.js image inversion with native filters %s', (native) => {
  it('inverts inline RGB while retaining alpha and the adjacent stencil color', () => {
    const { painter, context } = renderer(native);
    painter.paintInlineImageXObject(0, inlineImage());
    context.translate(1, 0);
    context.fillStyle = '#ff0000';
    painter.paintSolidColorImageMask(1);
    expect(pixel(context)).toEqual([255, 255, 0, 128]);
    expect(pixel(context, 1)).toEqual([255, 0, 0, 255]);
  });

  it('inverts shared and repeated bitmaps without changing the source', () => {
    const { painter, shared, context } = renderer(native);
    const image = create(1, 1);
    image.context.fillStyle = '#1055ff';
    image.context.fillRect(0, 0, 1, 1);
    shared.set('g_image', { bitmap: image.canvas, width: 1, height: 1, interpolate: true });
    painter.paintImageXObject(0, 'g_image');
    painter.paintImageXObjectRepeat(1, 'g_image', 1, 1, [1, 0, 2, 0]);
    for (const x of [0, 1, 2]) expect(pixel(context, x)).toEqual([239, 170, 0, 255]);
    expect(pixel(image.context)).toEqual([16, 85, 255, 255]);
  });

  it('applies the PDF transfer map before inverting grouped pixels', () => {
    const { painter, context, TransferMapsFallback } = renderer(native);
    painter.current.transferMapsFallback = new TransferMapsFallback([new Uint8Array(256)]);
    painter.paintInlineImageXObjectGroup(0, inlineImage(), [
      { transform: [1, 0, 0, 1, 0, 0], x: 0, y: 0, w: 1, h: 1 },
    ]);
    expect(pixel(context)).toEqual([255, 255, 255, 128]);
  });

  it('leaves images defining soft mask luminosity unchanged', () => {
    const { painter, context } = renderer(native);
    painter.smaskStack.push({ subtype: 'Luminosity' });
    painter.paintInlineImageXObject(0, inlineImage());
    painter.paintInlineImageXObjectGroup(1, inlineImage(), [
      { transform: [1, 0, 0, 1, 1, 0], x: 0, y: 0, w: 1, h: 1 },
    ]);
    expect(pixel(context)).toEqual([0, 0, 255, 128]);
    expect(pixel(context, 1)).toEqual([0, 0, 255, 128]);
  });

  it('inverts the downsampled surface once', () => {
    const { painter, context } = renderer(native);
    const image = create(4, 4);
    image.context.fillStyle = '#ff0000';
    image.context.fillRect(0, 0, 4, 4);
    painter.paintInlineImageXObject(0, {
      bitmap: image.canvas,
      width: 4,
      height: 4,
      interpolate: true,
    });
    expect(pixel(context)).toEqual([0, 255, 255, 255]);
    expect(pixel(image.context)).toEqual([255, 0, 0, 255]);
  });

  it('leaves authored RGB alone without an explicit request', () => {
    const { painter, context } = renderer(native, null);
    painter.paintInlineImageXObject(0, inlineImage());
    expect(pixel(context)).toEqual([0, 0, 255, 128]);
  });
});

it('preserves the filter on repeated bitmap draws and restores it afterwards', () => {
  const { painter, shared, context } = renderer(true);
  const image = create(1, 1);
  image.context.fillStyle = '#ff0000';
  image.context.fillRect(0, 0, 1, 1);
  shared.set('g_image', { bitmap: image.canvas, width: 1, height: 1 });
  context.filter = painter.current.transferMaps = 'brightness(0)';
  painter.paintImageXObjectRepeat(0, 'g_image', 1, 1, [0, 0, 1, 0]);
  expect(pixel(context)).toEqual([255, 255, 255, 255]);
  expect(context.filter).toBe('brightness(0)');
});

it('uses VideoFrame display dimensions for a fallback bitmap copy', () => {
  const { painter, context } = renderer(false);
  const image = create(1, 1);
  image.context.fillStyle = '#ff0000';
  image.context.fillRect(0, 0, 1, 1);
  Object.defineProperties(image.canvas, {
    width: { value: undefined },
    height: { value: undefined },
    displayWidth: { value: 1 },
    displayHeight: { value: 1 },
  });
  painter.paintInlineImageXObject(0, {
    bitmap: image.canvas,
    width: 1,
    height: 1,
    interpolate: true,
  });
  expect(pixel(context)).toEqual([0, 255, 255, 255]);
});

it('rejects a changed image drawing path at build time', () => {
  const changed = original.replace('for (const entry of map) {', 'for (const entry of entries) {');
  expect(() => adaptPdfjsCoreSource(changed)).toThrow(/image/iu);
});
