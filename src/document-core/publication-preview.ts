import type { PreviewMatchRange } from './document.js';
import { findPassage, type Passage } from './passage.js';

export interface PublicationPreview {
  kind: 'epub' | 'book' | 'word';
  sections: string[];
  initialSection: number;
  chapter(index: number): Promise<string>;
  resolve(
    index: number,
    passage: Passage,
  ): Promise<(PreviewMatchRange & { text: string; section: number }) | undefined>;
}

export function publicationPreview(
  info: Pick<PublicationPreview, 'kind' | 'sections' | 'initialSection'>,
  read: (index: number) => Promise<string>,
  signal: AbortSignal,
): PublicationPreview {
  const recent = new Map<number, string>();
  async function chapter(index: number): Promise<string> {
    signal.throwIfAborted();
    if (info.sections[index] === undefined) throw new RangeError('Unknown document section.');
    const text = recent.get(index) ?? (await read(index));
    signal.throwIfAborted();
    if (text.length <= 2_000_000) {
      recent.delete(index);
      recent.set(index, text);
      if (recent.size > 3) recent.delete(recent.keys().next().value ?? index);
    }
    return text;
  }
  return {
    ...info,
    chapter,
    async resolve(index, passage) {
      const section =
        info.sections[index] === passage.source ? index : info.sections.indexOf(passage.source);
      if (section < 0) return undefined;
      const text = await chapter(section);
      const range = findPassage(text, passage);
      return range === undefined ? undefined : { section, text, ...range };
    },
  };
}
