import { expect, it, vi } from 'vitest';
import { publicationPreview } from './publication-preview.js';

it('retains the three most recently read chapters and never retains oversized text', async () => {
  const read = vi.fn(async (index: number) =>
    index === 4 ? 'a'.repeat(2_000_001) : String(index),
  );
  const publication = publicationPreview(
    { kind: 'book', sections: ['a', 'b', 'c', 'd', 'e'], initialSection: 0 },
    read,
    new AbortController().signal,
  );
  for (const index of [0, 1, 2, 0, 3, 1, 4, 4]) await publication.chapter(index);
  expect(read.mock.calls.map(([i]) => i)).toEqual([0, 1, 2, 3, 1, 4, 4]);
});
