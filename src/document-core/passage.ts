export interface Passage {
  readonly start: number;
  readonly end: number;
  readonly section: number;
  readonly source: string;
  readonly heading: string;
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly kind: 'literal' | 'semantic' | 'annotation';
  readonly version: string;
  readonly annotation?: string;
}

export function isPassage(value: unknown): value is Passage {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Passage;
  return (
    [item.section, item.start, item.end].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    item.end > item.start &&
    [item.source, item.heading, item.exact, item.prefix, item.suffix, item.version].every(
      (s) => typeof s === 'string',
    ) &&
    item.source.length > 0 &&
    item.exact.length > 0 &&
    ['literal', 'semantic', 'annotation'].includes(item.kind) &&
    (item.annotation === undefined || typeof item.annotation === 'string')
  );
}

function compact(text: string): string {
  return text.replace(/\s+/gu, '');
}

function locate(text: string, quote: Passage, start: number): number {
  const exact = compact(quote.exact);
  if (exact.length === 0) return -1;
  const prefix = compact(quote.prefix);
  const suffix = compact(quote.suffix);
  let best = -1;
  let rank = -1;
  for (let i = text.indexOf(exact); i >= 0; i = text.indexOf(exact, i + 1)) {
    const context =
      Number(text.endsWith(prefix, i)) + Number(text.startsWith(suffix, i + exact.length));
    const score = context * 2 + Number(i === start);
    if (score === rank) best = -1;
    if (score > rank) {
      best = i;
      rank = score;
    }
  }
  return best;
}

// Native ranges count UTF-16. Paragraph separators and whitespace can differ
// between the index, the preview and the mounted book.
export function findPassage(
  text: string,
  quote: Passage,
): Pick<Passage, 'start' | 'end'> | undefined {
  if (
    quote.exact.trim().length > 0 &&
    text.slice(quote.start, quote.end) === quote.exact &&
    text.endsWith(quote.prefix, quote.start) &&
    text.startsWith(quote.suffix, quote.end)
  )
    return { start: quote.start, end: quote.end };
  let start = locate(compact(text), quote, compact(text.slice(0, quote.start)).length);
  if (start < 0) return undefined;
  let end = start + compact(quote.exact).length;
  for (const match of text.matchAll(/\s+/gu)) {
    if (match.index >= end) break;
    if (match.index <= start) start += match[0].length;
    end += match[0].length;
  }
  return { start, end };
}
