import { describe, expect, it } from 'vitest';
import { DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE, DEFAULT_PALETTE, validPalette } from './settings.js';
describe('reader defaults', () => {
  it('keeps the annotation template and eight semantic slots', () => {
    expect(DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE).toContain('> [!quote');
    expect(DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE).toContain('> > - {{link}}');
    expect({ palette: DEFAULT_PALETTE }).toEqual({
      palette: [
        { name: 'Yellow', color: '#ffd400', meaning: '' },
        { name: 'Red', color: '#ff6666', meaning: '' },
        { name: 'Green', color: '#5fb236', meaning: '' },
        { name: 'Blue', color: '#2ea8e5', meaning: '' },
        { name: 'Purple', color: '#a28ae5', meaning: '' },
        { name: 'Magenta', color: '#e56eee', meaning: '' },
        { name: 'Orange', color: '#f19837', meaning: '' },
        { name: 'Gray', color: '#aaaaaa', meaning: '' },
      ],
    });
  });
  it('accepts distinct named colors only', () => {
    expect(validPalette(DEFAULT_PALETTE)).toBe(true);
    expect(validPalette(DEFAULT_PALETTE.slice(1, 2))).toBe(true);
    expect(
      validPalette([...DEFAULT_PALETTE, { color: '#110023', name: 'Test', meaning: '' }]),
    ).toBe(true);
    const rest = DEFAULT_PALETTE.slice(1);
    const first = DEFAULT_PALETTE[0];
    for (const invalid of [
      null,
      {},
      [],
      [null, ...rest],
      [{ ...first, name: ' ' }, ...rest],
      [{ ...first, meaning: 1 }, ...rest],
      [{ ...first, color: '#FF6666' }, ...rest],
      [{ ...first, color: 'red' }, ...rest],
    ])
      expect(validPalette(invalid)).toBe(false);
  });
});
