import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  DocumentSaveCoordinator,
  SaveConflictError,
} from '../../document-core/save-coordinator.js';
import { readerFeatures } from '../../reader/reader-features.js';
import { baseTokenFor, BinaryWriteBoundary } from '../binary-write-boundary.js';
import { mobiFormat } from './book-format.js';
import { mobiFixture } from './mobi-fixture.test-support.js';
import { MobiSource } from './mobi-source.js';
import { MobiAdapter } from './session.js';

const signal = new AbortController().signal;
const mark = {
  source: 'filepos:0',
  created: '2026-01-01T00:00:00Z',
  color: '#abcdef',
  id: crypto.randomUUID(),
  start: 4,
  end: 8,
  exact: 'Blue',
  prefix: 'Sky🌙',
  suffix: ' moon',
  comment: 'Луна 🌙',
};
const fixture = (word = 'Blue') =>
  mobiFixture(
    `<h2>Sky</h2><p>🌙${word} moon</p><img recindex="1">`,
    Uint8Array.of(255, 216, 255, 1, 7),
  );
function setup(initial: Uint8Array = fixture(), path = 'Небо.MOBI') {
  const app = App.createConfigured__({ files: { [path]: '' } });
  const item = app.vault.getFileByPath(path);
  if (!(item instanceof TFile)) throw new Error('Missing fixture');
  const file = item.asOriginalType2__();
  let bytes = initial;
  file.stat.size = bytes.byteLength;
  const readBinary = vi.fn(async () => Uint8Array.from(bytes).buffer);
  const modifyBinary = vi.fn(async (_file: unknown, data: ArrayBuffer) => {
    bytes = new Uint8Array(data);
    file.stat.size = bytes.byteLength;
  });
  const vault = { readBinary, modifyBinary, getFileByPath: () => file };
  const adapter = new MobiAdapter(vault);
  const coordinator = new DocumentSaveCoordinator(new BinaryWriteBoundary(vault), async () => {
    throw new Error('Wrong parser');
  });
  const open = () => adapter.open(file, signal);
  async function editor() {
    const session = await open();
    const save = session.createNativeEditableSession(vi.fn());
    const flush = async () =>
      coordinator.save(
        {
          source: save,
          path,
          baseToken: save.baseToken,
          revision: save.pendingRevision,
          overwrite: await baseTokenFor(bytes, file.stat.mtime),
        },
        signal,
      );
    return { session, save, flush };
  }
  return {
    open,
    editor,
    readBinary,
    modifyBinary,
    supported: adapter.supports(file),
    bytes: () => bytes,
    replace: (next: Uint8Array) => {
      bytes = next;
      file.stat.size = bytes.byteLength;
    },
  };
}
it('recognizes MOBI family extensions and checks the actual file before opening', async () => {
  for (const path of ['Book.MOBI', 'Book.mobi.prc', 'Book.azw3'])
    expect(setup(fixture(), path).supported).toBe(true);
  const invalid = setup(new Uint8Array(80), 'App.prc');
  await expect(invalid.open()).rejects.toThrow(/MOBI/u);
  expect(invalid.modifyBinary).not.toHaveBeenCalled();
});
it('reopens the actual vault bytes after create, edit and delete, keeping images, source text and progress', async () => {
  const original = fixture();
  const f = setup(original);
  const address = 'mobi:["filepos:0",4,"Sky🌙","Blue moon"]';
  for (const marks of [[mark], [{ ...mark, color: '#123456', comment: '新しい' }], []]) {
    const { session, save, flush } = await f.editor();
    const viewport = await session.createViewport();
    expect(readerFeatures(session, viewport, false)).toMatchObject({
      reflow: true,
      writable: true,
      tabs: ['outline', 'annotations', 'search'],
    });
    save.edit(marks);
    save.queueReadingPosition({ coordinateSpace: 'text', section: 0, address });
    await flush();
    await viewport.destroy();
    await session.close();
    const copy = setup(f.bytes().slice(), 'Device.prc');
    const reopened = await copy.editor();
    expect(reopened.save.marks).toEqual(marks);
    expect(reopened.session.initialReadingPosition).toMatchObject({ address, section: 0 });
    const sink = vi.fn();
    await reopened.session.listAnnotations?.(signal, sink);
    expect(sink).toHaveBeenCalledWith(
      marks.map(
        (m) =>
          expect.objectContaining({
            selectedText: m.exact,
            comment: m.comment,
            color: m.color,
          }) as unknown,
      ),
    );
    expect(new MobiSource(f.bytes()).samePublication(new MobiSource(original))).toBe(true);
    await reopened.session.close();
  }
  expect(f.modifyBinary).toHaveBeenCalledTimes(3);
  const changed = new MobiSource(fixture('Dark')).write(address, []);
  const old = await setup(changed).open();
  expect(old.initialReadingPosition).toBeNull();
  expect(old.capabilities.has('position-write')).toBe(false);
  expect(old.readingWarning).toContain('could not be located');
  await old.close();
});
it('keeps damaged reader metadata intact and warns before any edit', async () => {
  const damaged = new MobiSource(fixture()).write(null, [mark]);
  // Corrupt the JSON terminator without changing the last PalmDB record (EOF).
  damaged[damaged.length - 5] = 0;
  const f = setup(damaged);
  const session = await f.open();
  expect(session.readingWarning).toContain('cannot be saved');
  expect(session.capabilities.has('position-write')).toBe(false);
  expect(session.capabilities.has('annotation-write')).toBe(false);
  expect(session.capabilities.has('text-search')).toBe(true);
  await session.close();
  expect(f.modifyBinary).not.toHaveBeenCalled();
});
it('preserves disjoint changes but refuses a conflicting delete or changed publication', async () => {
  const f = setup();
  const mine = await f.editor();
  const theirs = await f.editor();
  const other = { ...mark, id: crypto.randomUUID() };
  mine.save.edit([mark]);
  theirs.save.edit([other]);
  await theirs.flush();
  await mine.save.rebase(signal);
  await mine.flush();
  const next = await f.editor();
  expect(next.save.marks).toEqual([other, mark]);
  next.save.edit([other, { ...mark, comment: 'elsewhere' }]);
  await next.flush();
  mine.save.edit([other]);
  await expect(mine.flush()).rejects.toBeInstanceOf(SaveConflictError);
  expect(await mine.save.canRebase(signal)).toBe(false);
  expect(new MobiSource(f.bytes()).state.marks[1]?.comment).toBe('elsewhere');
  const foreign = fixture('Dark');
  f.replace(foreign);
  expect(await mine.save.canRebase(signal)).toBe(false);
  await expect(mine.flush()).rejects.toBeInstanceOf(SaveConflictError);
  expect(f.bytes()).toEqual(foreign);
  for (const { session } of [mine, theirs, next]) await session.close();
});

