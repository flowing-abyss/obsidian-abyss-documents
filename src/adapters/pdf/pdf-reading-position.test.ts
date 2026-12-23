import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { readPdfReadingPosition, savePdfWithPosition } from './pdf-reading-position.js';

function documentWith(info: object) {
  return {
    numPages: 3,
    getMetadata: async () => ({ info }),
  } as unknown as PDFDocumentProxy;
}

function read(value: unknown) {
  return readPdfReadingPosition(documentWith({ Custom: new Map([['ReadingPosition', value]]) }));
}

describe('PDF reading position', () => {
  it('creates only a one-based page and optional crop offset for a new position', async () => {
    const position = await readPdfReadingPosition(documentWith({}));
    expect(position).toMatchObject({ location: null, writable: true });
    expect(position.encode({ pageIndex: 0 })).toBe('{"version":1,"page":1}');
    expect(
      position.encode({ pageIndex: 2, coordinateSpace: 'page-points-top-left', x: 7, y: 184.5 }),
    ).toBe('{"version":1,"page":3,"y":184.5}');
  });

  it('keeps compatible extra fields and removes the old offset on a page-only update', async () => {
    const position = await read('{"version":1,"page":3,"y":0,"other":{"label":"§ 2"}}');
    expect(position.location).toEqual({
      pageIndex: 2,
      coordinateSpace: 'page-points-top-left',
      y: 0,
    });
    expect(JSON.parse(position.encode({ pageIndex: 1 }))).toEqual({
      version: 1,
      page: 2,
      other: { label: '§ 2' },
    });
    expect((await read('{"version":1,"page":2}')).location).toEqual({ pageIndex: 1 });
  });

  it.each([
    null,
    2,
    '{"version":1,"page":2,"extra":{"id":9007199254740993}}',
    '{"version":1,"page":1,"labels":[1e999]}',
    'broken',
    'null',
    '[]',
    '{}',
    '{"version":2,"page":1}',
    '{"version":1,"page":0}',
    '{"version":1,"page":4}',
    '{"version":1,"page":1.5}',
    '{"version":1,"page":"1"}',
    '{"version":1,"page":1,"y":-1}',
    '{"version":1,"page":1,"y":null}',
    '{"version":1,"page":1,"y":1e999}',
  ])('does not navigate to or replace an unsupported value %j', async (value) => {
    const position = await read(value);
    expect(position).toMatchObject({ location: null, writable: false });
    expect(() => position.encode({ pageIndex: 0 })).toThrow();
  });

  it('leaves unreadable metadata intact even when PDF.js suppresses a trailer error', async () => {
    const broken = {
      getMetadata: async () => {
        throw new Error('Bad metadata');
      },
    } as unknown as PDFDocumentProxy;
    for (const pdf of [
      broken,
      documentWith({ abyssInvalidPosition: true }),
      documentWith({ Custom: {} }),
    ]) {
      await expect(readPdfReadingPosition(pdf)).resolves.toMatchObject({
        location: null,
        writable: false,
      });
    }
  });

  it.each([
    { IsSignaturesPresent: true },
    { IsXFAPresent: true },
    { abyssProtectedPosition: true },
  ])('reads a known anchor but disables updates in protected documents %j', async (flags) => {
    const position = await readPdfReadingPosition(
      documentWith({ ...flags, Custom: new Map([['ReadingPosition', '{"version":1,"page":3}']]) }),
    );
    expect(position).toMatchObject({ location: { pageIndex: 2 }, writable: false });
    expect((await readPdfReadingPosition(documentWith(flags))).writable).toBe(false);
  });

  it('rejects invalid anchors before serialization', async () => {
    const position = await readPdfReadingPosition(
      documentWith({ Custom: new Map([['Other', 'value']]) }),
    );
    expect(() => position.encode({ pageIndex: 3 })).toThrow();
    expect(() =>
      position.encode({ pageIndex: 0, coordinateSpace: 'pdf-points-bottom-left', y: 3 }),
    ).toThrow();
    expect(() =>
      position.encode({ pageIndex: 0, coordinateSpace: 'page-points-top-left', y: NaN }),
    ).toThrow();
  });

  it('refuses to acknowledge unchanged bytes from an unpatched save method', async () => {
    await expect(
      savePdfWithPosition(documentWith({}), '{"version":1,"page":1}', true),
    ).rejects.toThrow(/reading position/iu);
  });
});
