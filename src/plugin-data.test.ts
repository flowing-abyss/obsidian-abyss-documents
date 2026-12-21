import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_DATA, PluginDataStore } from './plugin-data.js';

function setup(value: unknown) {
  const persistence = {
    loadData: vi.fn(async () => value),
    saveData: vi.fn(async (_value: unknown) => {}),
  };
  return { store: new PluginDataStore(persistence), ...persistence };
}
describe('reader preferences', () => {
  it('keeps an empty toolbar choice and validates saved tool lists on load', async () => {
    const saved = setup({ schemaVersion: 3, tools: ['underline', 'arrow'] });
    expect((await saved.store.load()).tools).toEqual(['underline', 'arrow']);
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

  it('round trips the palette, custom theme and document choices without saving on load', async () => {
    const data = {
      ...DEFAULT_DATA,
      custom: { background: '#eeeeee', foreground: '#131313' },
      palette: DEFAULT_DATA.palette
        .slice(1, 4)
        .reverse()
        .map((entry, index) =>
          index !== 0 ? entry : { color: '#fed321', meaning: 'Check', name: 'Gold' },
        ),
      imageInversionByFingerprint: { one: true, two: false },
      profileByFingerprint: { one: 'dark', two: 'custom' },
      layoutByFingerprint: {
        one: { pages: 'facing', scrolling: 'page-by-page' },
        two: { pages: 'single', scrolling: 'continuous' },
      },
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
      imageInversionByFingerprint: { x: 'true' },
      palette: [null],
      custom: { foreground: 'x', background: 'red' },
      layoutByFingerprint: {
        a: null,
        b: { pages: 'single', scrolling: 'continuous', extra: 1 },
        c: { pages: 'facing', scrolling: 'broken' },
      },
      profileByFingerprint: { a: 'sepia', b: 'other', c: 'constructor' },
    });
    expect(await store.load()).toEqual({
      ...DEFAULT_DATA,
      layoutByFingerprint: { b: { pages: 'single', scrolling: 'continuous' } },
      profileByFingerprint: { a: 'sepia' },
    });
  });
  it('falls back for malformed current-format options', async () => {
    const { store } = setup({
      schemaVersion: 3,
      layoutByFingerprint: null,
      profileByFingerprint: [],
    });
    expect(await store.load()).toEqual(DEFAULT_DATA);
  });
  it('serializes independent writes and retries from the last successful snapshot', async () => {
    const { store, saveData } = setup(null);
    await store.load();
    saveData.mockRejectedValueOnce(new Error('disk'));
    const first = store.update((data) => ({ ...data, profileByFingerprint: { bad: 'light' } }));
    const next = store.update((data) => ({
      ...data,
      layoutByFingerprint: { a: { pages: 'single', scrolling: 'continuous' } },
    }));
    const last = store.update((data) => ({
      ...data,
      profileByFingerprint: { ...data.profileByFingerprint, b: 'dark' },
    }));
    await expect(first).rejects.toThrow('disk');
    await Promise.all([next, last]);
    expect(saveData).toHaveBeenCalledTimes(3);
    expect(store.snapshot).toEqual({
      ...DEFAULT_DATA,
      profileByFingerprint: { b: 'dark' },
      layoutByFingerprint: { a: { pages: 'single', scrolling: 'continuous' } },
    });
  });
});
