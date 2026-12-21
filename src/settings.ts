import type { ResolvedReadingColors } from './document-core/reading.js';
export type PageColors = Pick<ResolvedReadingColors, 'background' | 'foreground'>;

export interface AnnotationPaletteEntry {
  readonly name: string;
  readonly color: string;
  readonly meaning: string;
}

export const DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE = '> {{quote}}\n\n{{comment}}\n\n{{link}}';

export const DEFAULT_PALETTE: readonly AnnotationPaletteEntry[] = [
  { name: 'Yellow', color: '#ffd400', meaning: '' },
  { name: 'Red', color: '#ff6666', meaning: '' },
  { name: 'Green', color: '#5fb236', meaning: '' },
  { name: 'Blue', color: '#2ea8e5', meaning: '' },
  { name: 'Purple', color: '#a28ae5', meaning: '' },
  { name: 'Magenta', color: '#e56eee', meaning: '' },
  { name: 'Orange', color: '#f19837', meaning: '' },
  { name: 'Gray', color: '#aaaaaa', meaning: '' },
];

export function isColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value);
}

function isEntry(value: unknown): value is AnnotationPaletteEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<AnnotationPaletteEntry>;
  return (
    isColor(entry.color) &&
    typeof entry.name === 'string' &&
    entry.name.trim().length > 0 &&
    typeof entry.meaning === 'string'
  );
}

export function validPalette(value: unknown): value is readonly AnnotationPaletteEntry[] {
  return (
    Array.isArray(value) &&
    value.length === DEFAULT_PALETTE.length &&
    value.every(isEntry) &&
    new Set(value.map((entry) => entry.color.toLowerCase())).size === value.length
  );
}
