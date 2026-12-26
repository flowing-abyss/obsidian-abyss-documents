import { describe, expect, it, vi } from 'vitest';
import type { DocumentAnnotation } from '../../document-core/annotations.js';
import {
  beginPluginActivation,
  endPluginActivation,
  readerPerformanceSnapshot,
} from '../../reader-performance.js';
import { extractAnnotations, mapPdfAnnotation } from './pdf-annotations.js';

function page(annotations: Array<Record<string, unknown>>) {
  return { getAnnotations: vi.fn(async () => annotations), view: [0, 0, 600, 800] };
}

describe('extractAnnotations', () => {
  it('reads PDF.js timestamps and links only to saved object references', () => {
    const raw = {
      annotationType: 9,
      creationDate: 'D:20261223165000',
      modificationDate: 'D:20261223185100Z',
    };
    const mark = mapPdfAnnotation({ ...raw, id: 'annot_p0_1' }, page([]), 0, 0);
    expect(mark.identity).toMatchObject({ linkId: null });
    expect(mark.createdAt).toBe('2026-12-23T16:50:00.000Z');
    expect(mark.modifiedAt).toBe('2026-12-23T18:51:00.000Z');
    expect(mapPdfAnnotation({ ...raw, id: '23R1' }, page([]), 0, 0).identity).toEqual({
      kind: 'stable',
      id: '23R1',
    });
  });

  it('keeps the PDF object reference separate from the page-scoped editor identity', () => {
    const raw = {
      annotationType: 10,
      abyssId: 'abc',
      abyssKind: 'underline',
      rect: [0, 0, 20, 10],
    };
    expect(mapPdfAnnotation({ ...raw, id: '127R' }, page([]), 2, 0).identity).toEqual({
      kind: 'stable',
      id: 'abc@2',
      linkId: '127R',
    });
    expect(mapPdfAnnotation(raw, page([]), 2, 0).identity).toEqual({
      kind: 'stable',
      id: 'abc@2',
      linkId: null,
    });
  });

  it('keeps the FreeText caption separate and protects a distinct popup from edits', async () => {
    const result: DocumentAnnotation[] = [];
    const label = {
      annotationType: 3,
      isEditable: true,
      contentsObj: { str: 'Текст\n#label' },
      defaultAppearanceData: { fontColor: new Uint8ClampedArray([20, 79, 219]) },
      color: [255, 255, 255],
    };
    await extractAnnotations(
      {
        numPages: 1,
        getPage: async () =>
          page([
            { ...label, textContent: ['Текст', '#label'] },
            label,
            { ...label, textContent: ['Caption'], popupRef: '9R' },
          ]),
      },
      new AbortController().signal,
      (batch) => result.push(...batch),
    );
    for (const item of result.slice(0, 2)) {
      expect(item).toMatchObject({
        selectedText: 'Текст\n#label',
        comment: '',
        color: '#144fdb',
        tags: [],
        capabilities: {
          comment: { available: false },
          metadata: { available: false },
          color: { available: true },
          deletion: { available: true },
        },
      });
    }
    expect(result[2]).toMatchObject({
      selectedText: 'Caption',
      comment: 'Текст\n#label',
      tags: ['label'],
      capabilities: { color: { available: false }, deletion: { available: false } },
    });
  });

  it('maps native and read-only PDF annotations and parses explicit metadata tokens', async () => {
    const pages = [
      page([
        {
          annotationType: 9,
          id: 'highlight-1',
          rect: [10, 700, 110, 720],
          quadPoints: [10, 720, 110, 720, 10, 700, 110, 700],
          color: new Uint8ClampedArray([255, 212, 0]),
          textContent: ['Selected concept'],
          titleObj: { str: 'Ada' },
          contentsObj: { str: 'Read #Theory and #ＴＨＥＯＲＹ near [[Foundations]]; not x#noise.' },
          modificationDate: 'D:20260811120000Z',
        },
        {
          annotationType: 1,
          id: 'note-1',
          rect: [20, 600, 40, 620],
          contentsObj: { str: 'Ordinary note' },
        },
      ]),
    ];
    const pdf = {
      numPages: 1,
      getPage: vi.fn(async (number: number) => {
        const found = pages[number - 1];
        if (found === undefined) throw new Error('Missing test page.');
        return found;
      }),
    };
    const batches: unknown[][] = [];

    await extractAnnotations(pdf, new AbortController().signal, (batch) =>
      batches.push([...batch]),
    );

    const annotations = batches.flat();
    expect(annotations).toHaveLength(2);
    expect(annotations[0]).toMatchObject({
      type: 'highlight',
      color: '#ffd400',
      selectedText: 'Selected concept',
      author: 'Ada',
      comment: 'Read #Theory and #ＴＨＥＯＲＹ near [[Foundations]]; not x#noise.',
      tags: ['Theory'],
      links: ['Foundations'],
      anchor: { kind: 'fixed-page', pageIndex: 0 },
    });
    expect(annotations[1]).toMatchObject({ type: 'text-note', comment: 'Ordinary note' });
  });

  it('uses canonical alias, heading, and Unicode token normalization', async () => {
    const batches: DocumentAnnotation[][] = [];
    await extractAnnotations(
      {
        numPages: 1,
        getPage: vi.fn(async () =>
          page([
            {
              annotationType: 9,
              id: 'token-id',
              rect: [0, 0, 1, 1],
              contentsObj: { str: '#ＴＡＧ [[Ｆｏｏ#Heading|Alias]]' },
            },
          ]),
        ),
      },
      new AbortController().signal,
      (batch) => batches.push([...batch]),
    );
    expect(batches.flat()[0]).toMatchObject({ tags: ['ＴＡＧ'], links: ['Ｆｏｏ'] });
  });

  it('does not project a highlight comment popup as a duplicate annotation', async () => {
    const batches: DocumentAnnotation[][] = [];

    await extractAnnotations(
      {
        numPages: 1,
        getPage: vi.fn(async () =>
          page([
            {
              annotationType: 9,
              id: 'highlight-with-comment',
              rect: [0, 0, 10, 10],
              contentsObj: { str: 'One comment' },
            },
            {
              annotationType: 16,
              id: 'highlight-comment-popup',
              parentId: 'highlight-with-comment',
              rect: [0, 0, 10, 10],
              contentsObj: { str: 'One comment' },
            },
          ]),
        ),
      },
      new AbortController().signal,
      (batch) => batches.push([...batch]),
    );

    expect(batches.flat().map(({ identity }) => identity)).toEqual([
      { kind: 'stable', id: 'highlight-with-comment', linkId: null },
    ]);
  });

  it('excludes structural PDF objects and names genuine external markups', async () => {
    const fixtures = [
      { annotationType: 2, id: 'link' },
      { annotationType: 16, id: 'popup' },
      { annotationType: 20, id: 'widget' },
      { annotationType: 21, id: 'screen' },
      { annotationType: 22, id: 'printer-mark' },
      { annotationType: 24, id: 'watermark' },
      { annotationType: 9, id: 'highlight', isEditable: true },
      { annotationType: 15, id: 'ink', isEditable: true },
      { annotationType: 3, id: 'free-text', isEditable: true },
      { annotationType: 10, id: 'underline', isEditable: false },
      { annotationType: 1, id: 'text-note', isEditable: false },
      { annotationType: 13, id: 'stamp' },
      { annotationType: 12, id: 'strike-out' },
      { annotationType: 11, id: 'squiggly' },
      { annotationType: 4, id: 'line' },
      { annotationType: 5, id: 'square' },
      { annotationType: 99, id: 'unknown' },
    ];
    const batches: DocumentAnnotation[][] = [];

    await extractAnnotations(
      {
        numPages: 1,
        getPage: vi.fn(async () => page(fixtures)),
      },
      new AbortController().signal,
      (batch) => batches.push([...batch]),
    );

    const annotations = batches.flat();
    expect(annotations.map(({ identity }) => identity)).toEqual(
      fixtures.slice(6).map(({ id }) => ({ kind: 'stable', id, linkId: null })),
    );
    expect(annotations.map(({ type, externalType }) => ({ type, externalType }))).toEqual([
      { type: 'highlight', externalType: undefined },
      { type: 'ink', externalType: undefined },
      { type: 'free-text', externalType: undefined },
      { type: 'underline', externalType: undefined },
      { type: 'text-note', externalType: undefined },
      { type: 'unsupported', externalType: 'Stamp' },
      { type: 'strikeout', externalType: undefined },
      { type: 'unsupported', externalType: 'Squiggly' },
      { type: 'unsupported', externalType: 'Line' },
      { type: 'unsupported', externalType: 'Square' },
      { type: 'unsupported', externalType: 'PDF annotation type 99' },
    ]);
    expect(annotations.map(({ capabilities }) => capabilities.comment.available)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(annotations.map(({ externalType }) => externalType).filter(Boolean)).not.toContain(
      'unsupported',
    );
  });

  it('stops before reading a stale page and yields batches within a configurable deadline', async () => {
    const controller = new AbortController();
    const second = page([]);
    const pdf = {
      numPages: 2,
      getPage: vi.fn(async (number: number) => {
        if (number === 1) return page([{ annotationType: 1, id: 'one', rect: [0, 0, 1, 1] }]);
        return second;
      }),
    };

    await expect(
      extractAnnotations(pdf, controller.signal, () => {
        controller.abort();
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(pdf.getPage).toHaveBeenCalledTimes(1);
  });

  it('propagates sink failures instead of diagnosing them as page-read failures', async () => {
    const cause = new Error('annotation sink failed');
    const onPageError = vi.fn();
    const pdf = {
      numPages: 2,
      getPage: vi.fn(async () => page([{ annotationType: 1, id: 'one' }])),
    };

    await expect(
      extractAnnotations(
        pdf,
        new AbortController().signal,
        () => {
          throw cause;
        },
        onPageError,
      ),
    ).rejects.toBe(cause);
    expect(onPageError).not.toHaveBeenCalled();
    expect(pdf.getPage).toHaveBeenCalledTimes(1);
  });

  it('budgets structural-only pages and observes cancellation at an owned yield', async () => {
    const controller = new AbortController();
    const onBatch = vi.fn();
    let tick = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (tick += 30));
    let yieldCount = 0;
    const timeout = vi.spyOn(window, 'setTimeout').mockImplementation((callback) => {
      yieldCount += 1;
      if (yieldCount === 2) controller.abort();
      callback();
      return yieldCount as unknown as ReturnType<typeof window.setTimeout>;
    });

    await expect(
      extractAnnotations(
        {
          numPages: 1,
          getPage: vi.fn(async () =>
            page(
              Array.from({ length: 10 }, (_, index) => ({
                annotationType: 2,
                id: `link-${String(index)}`,
              })),
            ),
          ),
        },
        controller.signal,
        onBatch,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(onBatch).not.toHaveBeenCalled();
  });

  it('flushes a large page in time-bounded batches without rendering it', async () => {
    beginPluginActivation();
    endPluginActivation();
    const now = vi.spyOn(performance, 'now');
    let tick = 0;
    now.mockImplementation(() => (tick += 10));
    const getAnnotations = vi.fn(async () =>
      Array.from({ length: 6 }, (_, index) => ({
        annotationType: 1,
        id: `note-${index}`,
        rect: [0, 0, 1, 1],
      })),
    );
    const pdf = {
      numPages: 1,
      getPage: vi.fn(async () => ({ getAnnotations, view: [0, 0, 600, 800] })),
    };
    const batches: number[] = [];

    await extractAnnotations(pdf, new AbortController().signal, (batch) =>
      batches.push(batch.length),
    );

    expect(batches.length).toBeGreaterThan(1);
    expect(batches.reduce((sum, length) => sum + length, 0)).toBe(6);
    expect(getAnnotations).toHaveBeenCalledWith({ intent: 'display' });
    const metrics = readerPerformanceSnapshot();
    expect(metrics.counters.annotationExtractionBatches).toBe(batches.length);
    expect(metrics.samples.extractionBatchMs).toHaveLength(batches.length);
    expect(Math.max(...metrics.samples.extractionBatchMs)).toBeLessThanOrEqual(50);
  });

  it('maps all supported geometry branches and tolerates malformed optional metadata', async () => {
    const annotations = [
      { annotationType: 3, rect: [1, 2, 11, 22], textContent: 'Free', creationDate: 'bad' },
      { annotationType: 10, id: '', rect: [0, 0, 1, 1], textContent: [] },
      { annotationType: 15, id: 'ink', inkLists: [[1, 2, 3, 4]], color: [-2, 300, 10.4] },
      { annotationType: 99, id: 'other', rect: null, contentsObj: { str: '[[ ]] [[ok]] [[ok]]' } },
      { annotationType: {}, id: 'unknown', rect: [], titleObj: { str: 1 } },
    ];
    const pdf = {
      numPages: 1,
      getPage: vi.fn(async () => page(annotations)),
    };
    const result: DocumentAnnotation[] = [];
    await extractAnnotations(pdf, new AbortController().signal, (batch) => {
      result.push(...batch);
    });

    expect(result).toHaveLength(5);
    expect(result[0]).toMatchObject({ type: 'free-text', selectedText: 'Free', createdAt: null });
    expect(result[1]).toMatchObject({ type: 'underline', identity: { kind: 'legacy' } });
    expect(result[2]).toMatchObject({
      type: 'ink',
      color: '#00ff0a',
      anchor: {
        geometry: {
          kind: 'ink',
          paths: [
            [
              { x: 1, y: 798 },
              { x: 3, y: 796 },
            ],
          ],
        },
      },
    });
    expect(result[3]).toMatchObject({
      type: 'unsupported',
      externalType: 'PDF annotation type 99',
      links: ['ok'],
    });
    expect(result[4]).toMatchObject({
      type: 'unsupported',
      externalType: 'PDF annotation type unknown',
      author: '',
    });
  });

  it('cancels immediately when already aborted and after an owned yield', async () => {
    const already = new AbortController();
    already.abort();
    const pdf = { numPages: 1, getPage: vi.fn(async () => page([])) };
    await expect(extractAnnotations(pdf, already.signal, () => undefined)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(pdf.getPage).not.toHaveBeenCalled();

    const during = new AbortController();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => {
      now += 100;
      return now;
    });
    const timeout = vi.spyOn(window, 'setTimeout').mockImplementation((callback) => {
      during.abort();
      callback();
      return 1 as unknown as ReturnType<typeof window.setTimeout>;
    });
    await expect(
      extractAnnotations(
        { numPages: 1, getPage: vi.fn(async () => page([{ annotationType: 1 }])) },
        during.signal,
        () => undefined,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    timeout.mockRestore();
  });
});

it('joins only complete and consistent managed spans, keeping the first page link', async () => {
  const raw = {
    abyssId: 'abc',
    abyssKind: 'highlight',
    annotationType: 9,
    rect: [0, 0, 20, 10],
    color: [255, 0, 0],
  };
  const a = { ...raw, id: '10R', abyssSpan: [0, 2], abyssQuote: 'left' };
  const b = { ...raw, id: '11R', abyssSpan: [1, 2], abyssQuote: 'right' };
  async function extract(next: Array<Record<string, unknown>>) {
    const rows: DocumentAnnotation[] = [];
    await extractAnnotations(
      { numPages: 2, getPage: async (i) => page(i === 1 ? [a] : next) },
      new AbortController().signal,
      (b) => rows.push(...b),
    );
    return rows;
  }
  expect(await extract([b])).toMatchObject([
    { identity: { id: 'abc@0', linkId: '10R' }, selectedText: 'left\nright' },
  ]);
  expect(await extract([])).toMatchObject([
    { selectedText: 'left', capabilities: { deletion: { available: false } } },
  ]);
  expect(await extract([{ ...b, contentsObj: { str: 'different' } }])).toHaveLength(2);
  expect(await extract([b, b])).toHaveLength(3);
  expect(await extract([{ ...b, abyssSpan: [2, 2] }])).toHaveLength(2);
});
