import type { PreviewMatchRange } from './document.js';

const MAX_PREVIEW_LENGTH = 120;

interface SearchPreview {
  readonly matches: readonly PreviewMatchRange[];
  readonly text: string;
}

// Both endpoints are nondecreasing. Expanding one source character can yield equal ranges.
export function createSearchPreview(text: string, matches: readonly PreviewMatchRange[]) {
  // Retain at most one immutable range per offset, local to this text block.
  const offsets: PreviewMatchRange[] = [];
  return (active: PreviewMatchRange): SearchPreview => {
    const { start, end } = previewWindow(text, active);
    const normalized = normalizePreview(text, start, end);
    const prefix = start > 0 ? '…' : '';
    return {
      matches: visibleMatches(matches, { start, end }, normalized.ranges, offsets),
      text: `${prefix}${normalized.text}${end < text.length ? '…' : ''}`,
    };
  };
}

function visibleMatches(
  matches: readonly PreviewMatchRange[],
  window: PreviewMatchRange,
  ranges: readonly PreviewMatchRange[],

  offsets: PreviewMatchRange[],
): readonly PreviewMatchRange[] {
  const { start, end } = window;
  const prefix = Number(start > 0);
  const visible: PreviewMatchRange[] = [];
  let left = 0;
  for (let index = firstOverlap(matches, start); index < matches.length; index += 1) {
    const match = matches[index];
    if (match === undefined || match.start >= end) break;
    while ((ranges[left]?.end ?? Infinity) <= match.start) left += 1;
    const right = matchEnd(ranges, left, match.end);
    if (right === left) continue;
    const from = left + prefix;
    const to = right + prefix;
    visible.push(sharedRange(offsets, from, to));
  }
  return Object.freeze(visible);
}

function matchEnd(ranges: readonly PreviewMatchRange[], left: number, end: number): number {
  let index = left;
  while ((ranges[index]?.start ?? Infinity) < end) index += 1;
  return index;
}

function sharedRange(offsets: PreviewMatchRange[], start: number, end: number): PreviewMatchRange {
  const cached = offsets[start];
  if (cached?.end === end) return cached;
  const range = Object.freeze({ start, end });
  offsets[start] = range;
  return range;
}

function firstOverlap(matches: readonly PreviewMatchRange[], start: number): number {
  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((matches[middle]?.end ?? Infinity) <= start) low = middle + 1;
    else high = middle;
  }
  return low;
}

function previewWindow(text: string, activeMatch: PreviewMatchRange): PreviewMatchRange {
  const matchLength = activeMatch.end - activeMatch.start;
  const length = MAX_PREVIEW_LENGTH - 2;
  const before = Math.max(0, Math.floor((length - matchLength) / 2));
  const offset = Math.max(0, Math.min(activeMatch.start - before, text.length - length));
  const start = alignCodePointStart(text, offset);
  const end =
    offset + length >= text.length
      ? text.length
      : alignCodePointEnd(text, start + length, activeMatch.end);
  return { start, end };
}

function alignCodePointStart(text: string, offset: number): number {
  if (
    offset > 0 &&
    offset < text.length &&
    isHighSurrogate(text.charCodeAt(offset - 1)) &&
    isLowSurrogate(text.charCodeAt(offset))
  )
    return offset - 1;
  return offset;
}

function alignCodePointEnd(text: string, offset: number, requiredEnd: number): number {
  if (
    offset > 0 &&
    offset < text.length &&
    isHighSurrogate(text.charCodeAt(offset - 1)) &&
    isLowSurrogate(text.charCodeAt(offset))
  )
    return offset - 1 >= requiredEnd ? offset - 1 : offset + 1;
  return offset;
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}

function normalizePreview(
  text: string,
  start: number,
  end: number,
): {
  readonly ranges: ReadonlyArray<{ readonly end: number; readonly start: number }>;
  readonly text: string;
} {
  const ranges: Array<{ end: number; start: number }> = [];
  let normalized = '';
  let pendingWhitespace: { end: number; start: number } | null = null;
  let offset = start;
  for (const symbol of text.slice(start, end)) {
    const symbolEnd = offset + symbol.length;
    if (/\s/u.test(symbol)) {
      pendingWhitespace ??= { start: offset, end: symbolEnd };
      pendingWhitespace.end = symbolEnd;
      offset = symbolEnd;
      continue;
    }
    if (pendingWhitespace !== null && normalized.length > 0) {
      normalized += ' ';
      ranges.push(pendingWhitespace);
    }
    pendingWhitespace = null;
    normalized += symbol;
    for (let index = 0; index < symbol.length; index += 1)
      ranges.push({ start: offset, end: symbolEnd });
    offset = symbolEnd;
  }
  return { ranges, text: normalized };
}
