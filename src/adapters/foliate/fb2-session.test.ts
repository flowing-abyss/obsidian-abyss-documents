import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import {
  DocumentSaveCoordinator,
  SaveConflictError,
} from '../../document-core/save-coordinator.js';
import { readerFeatures } from '../../reader/reader-features.js';
import { baseTokenFor, BinaryWriteBoundary } from '../binary-write-boundary.js';
import { Fb2Adapter } from './session.js';

const signal = new AbortController().signal;
const xml =
  '<?xml version="1.0" encoding="UTF-8"?>\r\n<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>Sky</book-title></title-info><custom-info info-type="owner">кириллица</custom-info></description><body><section><title><p>Sky</p></title><p>Blue <emphasis>🌙</emphasis> moon</p></section></body><binary content-type="image/png" id="a">YWJj</binary></FictionBook>';
const encode = (text: string) => new TextEncoder().encode(text);
const mark = {
  source: '/body[1]/*[1]',
  created: '2026-01-01T00:00:00Z',
  color: '#abcdef',
  id: crypto.randomUUID(),
  start: 8,
  end: 9,
  exact: '🌙',
  prefix: 'SkyBlue ',
  suffix: ' moon',
  comment: 'Луна 🌓',
};
function setup(initial: string | Uint8Array = xml) {
  const path = 'Books/Небо.FB2';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const item = app.vault.getFileByPath(path);
  if (!(item instanceof TFile)) throw new Error('Missing fixture');
  const file = item.asOriginalType2__();
  let bytes: Uint8Array = typeof initial === 'string' ? encode(initial) : initial;
  file.stat.size = bytes.byteLength;
  const readBinary = vi.fn(async () => Uint8Array.from(bytes).buffer);
  const modifyBinary = vi.fn(async (_file: unknown, data: ArrayBuffer) => {
    bytes = new Uint8Array(data);
    file.stat.size = bytes.byteLength;
  });
  const vault = { readBinary, modifyBinary, getFileByPath: () => file };
  const adapter = new Fb2Adapter(vault);
  const coordinator = new DocumentSaveCoordinator(new BinaryWriteBoundary(vault), async () => {
    throw new Error('Wrong parser');
  });
  const open = () => adapter.open(file, signal);
  async function editor() {
    const session = await open();
    const save = session.createNativeEditableSession(vi.fn());
    const flush = async (overwrite = false) =>
      coordinator.save(
        {
          source: save,
          path,
          baseToken: save.baseToken,
          revision: save.pendingRevision,
          ...(overwrite ? { overwrite: await baseTokenFor(bytes, file.stat.mtime) } : {}),
        },
        signal,
      );
    return { session, save, flush };
  }
  return {
    adapter,
    file,
    open,
    editor,
    modifyBinary,
    readBinary,
    contents: () => new TextDecoder().decode(bytes),
    replace: (text: string) => {
      bytes = encode(text);
      file.stat.size = bytes.byteLength;
    },
  };
}
it('edits a binary vault fixture and reopens every committed highlight revision', async () => {
  const f = setup();
  expect(f.adapter.supports(f.file)).toBe(true);
  const updated = { ...mark, comment: 'Исправлено', color: '#345678' };
  let previous: Array<typeof mark> = [];
  for (const next of [[mark], [updated], []]) {
    const { session, save, flush } = await f.editor();
    const viewport = await session.createViewport();
    expect(readerFeatures(session, viewport, false)).toMatchObject({
      reflow: true,
      writable: true,
      tabs: ['outline', 'annotations', 'search'],
    });
    expect(save.marks).toEqual(previous);
    save.edit(next);
    await flush();
    expect(save.isDirty).toBe(false);
    await viewport.destroy();
    await session.close();
    const reopened = await f.open();
    const sink = vi.fn();
    await reopened.listAnnotations?.(signal, sink);
    expect(sink).toHaveBeenCalledWith(
      next.map(
        (m) =>
          expect.objectContaining({
            selectedText: m.exact,
            comment: m.comment,
            color: m.color,
          }) as unknown,
      ),
    );
    await reopened.close();
    previous = next;
  }
  expect(f.modifyBinary).toHaveBeenCalledTimes(3);
  expect(f.contents()).toBe(xml);
});