it.each(['write', 'readback', 'parser', 'external'])(
  'keeps Windows-1252, image bytes and foreign writes on %s failure',
  async (stage) => {
    const original = mobiFixture('<p>cafX</p><img recindex="1">', Uint8Array.of(255, 216, 255, 5));
    const view = new DataView(original.buffer, original.byteOffset);
    view.setUint32(view.getUint32(78) + 28, 1252);
    original[view.getUint32(86) + 6] = 233;
    const f = setup(original);
    const { session, save, flush } = await f.editor();
    save.edit([{ ...mark, start: 0, end: 4, exact: 'café', prefix: '', suffix: '' }]);
    const foreign = original.slice();
    foreign[foreign.length - 5] = 42;
    if (stage === 'write')
      f.modifyBinary.mockImplementationOnce(async (_file, data) => {
        f.replace(new Uint8Array(data));
        throw new Error('Disk failure');
      });
    if (stage === 'readback')
      f.readBinary
        .mockResolvedValueOnce(Uint8Array.from(original).buffer)
        .mockRejectedValueOnce(new Error('Read failed'));
    if (stage === 'parser')
      vi.spyOn(save, 'verify').mockRejectedValueOnce(new Error('Reopen failed'));
    if (stage === 'external')
      f.modifyBinary.mockImplementationOnce(async () => {
        f.replace(foreign);
      });
    await expect(flush()).rejects.toMatchObject({ restored: stage !== 'external' });
    expect(f.bytes()).toEqual(stage === 'external' ? foreign : original);
    expect(f.modifyBinary).toHaveBeenCalledTimes(stage === 'external' ? 1 : 2);
    expect(save.isDirty).toBe(true);
    await session.close();
  },
);

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${crypto.randomUUID()}`);
});

it('reparses each saved PalmDB without decoding every identical chapter again', async () => {
  const open = vi.spyOn(mobiFormat, 'open');
  const f = setup();
  const { session, save, flush } = await f.editor();
  const opened = open.mock.settledResults[0];
  if (opened?.type !== 'fulfilled') throw new Error('Missing open book.');
  const address = opened.value.point?.(0);
  if (address === undefined) throw new Error('Missing start point.');
  save.queueReadingPosition({ coordinateSpace: 'text', section: 0, address });
  await flush();
  expect(f.readBinary).toHaveBeenCalledTimes(3);
  expect(f.bytes().length - fixture().length).toBe(35 + address.length);
  save.queueReadingPosition({ coordinateSpace: 'text', section: 0, address });
  expect(save.isDirty).toBe(false);
  save.edit([mark]);
  await flush();
  expect(open).toHaveBeenCalledTimes(1);
  await expect(save.verify(fixture('Dark'), signal)).rejects.toThrow(/changed/u);
  await expect(
    save.verify(new MobiSource(fixture()).write('mobi:1:f0:0:123456ab', []), signal),
  ).rejects.toThrow(/position/u);
  await session.close();
});
