import {
  isReaderLayout,
  isReadingProfileId,
  type ReaderLayout,
  type ReadingProfileId,
} from './document-core/reading.js';
import { DEFAULT_CUSTOM_PROFILE } from './reader/reading-profiles.js';
import {
  ANNOTATION_TOOLS,
  DEFAULT_PALETTE,
  DEFAULT_TOOLS,
  isColor,
  validPalette,
  type AnnotationPaletteEntry,
  type PageColors,
  type WritableAnnotationTool,
} from './settings.js';

export interface PluginData {
  readonly schemaVersion: 3;
  readonly tools: readonly WritableAnnotationTool[];
  readonly palette: readonly AnnotationPaletteEntry[];
  readonly custom: PageColors;
  readonly profileByFingerprint: Readonly<Record<string, ReadingProfileId>>;
  readonly imageInversionByFingerprint: Readonly<Record<string, boolean>>;
  readonly layoutByFingerprint: Readonly<Record<string, ReaderLayout>>;
}

export const DEFAULT_DATA: PluginData = {
  schemaVersion: 3,
  tools: DEFAULT_TOOLS,
  palette: DEFAULT_PALETTE,
  custom: {
    background: DEFAULT_CUSTOM_PROFILE.background,
    foreground: DEFAULT_CUSTOM_PROFILE.foreground,
  },
  profileByFingerprint: {},
  imageInversionByFingerprint: {},
  layoutByFingerprint: {},
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function documentChoices(
  data: Record<string, unknown>,
): Pick<PluginData, 'layoutByFingerprint' | 'profileByFingerprint'> {
  const layoutByFingerprint: Record<string, ReaderLayout> = {};
  for (const [key, layout] of Object.entries(record(data['layoutByFingerprint']))) {
    if (isReaderLayout(layout) && key !== '__proto__')
      layoutByFingerprint[key] = { pages: layout.pages, scrolling: layout.scrolling };
  }
  const profileByFingerprint: Record<string, ReadingProfileId> = {};
  for (const [key, profile] of Object.entries(record(data['profileByFingerprint']))) {
    if (isReadingProfileId(profile) && key !== '__proto__') profileByFingerprint[key] = profile;
  }
  return { layoutByFingerprint, profileByFingerprint };
}

function readTools(value: unknown): readonly WritableAnnotationTool[] {
  if (!Array.isArray(value)) return DEFAULT_TOOLS;
  const tools = ANNOTATION_TOOLS.map(({ tool }) => tool).filter((tool) => value.includes(tool));
  return tools.length === value.length ? tools : DEFAULT_TOOLS;
}

function readData(value: unknown): PluginData {
  const data = record(value);
  if (data['schemaVersion'] !== DEFAULT_DATA.schemaVersion) return DEFAULT_DATA;
  const palette = data['palette'];
  const { background, foreground } = record(data['custom']);
  return {
    schemaVersion: DEFAULT_DATA.schemaVersion,
    tools: readTools(data['tools']),
    custom:
      isColor(background) && isColor(foreground) ? { background, foreground } : DEFAULT_DATA.custom,
    palette: validPalette(palette)
      ? palette.map(({ name, color, meaning }) => ({ name, color, meaning }))
      : DEFAULT_PALETTE,
    imageInversionByFingerprint: Object.fromEntries(
      Object.entries(record(data['imageInversionByFingerprint'])).filter(
        (entry): entry is [string, boolean] =>
          typeof entry[1] === 'boolean' && entry[0] !== '__proto__',
      ),
    ),
    ...documentChoices(data),
  };
}

interface PluginDataPersistence {
  loadData(): Promise<unknown>;
  saveData(data: PluginData): Promise<void>;
}

export class PluginDataStore {
  private writeQueue: Promise<void> = Promise.resolve();

  private currentSnapshot: PluginData = DEFAULT_DATA;

  constructor(private readonly persistence: PluginDataPersistence) {}

  get snapshot(): PluginData {
    return this.currentSnapshot;
  }

  async load(): Promise<PluginData> {
    this.currentSnapshot = readData(await this.persistence.loadData());
    return this.snapshot;
  }

  update(mutator: (data: PluginData) => PluginData): Promise<void> {
    const update = this.writeQueue.then(async () => {
      const next = mutator(this.snapshot);
      await this.persistence.saveData(next);
      this.currentSnapshot = next;
    });
    this.writeQueue = update.catch(() => undefined);
    return update;
  }
}
