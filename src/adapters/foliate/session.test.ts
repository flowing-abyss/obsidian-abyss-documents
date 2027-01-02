import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { readerFeatures } from '../../reader/reader-features.js';
import { EpubArchive } from './epub-archive.js';
import { sampleBook } from './fixture.test-support.js';
import { EpubAdapter } from './session.js';

const signal = new AbortController().signal;

const mark = {
  source: 'a.xhtml',
  created: '2026-01-01T00:00:00Z',
  color: '#ffff00',
  id: crypto.randomUUID(),
  start: 6,
  end: 7,
  exact: '🌙',
  prefix: 'hello ',
  suffix: ' world',
  comment: 'Moon',
};

function fixture(bytes = sampleBook()) {
  const path = 'Books/Night.EPUB';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const source = app.vault.getAbstractFileByPath(path);
  if (!(source instanceof TFile)) throw new Error('Missing fixture');
  const readBinary = vi.fn(async () => Uint8Array.from(bytes).buffer);
  return { adapter: new EpubAdapter({ readBinary }), file: source.asOriginalType2__(), readBinary };
}

it('opens an EPUB with text controls, persists highlights and resumes in the second chapter', async () => {
  const { adapter, file, readBinary } = fixture();
  expect(adapter.supports(file)).toBe(true);
  const session = await adapter.open(file, signal);
  expect(session.sectionLocation?.(1)).toEqual({
    coordinateSpace: 'text',
    section: 1,
    address: 'epubcfi(/6/4)',
  });
  expect(session.sectionLocation?.(2)).toBeUndefined();
  const viewport = await session.createViewport();
  expect(readerFeatures(session, viewport, false).translation).toBe(true);
  expect(readerFeatures(session, viewport, false)).toMatchObject({
    reflow: true,
    pages: false,
    writable: true,
    tabs: ['outline', 'annotations', 'search'],
  });
  expect(await session.getOutline?.()).toMatchObject([{ label: 'Stars' }, { label: 'Night' }]);
  const revision = vi.fn();
  const save = session.createNativeEditableSession(revision);
  expect(save.isDirty).toBe(false);
  save.edit([mark]);
  Object.assign(file, { path: 'Books/Stars.EPUB', name: 'Stars.EPUB' });
  expect(session.descriptor).toMatchObject({ path: 'Books/Stars.EPUB', name: 'Stars.EPUB' });
  const location = { coordinateSpace: 'text', section: 1, address: 'epubcfi(/6/4)' } as const;
  save.queueReadingPosition(location);
  expect(revision).toHaveBeenLastCalledWith(2);
  const prepared = await save.prepare(2, signal);
  await viewport.destroy();
  await session.close();

  readBinary.mockResolvedValue(Uint8Array.from(prepared.bytes).buffer);
  const reopened = await adapter.open(file, signal);
  expect(reopened.initialReadingPosition).toEqual(location);
  const list = vi.fn();
  await reopened.listAnnotations?.(signal, list);
  expect(list).toHaveBeenCalledWith([
    expect.objectContaining({ selectedText: '🌙', comment: 'Moon' }),
  ]);
  await reopened.close();
});

it('refreshes an open reader with a disjoint highlight added by another session', async () => {
  const { adapter, file, readBinary } = fixture();
  const session = await adapter.open(file, signal);
  const viewport = await session.createViewport();
  const events = vi.fn();
  viewport.onEvent(events);
  const save = session.createNativeEditableSession(vi.fn());
  const local = {
    ...mark,
    id: crypto.randomUUID(),
    start: 0,
    end: 5,
    exact: 'hello',
    prefix: '',
    suffix: ' 🌙 world',
  };
  save.edit([local]);
  const other = await adapter.open(file, signal);
  const remote = other.createNativeEditableSession(vi.fn());
  remote.edit([mark]);
  readBinary.mockResolvedValue(Uint8Array.from((await remote.prepare(1, signal)).bytes).buffer);
  await save.rebase(signal);
  expect(events).toHaveBeenCalledWith({
    type: 'annotations-updated',
    annotations: [
      expect.objectContaining({ selectedText: '🌙' }),
      expect.objectContaining({ selectedText: 'hello' }),
    ],
  });
  await other.close();
  await viewport.destroy();
  await session.close();
});

it('offers page navigation without text editing for fixed layout books', async () => {
  const { adapter, file } = fixture(sampleBook('fixed', 'pre-paginated'));
  const session = await adapter.open(file, signal);
  const viewport = await session.createViewport();
  expect(viewport.pageCount).toBe(2);
  expect(readerFeatures(session, viewport, false)).toMatchObject({
    pages: true,
    writable: false,
    tabs: ['outline'],
  });
  expect(session.annotationCapabilities?.canCopyText).toBe(false);
  await viewport.destroy();
  await session.close();
});

it('keeps unrecognized embedded state readable without offering to overwrite it', async () => {
  const bytes = new EpubArchive(sampleBook()).replace(
    new Map([
      ['META-INF/annotations.json', new TextEncoder().encode('{"version":99}')],
      ['META-INF/metadata.xml', new TextEncoder().encode('<other/>')],
    ]),
  );
  const { adapter, file } = fixture(bytes);
  const session = await adapter.open(file, signal);
  expect(session.annotationCapabilities?.readOnlyReason).toBeTruthy();
  expect(session.capabilities.has('annotation-write')).toBe(false);
  expect(session.capabilities.has('position-write')).toBe(false);
  expect(session.capabilities.has('text-search')).toBe(true);
  await session.close();
});

it('distinguishes cancellation during read from a damaged archive', async () => {
  const { adapter, file } = fixture(new Uint8Array([0]));
  const controller = new AbortController();
  const pending = adapter.open(file, controller.signal);
  controller.abort();
  await expect(pending).rejects.toBe(controller.signal.reason);
  await expect(adapter.open(file, signal)).rejects.toMatchObject({
    name: 'DocumentOpenError',
    path: file.path,
  });
});
