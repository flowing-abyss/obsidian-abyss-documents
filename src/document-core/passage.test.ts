import { expect, it } from 'vitest';
import { findPassage, isPassage } from './passage.js';

const passage = {
  source: 'a.xhtml',
  section: 1,
  heading: 'Night',
  exact: 'бирюзовый маяк',
  start: 5,
  end: 19,
  prefix: '🧭 вновь ',
  suffix: ' явился',
  kind: 'literal',
  version: 'v1',
} as const;

it('relocates a quote after a supplementary character and different paragraph separators', () => {
  const text = 'бирюзовый маяк\n🧭 вновь\nбирюзовый   маяк явился';
  const range = findPassage(text, passage);
  expect(range).toEqual({ start: text.lastIndexOf('бирюзовый'), end: text.indexOf(' явился') });
  expect(findPassage('unrelated', passage)).toBeUndefined();
  expect(findPassage('a', { ...passage, exact: ' ' })).toBeUndefined();
});

it('uses offset to resolve ties and ignores stale ambiguous quotes', () => {
  const text = 'a  b a b';
  const anchor = { ...passage, exact: 'a', prefix: '', suffix: ' b', start: 5, end: 6 };
  expect(findPassage(text, anchor)).toEqual({ start: 5, end: 6 });
  expect(findPassage(text, { ...anchor, start: 3 })).toBeUndefined();
  expect(findPassage('💧a', { ...anchor, start: 2 })).toEqual({ start: 2, end: 3 });
});

it('validates ephemeral passage fields before using a third-party location', () => {
  expect(isPassage(passage)).toBe(true);
  for (const invalid of [
    null,
    1,
    {},
    { ...passage, section: -1 },
    { ...passage, end: 0 },
    { ...passage, source: '' },
    { ...passage, kind: 'other' },
    { ...passage, annotation: 1 },
  ])
    expect(isPassage(invalid)).toBe(false);
});

it('requires a valid source quote and keeps exact UTF-16 offsets when both contexts agree', () => {
  const anchor = { ...passage, start: 2, end: 6, prefix: '🧭', exact: 'blue', suffix: '!' };
  expect(findPassage('🧭blue! 🧭blue!', anchor)).toEqual({ start: 2, end: 6 });
  expect(findPassage('🧭blue! 🧭blue!', { ...anchor, start: 10, end: 14 })).toEqual({
    start: 10,
    end: 14,
  });
});