it('rejects changed XML even when its size and timestamp match, and refuses a forced save', async () => {
  const f = setup();
  const { session, save, flush } = await f.editor();
  save.edit([mark]);
  const foreign = xml.replace('Blue', 'Dark').replace('YWJj', 'ZGVm');
  f.replace(foreign);
  await expect(flush(true)).rejects.toBeInstanceOf(SaveConflictError);
  expect(await save.canRebase(signal)).toBe(false);
  await expect(save.rebase(signal)).rejects.toThrow();
  expect(f.contents()).toBe(foreign);
  expect(f.modifyBinary).not.toHaveBeenCalled();
  expect(save.isDirty).toBe(true);
  await session.close();
});

it('merges independent marks and preserves a conflicting external edit on delete', async () => {
  const f = setup();
  const mine = await f.editor();
  const theirs = await f.editor();
  const second = { ...mark, id: crypto.randomUUID(), comment: 'independent' };
  mine.save.edit([mark]);
  theirs.save.edit([second]);
  await theirs.flush();
  expect(await mine.save.canRebase(signal)).toBe(true);
  await mine.save.rebase(signal);
  await mine.flush();
  await theirs.session.close();
  const next = await f.editor();
  expect(next.save.marks).toEqual([second, mark]);
  next.save.edit([second, { ...mark, comment: 'edited elsewhere' }]);
  await next.flush();
  mine.save.edit([second]);
  await expect(mine.flush()).rejects.toBeInstanceOf(SaveConflictError);
  expect(await mine.save.canRebase(signal)).toBe(false);
  const last = await f.editor();
  expect(last.save.marks[1]?.comment).toBe('edited elsewhere');
  await last.session.close();
  await next.session.close();
  await mine.session.close();
});

