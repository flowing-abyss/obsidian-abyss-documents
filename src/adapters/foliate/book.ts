import type { FoliateBook } from 'foliate-js/paginator.js';
import type { EpubMark } from './epub-state.js';

export type { FoliateBook };

export const hiddenBookContent =
  '[hidden],[aria-hidden=true],style,script,svg,template,[style*="display:none" i],[style*="display: none" i],[style*="visibility:hidden" i],[style*="visibility: hidden" i]';

// The source and XML DOM use UTF-16. Selectors count Unicode scalars.
// Keep allocation bounded even for books that use one very long section.
export function matchesSource(text: string, mark: EpubMark): boolean {
  const { start, exact, prefix, suffix } = mark;
  let index = start;
  for (const match of text.matchAll(/[\u{10000}-\u{10ffff}]/gu)) {
    if (match.index >= index) break;
    index++;
  }
  if (!text.startsWith(exact, index)) return false;
  const end = index + exact.length;
  return (
    Array.from(text.slice(Math.max(0, index - 48), index))
      .slice(-24)
      .join('') === prefix &&
    Array.from(text.slice(end, end + 48))
      .slice(0, 24)
      .join('') === suffix
  );
}

export function markSection(book: FoliateBook, mark: EpubMark): number {
  const index = book.sections.findIndex((section) => section.id === mark.source);
  const text = book.sections[index]?.sourceText;
  return text !== undefined && !matchesSource(text, mark) ? -1 : index;
}
