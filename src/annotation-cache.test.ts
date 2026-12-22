import { describe, expect, it } from 'vitest';
import { AnnotationCache, StaleAnnotationCacheReadError } from './annotation-cache.js';
import { asAnnotationId, type DocumentAnnotation } from './document-core/annotations.js';

const record = {
  documentPath: 'Books/Guide.pdf',
  fingerprint: 'fp',
  annotations: [
    {
      identity: { kind: 'stable', id: asAnnotationId('cached-annotation') },
      type: 'highlight',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 12, y: 24 } },
      },
      color: '#ffd400',
      selectedText: 'Cached text',
      author: 'Reader',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: ['review'],
      links: ['Notes/Review'],
      capabilities: {
        geometry: { available: true },
        comment: { available: true },
        color: { available: true },
        deletion: { available: true },
        metadata: { available: true },
        conversions: {
          highlight: { available: true },
          underline: { available: false, reason: { code: 'lossy-conversion', message: 'No' } },
        },
      },
    },
  ] satisfies DocumentAnnotation[],
};

describe('AnnotationCache', () => {
  it('only reuses the same PDF revision during the current plugin session', async () => {
    const cache = new AnnotationCache();
    const { documentPath, fingerprint, annotations } = record;
    await cache.write(record);
    expect(await cache.read(documentPath, fingerprint)).toEqual(annotations);
    expect(await cache.read(documentPath, 'updated')).toBeNull();
    expect(await cache.read('Another.pdf', fingerprint)).toBeNull();
    expect(await new AnnotationCache().read(documentPath, fingerprint)).toBeNull();
  });

  it('keeps an empty extraction distinct from a cache miss', async () => {
    const cache = new AnnotationCache();
    await cache.write({ ...record, annotations: [] });
    expect(await cache.read(record.documentPath, record.fingerprint)).toEqual([]);
  });

  it('drops transient viewer bindings and isolates the cached snapshot from edits', async () => {
    const cache = new AnnotationCache();
    const annotations = record.annotations.map((row) => ({
      ...row,
      tags: [...row.tags],
      bound: { nativeId: 'live' },
    }));
    await cache.write({ ...record, annotations });
    annotations[0]?.tags.push('unsaved');
    const read = () => cache.read(record.documentPath, record.fingerprint);
    const first = await read();
    expect(first).toEqual(record.annotations);
    expect((await read())?.[0]).not.toBe(first?.[0]);
  });

  it('evicts the least recently read document and rejects its delayed extraction', async () => {
    const cache = new AnnotationCache();
    const path = (i: number) => `Books/${i}.pdf`;
    const stale = cache.generation(path(1));
    for (let i = 1; i <= 8; i++) await cache.write({ ...record, documentPath: path(i) });
    expect(await cache.read(path(1), 'fp')).toEqual(record.annotations);
    await cache.write({ ...record, documentPath: path(9) });
    expect(await cache.read(path(1), 'fp')).toEqual(record.annotations);
    expect(await cache.read(path(2), 'fp')).toBeNull();
    for (let i = 10; i <= 18; i++) await cache.write({ ...record, documentPath: path(i) });
    expect(await cache.write({ ...record, documentPath: path(1) }, stale)).toBe(false);
  });

  it('skips oversized snapshots without losing the next usable revision', async () => {
    const cache = new AnnotationCache();
    const huge = record.annotations.flatMap((row) => [
      { ...row, comment: 'x'.repeat(2 ** 21) },
      {
        ...row,
        get comment(): string {
          throw new Error('Rows after the size limit should not be serialized.');
        },
      },
    ]);
    expect(await cache.write({ ...record, annotations: huge })).toBe(false);
    expect(await cache.read(record.documentPath, 'fp')).toBeNull();
    expect(await cache.write(record)).toBe(true);
    expect(await cache.read(record.documentPath, 'fp')).toEqual(record.annotations);
  });

  it('rejects stale reads and writes after invalidation even if the same path is reused', async () => {
    const cache = new AnnotationCache();
    const generation = cache.generation(record.documentPath);
    await cache.write(record, generation);
    await cache.invalidate(record.documentPath);
    expect(await cache.read(record.documentPath, 'fp')).toBeNull();
    await cache.write({ ...record, fingerprint: 'new' });
    await expect(cache.read(record.documentPath, 'fp', generation)).rejects.toBeInstanceOf(
      StaleAnnotationCacheReadError,
    );
    expect(await cache.write(record, generation)).toBe(false);
    expect(await cache.read(record.documentPath, 'new')).toEqual(record.annotations);
  });
});
