import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_DATA, type PluginData, PluginDataStore } from './plugin-data.js';

function setup(value: unknown) {
  const persistence = {
    loadData: vi.fn(async () => value),
    saveData: vi.fn(async (_value: PluginData) => {}),
  };
  return { store: new PluginDataStore(persistence), ...persistence };
}
describe('reader preferences', () => {
  it('follows the Obsidian language by default without rewriting older data', async () => {
    for (const data of [null, { schemaVersion: 3 }]) {
      const { store, saveData } = setup(data);
      expect((await store.load()).translation).toEqual({ enabled: false, targetLanguage: 'auto' });
      expect(saveData).not.toHaveBeenCalled();
    }
  });

  it('requires an opt-in even when old builds serialized their enabled default', async () => {
    const { store, saveData } = setup({
      schemaVersion: 3,
      translation: { enabled: true, targetLanguage: 'ru' },
    });
    expect((await store.load()).translation).toEqual({ enabled: false, targetLanguage: 'ru' });
    expect(saveData).not.toHaveBeenCalled();
    await store.update((data) => ({
      ...data,
      translation: { enabled: true, targetLanguage: 'ru' },
    }));
    const saved = saveData.mock.calls[0]?.[0];
    const reopened = setup(saved);
    expect((await reopened.store.load()).translation).toEqual({
      enabled: true,
      targetLanguage: 'ru',
    });
    await reopened.store.update((data) => ({
      ...data,
      translation: { enabled: false, targetLanguage: 'ru' },
    }));
    expect(
      (await setup(reopened.saveData.mock.calls[0]?.[0]).store.load()).translation?.enabled,
    ).toBe(false);
  });

  it('keeps translation off across unrelated changes and discards unknown fields', async () => {
    const { store, saveData } = setup({
      schemaVersion: 3,
      translation: { enabled: false, targetLanguage: 'fr', extra: 'discard' },
    });
    await store.load();
    await store.update((data) => ({ ...data, profile: 'dark' }));
    const saved = saveData.mock.calls[0]?.[0];
    expect(saved?.translation).toEqual({ enabled: false, targetLanguage: 'fr' });
    expect((await setup(saved).store.load()).translation).toEqual(saved?.translation);
  });

  it.each([['invalid'], [null], [['fr']]])(
    'keeps translation off with malformed language %j',
    async (targetLanguage) => {
      const { store } = setup({
        schemaVersion: 3,
        translation: { enabled: false, targetLanguage },
      });
      expect((await store.load()).translation).toEqual({ enabled: false, targetLanguage: 'auto' });
    },
  );

  it('defaults just the format when a stored template is invalid', async () => {
    const { store } = setup({ schemaVersion: 3, annotationFormat: '{{typo}}', tools: [] });
    const data = await store.load();
    expect(data.annotationFormat).toContain('{{title}}');
    expect(data.tools).toEqual([]);
  });

  it('updates only the previous stock format and leaves customized lines intact', async () => {
    const previous = `> [!quote{% if color %}|{{color}}{% endif %}]+ {{title}}{% if created %} · {{created}}{% endif %}
{% if quote %}
> > {{quote}}
{% endif %}
{% if image %}
> > {{image}}
{% endif %}
> > – {{link}}
{% if comment %}
>
> {{comment}}
{% endif %}
`;
    const load = async (annotationFormat: string) =>
      (await setup({ schemaVersion: 3, annotationFormat }).store.load()).annotationFormat;
    expect(await load(previous)).toContain('> > - {{link}}');
    expect(await load(previous)).toContain('{{quote|unwrap}}');
    expect(await load(`${previous}\n`)).toBe(`${previous}\n`);
    expect(await load('> > – {{link}}')).toBe('> > – {{link}}');
    const { store, saveData } = setup({ schemaVersion: 3, annotationFormat: previous });
    await store.load();
    expect(saveData).not.toHaveBeenCalled();
    await store.update((data) => ({ ...data, annotationFormat: previous }));
    expect((await setup(saveData.mock.calls[0]?.[0]).store.load()).annotationFormat).toBe(previous);
  });

  it('keeps following the built-in format after a reset', async () => {
    const { store, saveData } = setup({ ...DEFAULT_DATA, annotationFormat: '{{link}}' });
    await store.load();
    await store.update((data) => ({ ...data, annotationFormat: DEFAULT_DATA.annotationFormat }));
    const saved = saveData.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ useDefaultAnnotationFormat: true });
    const reopened = setup({ ...saved, annotationFormat: 'Earlier default' });
    expect((await reopened.store.load()).annotationFormat).toBe(DEFAULT_DATA.annotationFormat);
  });

  it('keeps an empty toolbar choice and validates saved tool lists on load', async () => {
    const saved = setup({ schemaVersion: 3, tools: ['arrow', 'underline'] });
    expect((await saved.store.load()).tools).toEqual(['arrow', 'underline']);
    expect(saved.saveData).not.toHaveBeenCalled();
    const empty = setup({ schemaVersion: 3, tools: [] });
    expect((await empty.store.load()).tools).toEqual([]);
    for (const tools of [undefined, 'ink', ['unknown'], ['select'], ['ink', 'ink']]) {
      expect((await setup({ schemaVersion: 3, tools }).store.load()).tools).toEqual([
        'highlight',
        'ink',
        'freetext',
        'area',
      ]);
    }
  });

  it('retains the order of unchecked tools and ignores invalid orders without losing pins', async () => {
    const pins = { schemaVersion: 3, tools: ['ink', 'highlight'] };
    const toolOrder = ['ink', 'freetext', 'highlight'];
    const { store, saveData } = setup({ ...pins, toolOrder });
    await store.load();
    await store.update((data) => ({ ...data, profile: 'dark' }));
    expect(await setup(saveData.mock.calls[0]?.[0]).store.load()).toMatchObject({
      tools: pins.tools,
      toolOrder,
    });
    const invalid = await setup({ ...pins, toolOrder: ['ink', 'ink'] }).store.load();
    expect(invalid.tools).toEqual(pins.tools);
    expect(invalid.toolOrder).toBeUndefined();
  });

  it('imports matching document choices once and saves readable reader preferences', async () => {
    const layout = { pages: 'facing', scrolling: 'page-by-page' };
    const { store, saveData } = setup({
      schemaVersion: 3,
      imageInversionByFingerprint: { book: false },
      profileByFingerprint: { book: 'dark', other: 'dark', old: 'unknown' },
      layoutByFingerprint: { book: layout, other: { ...layout, extra: true } },
      annotationFormat: '{{comment}}',
    });
    const data = await store.load();
    expect(data).toEqual({
      ...DEFAULT_DATA,
      profile: 'dark',
      invertImages: false,
      layout,
      annotationFormat: '{{comment}}',
    });
    expect(saveData).not.toHaveBeenCalled();
    await store.update((current) => ({ ...current, invertImages: true }));
    const saved = saveData.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ profile: 'dark', invertImages: true, layout });
    expect(JSON.stringify(saved)).not.toContain('Fingerprint');
    expect(await setup(saved).store.load()).toEqual(store.snapshot);
  });

  it('uses defaults for conflicting documents and honors explicit global values', async () => {
    const old = {
      schemaVersion: 3,
      imageInversionByFingerprint: { a: true, b: false },
      profileByFingerprint: { a: 'dark', b: 'light' },
      layoutByFingerprint: {
        a: { pages: 'facing', scrolling: 'continuous' },
        b: { pages: 'single', scrolling: 'page-by-page' },
      },
    };
    expect(await setup(old).store.load()).toEqual(DEFAULT_DATA);
    const current = { ...DEFAULT_DATA, profile: 'sepia', invertImages: false };
    expect(await setup({ ...old, ...current }).store.load()).toEqual(current);
  });

  it('round trips the palette, custom theme and reader choices without saving on load', async () => {
    const data = {
      ...DEFAULT_DATA,
      annotationFormat: '{{link}}',
      custom: { background: '#eeeeee', foreground: '#131313' },
      palette: DEFAULT_DATA.palette
        .slice(1, 4)
        .reverse()
        .map((entry, index) =>
          index !== 0 ? entry : { color: '#fed321', meaning: 'Check', name: 'Gold' },
        ),
      invertImages: false,
      profile: 'custom',
      layout: { pages: 'facing', scrolling: 'page-by-page' },
    };
    const { store, saveData } = setup({ ...data, debugLogging: true });
    expect(await store.load()).toEqual(data);
    expect(saveData).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    null,
    0,
    {},
    { schemaVersion: 1 },
    { schemaVersion: 2 },
    { schemaVersion: 99 },
  ])('ignores unsupported data %j', async (value) => {
    expect(await setup(value).store.load()).toBe(DEFAULT_DATA);
  });
  it('keeps only valid entries and drops foreign fields', async () => {
    const { store } = setup({
      ...DEFAULT_DATA,
      invertImages: 'true',
      palette: [null],
      custom: { foreground: 'x', background: 'red' },
      layout: { pages: 'single', scrolling: 'continuous', extra: 1 },
      profile: 'constructor',
    });
    expect(await store.load()).toEqual(DEFAULT_DATA);
  });
  it('falls back for malformed current-format options', async () => {
    const { store } = setup({ schemaVersion: 3, layout: null, profile: [], invertImages: {} });
    expect(await store.load()).toEqual(DEFAULT_DATA);
  });
  it('serializes independent writes and retries from the last successful snapshot', async () => {
    const { store, saveData } = setup(null);
    await store.load();
    saveData.mockRejectedValueOnce(new Error('disk'));
    const first = store.update((data) => ({ ...data, profile: 'light' }));
    const next = store.update((data) => ({
      ...data,
      layout: { pages: 'facing', scrolling: 'continuous' },
    }));
    const last = store.update((data) => ({
      ...data,
      invertImages: true,
    }));
    await expect(first).rejects.toThrow('disk');
    await Promise.all([next, last]);
    expect(saveData).toHaveBeenCalledTimes(3);
    expect(store.snapshot).toEqual({
      ...DEFAULT_DATA,
      invertImages: true,
      layout: { pages: 'facing', scrolling: 'continuous' },
    });
  });
});
