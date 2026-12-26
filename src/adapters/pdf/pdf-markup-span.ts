import { isConvertibleAnnotationType } from '../../document-core/annotations.js';

// Offsets are relative so the whole span can move with an inserted page.
// A repeated /NM alone is never sufficient to associate copied pages.
// Bound eager page reads from untrusted PDFs.
export const MAX_SPAN_PAGES = 100;
export type Span = readonly [offset: number, count: number];

export function readSpan(data: unknown, kind: unknown, pageIndex: number): Span | undefined {
  if (!Array.isArray(data) || data.length !== 2 || !isConvertibleAnnotationType(kind)) return;
  const [offset, count] = data as [number, number];
  return validSpan(offset, count, pageIndex) ? [offset, count] : undefined;
}
function validSpan(offset: number, count: number, pageIndex: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(count) &&
    count > 1 &&
    count <= MAX_SPAN_PAGES &&
    offset >= 0 &&
    offset < count &&
    offset <= pageIndex
  );
}

interface Fragment {
  readonly pageIndex: number;
  readonly abyssSpan?: Span | undefined;
  readonly abyssKind: unknown;
  readonly comment: string;
  readonly color: unknown;
}

export function completeSpan(parts: readonly Fragment[]): boolean {
  const first = parts[0];
  return (
    first !== undefined &&
    parts.every(
      (part, index) =>
        part.pageIndex === first.pageIndex + index &&
        part.abyssSpan?.[0] === index &&
        part.abyssSpan[1] === parts.length &&
        part.abyssKind === first.abyssKind &&
        part.comment === first.comment &&
        String(part.color) === String(first.color),
    )
  );
}