it.each(['write', 'readback', 'parser', 'external'] as const)(
  'protects the original and concurrent writes on %s failure',
  async (stage) => {
    const f = setup();
    const { session, save, flush } = await f.editor();
    save.edit([mark]);
    const foreign = xml.replace('Blue', 'Другой текст').replace('YWJj', 'ZGVm');
    if (stage === 'write')
      f.modifyBinary.mockImplementationOnce(async (_file, data) => {
        f.replace(new TextDecoder().decode(data));
        throw new Error('Failure after mutation');
      });
    if (stage === 'readback')
      f.readBinary
        .mockResolvedValueOnce(encode(xml).buffer)
        .mockRejectedValueOnce(new Error('Cannot read back'));
    if (stage === 'parser')
      vi.spyOn(save, 'verify').mockRejectedValueOnce(new Error('Cannot reopen'));
    if (stage === 'external')
      f.modifyBinary.mockImplementationOnce(async () => {
        f.replace(foreign);
      });
    await expect(flush()).rejects.toMatchObject({ restored: stage !== 'external' });
    expect(f.contents()).toBe(stage === 'external' ? foreign : xml);
    expect(f.modifyBinary).toHaveBeenCalledTimes(stage === 'external' ? 1 : 2);
    expect(save.isDirty).toBe(true);
    await session.close();
  },
);
it('does not reattach a mark to another occurrence after removing an identical quote', async () => {
  const { save, session } = await setup().editor();
  save.edit([{ ...mark, start: 108, end: 109 }]);
  await expect(save.prepare(1, signal)).rejects.toThrow();
  await session.close();
});
it('reports unsupported state and damaged XML separately', async () => {
  const f = setup(xml.replace('info-type="owner"', 'info-type="urn:abyss-documents:reader:2"'));
  const session = await f.open();
  expect(session.capabilities.has('annotation-write')).toBe(false);
  expect(session.capabilities.has('position-write')).toBe(false);
  expect(session.readingWarning).toMatch(/metadata/u);
  await session.close();
  f.replace('<FictionBook/>');
  await expect(f.open()).rejects.toThrow(/FB2/u);
});
it('restores a source fragment from just the saved bytes, protecting an invalidated anchor', async () => {
  const f = setup();
  const { session, save, flush } = await f.editor();
  const address = `fb2:${JSON.stringify([mark.source, 8, 'SkyBlue ', '🌙 moon'])}`;
  save.queueReadingPosition({ coordinateSpace: 'text', section: 0, address });
  await flush();
  await session.close();
  const saved = f.contents();
  const restored = await setup(saved).open();
  expect(restored.initialReadingPosition).toMatchObject({ section: 0, address });
  await restored.close();
  for (const change of [saved.replace('Blue', 'Dark'), saved.replace('moon', 'sun')]) {
    const stale = await setup(change).open();
    expect(stale.initialReadingPosition).toBeNull();
    expect(stale.capabilities.has('position-write')).toBe(false);
    expect(stale.readingWarning).toMatch(/preserved/u);
    await stale.close();
  }
});
it('rejects a TOC link masquerading as progress and refuses a different source on readback', async () => {
  const { session, save } = await setup().editor();
  save.queueReadingPosition({ coordinateSpace: 'text', section: 0, address: 'toc:0' });
  await expect(save.prepare(1, signal)).rejects.toThrow(/position/u);
  await expect(save.verify(encode(xml.replace('moon', 'sun')), signal)).rejects.toThrow(/source/u);
  await session.close();
});
it('protects the old end of a fragment when a second copy is appended', async () => {
  const { save, session } = await setup(xml.replace(' moon', ' moonBlue 🌙 moon')).editor();
  save.edit([mark]);
  await expect(save.prepare(1, signal)).rejects.toThrow(/located/u);
  await session.close();
});
it('preserves stale quotes without navigating to or modifying the wrong passage', async () => {
  const f = setup();
  const original = await f.editor();
  original.save.edit([mark]);
  await original.flush();
  await original.session.close();
  f.replace(f.contents().replace('Blue', 'Dark'));
  const { session, save } = await f.editor();
  const viewport = await session.createViewport();
  expect(session.readingWarning).toMatch(/highlight/iu);
  const editor = viewport.annotationInteraction;
  await session.listAnnotations?.(signal, (items) => {
    expect(items).toHaveLength(1);
    expect(items[0]?.anchor).not.toHaveProperty('location');
    expect(items[0]?.capabilities.deletion.available).toBe(false);
    expect(editor?.deleteAnnotations(items)).toBe(false);
  });
  expect(save.marks).toEqual([mark]);
  expect(save.isDirty).toBe(false);
  await viewport.destroy();
  await session.close();
});

it('locates highlights by Unicode scalar after an astral heading', async () => {
  const f = setup(xml.replace('Sky</p>', '🌙ky</p>'));
  const { session, save, flush } = await f.editor();
  const updated = { ...mark, prefix: '🌙kyBlue ' };
  save.edit([updated]);
  await flush();
  await session.close();
  const reopened = await f.editor();
  expect(reopened.save.marks).toEqual([updated]);
  expect(reopened.session.readingWarning).toBeUndefined();
  await reopened.session.close();
});

it('restores the original Windows-1251 bytes including foreign metadata and images on a failed reopen', async () => {
  const [before = '', after = ''] = xml
    .replace('UTF-8', 'windows-1251')
    .replace('🌙', '&#x1f319;')
    .split('кириллица');
  // CP1251 bytes for Книга, outside our custom-info record.
  const original = Uint8Array.of(...encode(before), 0xca, 0xed, 0xe8, 0xe3, 0xe0, ...encode(after));
  const f = setup(original);
  const { session, save, flush } = await f.editor();
  save.edit([mark]);
  vi.spyOn(save, 'verify').mockRejectedValueOnce(new Error('Cannot reopen'));
  await expect(flush()).rejects.toMatchObject({ restored: true });
  expect(new Uint8Array(await f.readBinary())).toEqual(original);
  expect(f.modifyBinary).toHaveBeenCalledTimes(2);
  expect(save.isDirty).toBe(true);
  await session.close();
});
