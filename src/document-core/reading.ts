export type ReaderScale = number | 'page-width' | 'page-fit' | 'page-height';

type ReaderPages = 'single' | 'facing';

type ReaderScrolling = 'continuous' | 'page-by-page';

export interface ReaderLayout {
  readonly pages: ReaderPages;
  readonly scrolling: ReaderScrolling;
}

export const DOUBLE_TAP_MS = 350;
export const DOUBLE_TAP_DISTANCE = 24;

// Coordinates are in CSS pixels relative to the complete reading surface.
export function pageSide(x: number, width: number): -1 | 0 | 1 {
  const edge = Math.min(88, Math.max(44, width * 0.14), width / 4);
  if (x <= edge) return -1;
  return x >= width - edge ? 1 : 0;
}

export function adjacentPage(
  layout: ReaderLayout,
  current: number,
  direction: -1 | 1,
  pageCount: number,
): number | null {
  const step = layout.pages === 'facing' ? 2 : 1;
  const target = (Math.floor(current / step) + direction) * step;
  return target >= 0 && target < pageCount ? target : null;
}

export const DEFAULT_READER_LAYOUT: ReaderLayout = {
  pages: 'single',
  scrolling: 'continuous',
};

export type ReadingProfileId =
  'default' | 'follow-obsidian' | 'light' | 'sepia' | 'dark' | 'custom';

export interface TextPreferences {
  readonly layout: ReaderLayout;
  readonly scale: number;
}
export const DEFAULT_TEXT_PREFERENCES: TextPreferences = {
  layout: { pages: 'facing', scrolling: 'page-by-page' },
  scale: 1,
};
export interface ReadingPreferences {
  readonly reflow?: TextPreferences | undefined;
  readonly profile: ReadingProfileId;
  readonly invertImages: boolean | 'auto';
  readonly layout: ReaderLayout;
}

export interface ResolvedReadingProfile {
  readonly pageColors: { readonly background: string; readonly foreground: string } | null;
  readonly brightness: number;
  readonly contrast: number;
  readonly imageDim: number;
}

export interface ResolvedReadingColors {
  readonly background: string;
  readonly foreground: string;
  readonly brightness: number;
  readonly contrast: number;
  readonly imageDim: number;
}

export type ReadingAppearance = ResolvedReadingColors | ResolvedReadingProfile;

export function isReadingProfileId(value: unknown): value is ReadingProfileId {
  return (
    value === 'default' ||
    value === 'follow-obsidian' ||
    value === 'light' ||
    value === 'sepia' ||
    value === 'dark' ||
    value === 'custom'
  );
}

export function isReaderLayout(value: unknown): value is ReaderLayout {
  if (typeof value !== 'object' || value === null) return false;
  const layout = value as Partial<ReaderLayout>;
  return (
    (layout.pages === 'single' || layout.pages === 'facing') &&
    (layout.scrolling === 'continuous' || layout.scrolling === 'page-by-page')
  );
}
