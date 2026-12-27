import {
  DEFAULT_READER_LAYOUT,
  isReaderLayout,
  isReadingProfileId,
  type ReaderLayout,
  type ReadingPreferences,
} from './document-core/reading.js';
import { annotationTemplateError } from './reader/annotation-template.js';
import { DEFAULT_CUSTOM_PROFILE } from './reader/reading-profiles.js';
import {
  DEFAULT_TRANSLATION,
  TRANSLATION_LANGUAGES,
  type TranslationSettings,
} from './reader/translation-languages.js';
import {
  ANNOTATION_TOOLS,
  DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
  DEFAULT_PALETTE,
  DEFAULT_TOOLS,
  isColor,
  validPalette,
  type AnnotationPaletteEntry,
  type PageColors,
  type WritableAnnotationTool,
} from './settings.js';

export interface PluginData extends ReadingPreferences {
  readonly schemaVersion: 3;
  readonly annotationFormat: string;
  readonly translation?: TranslationSettings;
  readonly tools: readonly WritableAnnotationTool[];
  readonly toolOrder?: readonly WritableAnnotationTool[];
  readonly palette: readonly AnnotationPaletteEntry[];
  readonly custom: PageColors;
}

export const DEFAULT_DATA: PluginData = {
  schemaVersion: 3,
  annotationFormat: DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
  translation: DEFAULT_TRANSLATION,
  tools: DEFAULT_TOOLS,
  palette: DEFAULT_PALETTE,
  custom: {
    background: DEFAULT_CUSTOM_PROFILE.background,
    foreground: DEFAULT_CUSTOM_PROFILE.foreground,
  },
  profile: 'default',
  invertImages: 'auto',
  layout: DEFAULT_READER_LAYOUT,
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Earlier schema 3 snapshots stored preferences per PDF without timestamps.
// Only carry a choice forward if all valid entries agree.
function sharedChoice<T>(
  [current, previous]: [unknown, unknown],
  valid: (value: unknown) => value is T,
  fallback: T,
  equal: (a: T, b: T) => boolean = (a, b) => a === b,
): T {
  if (current !== undefined) return valid(current) ? current : fallback;
  let choice: T | undefined;
  for (const [id, value] of Object.entries(record(previous))) {
    if (id === '__proto__' || !valid(value)) continue;
    if (choice !== undefined && !equal(choice, value)) return fallback;
    choice = value;
  }
  return choice ?? fallback;
}

function readingPreferences(data: Record<string, unknown>): ReadingPreferences {
  const { pages, scrolling } = sharedChoice<ReaderLayout>(
    [data['layout'], data['layoutByFingerprint']],
    isReaderLayout,
    DEFAULT_READER_LAYOUT,
    (left, right) => left.pages === right.pages && left.scrolling === right.scrolling,
  );
  return {
    layout: { pages, scrolling },
    profile: sharedChoice(
      [data['profile'], data['profileByFingerprint']],
      isReadingProfileId,
      DEFAULT_DATA.profile,
    ),
    invertImages: sharedChoice(
      [data['invertImages'], data['imageInversionByFingerprint']],
      (value): value is ReadingPreferences['invertImages'] =>
        typeof value === 'boolean' || value === 'auto',
      DEFAULT_DATA.invertImages,
    ),
  };
}

function readTools(value: unknown): readonly WritableAnnotationTool[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tools = ANNOTATION_TOOLS.map(({ tool }) => tool).filter((tool) => value.includes(tool));
  return tools.length === value.length
    ? tools.sort((a, b) => value.indexOf(a) - value.indexOf(b))
    : undefined;
}

// The previous default was persisted even when only unrelated preferences changed.
const INITIAL_ANNOTATION_TEMPLATE = `> [!quote{% if color %}|{{color}}{% endif %}]+ {{title}}{% if created %} · {{created}}{% endif %}
{% if quote %}
> > {{quote}}
{% endif %}
> > - {{link}}
{% if comment %}
>
> {{comment}}
{% endif %}`;

const DASH_ANNOTATION_TEMPLATE = `${INITIAL_ANNOTATION_TEMPLATE.replace(
  '> > - {{link}}',
  '{% if image %}\n> > {{image}}\n{% endif %}\n> > – {{link}}',
)}\n`;

function readAnnotationFormat(data: Record<string, unknown>): string {
  const value = data['annotationFormat'];
  const useDefault = data['useDefaultAnnotationFormat'];
  const previousDefault =
    value === INITIAL_ANNOTATION_TEMPLATE ||
    value === `${INITIAL_ANNOTATION_TEMPLATE}\n` ||
    value === DASH_ANNOTATION_TEMPLATE;
  if (useDefault === true || (useDefault === undefined && previousDefault))
    return DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE;
  return typeof value === 'string' && annotationTemplateError(value) === null
    ? value
    : DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE;
}

function readData(value: unknown): PluginData {
  const data = record(value);
  if (data['schemaVersion'] !== DEFAULT_DATA.schemaVersion) return DEFAULT_DATA;
  const palette = data['palette'];

  const toolOrder = readTools(data['toolOrder']);
  const { enabled, optIn, targetLanguage } = record(data['translation']);
  const { background, foreground } = record(data['custom']);
  return {
    schemaVersion: DEFAULT_DATA.schemaVersion,
    annotationFormat: readAnnotationFormat(data),
    translation: {
      // Earlier builds wrote enabled:true even if the user never opened the translation dialog.
      enabled: optIn === true && enabled === true,
      targetLanguage:
        typeof targetLanguage === 'string' && TRANSLATION_LANGUAGES.includes(targetLanguage)
          ? targetLanguage
          : DEFAULT_TRANSLATION.targetLanguage,
    },
    tools: readTools(data['tools']) ?? DEFAULT_TOOLS,
    ...(toolOrder === undefined ? {} : { toolOrder }),
    custom:
      isColor(background) && isColor(foreground) ? { background, foreground } : DEFAULT_DATA.custom,
    palette: validPalette(palette)
      ? palette.map(({ name, color, meaning }) => ({ name, color, meaning }))
      : DEFAULT_PALETTE,
    ...readingPreferences(data),
    ...readTextSettings(data['reflow']),
  };
}

interface PluginDataPersistence {
  loadData(): Promise<unknown>;
  saveData(
    data: PluginData & {
      translation?: TranslationSettings & { optIn?: boolean };
      useDefaultAnnotationFormat: boolean;
    },
  ): Promise<void>;
}

export class PluginDataStore {
  private writeQueue: Promise<void> = Promise.resolve();

  private currentSnapshot: PluginData = DEFAULT_DATA;

  constructor(private readonly persistence: PluginDataPersistence) {}

  get snapshot(): PluginData {
    return this.currentSnapshot;
  }

  waitForWrites(): Promise<void> {
    return this.writeQueue;
  }

  async load(): Promise<PluginData> {
    this.currentSnapshot = readData(await this.persistence.loadData());
    return this.snapshot;
  }

  update(mutator: (data: PluginData) => PluginData): Promise<void> {
    const update = this.writeQueue.then(async () => {
      const next = mutator(this.snapshot);
      await this.persistence.saveData({
        ...next,
        ...(next.translation?.enabled === true
          ? { translation: { ...next.translation, optIn: true } }
          : {}),
        useDefaultAnnotationFormat: next.annotationFormat === DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
      });
      this.currentSnapshot = next;
    });
    this.writeQueue = update.catch(() => undefined);
    return update;
  }
}

function readTextSettings(input: unknown): Pick<PluginData, 'reflow'> {
  const { scale, layout } = record(input);
  return {
    ...(typeof scale === 'number' && scale >= 0.7 && scale <= 2 && isReaderLayout(layout)
      ? { reflow: { scale, layout } }
      : {}),
  };
}
