import { describe, expect, it } from 'vitest';
import { createSearchPreview } from './search-preview.js';

describe('shared search previews', () => {
  it('clips an astral character as a unit unless the match includes it', () => {
    const start = { start: 0, end: 1 };
    const text = `${'a'.repeat(117)}😀 trailing`;
    const snippet = createSearchPreview(text, [start])(start);
    expect(snippet.text).toBe(`${'a'.repeat(117)}…`);
    const long = { start: 0, end: 119 };
    const clipped = createSearchPreview(text, [long])(long);
    expect(clipped.text).toBe(`${'a'.repeat(117)}😀…`);
    expect(clipped.matches).toEqual([long]);
  });

  it('skips leading whitespace and projects a clipped overlap with a collapsed space', () => {
    const active = { start: 4, end: 8 };
    expect(createSearchPreview('  hi   x', [{ start: 0, end: 2 }, active])(active)).toEqual({
      text: 'hi x',
      matches: [{ start: 2, end: 4 }],
    });
  });
});
