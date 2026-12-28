import { expect, it, vi } from 'vitest';
import { epubFormat } from './book-format.js';
import { EpubArchive } from './epub-archive.js';
import { readState, writeState } from './epub-state.js';
import { sampleBook } from './fixture.test-support.js';
import { openPublication, point } from './publication.js';
import { BookSave } from './save.js';

const mark = {
  source: 'a.xhtml',
  created: '2026-01-01T00:00:00Z',
  color: '#ffff00',
  id: '09efe36c-2222-4444-9999-fea010102333',
  start: 6,
  end: 7,
  exact: '🌙',
  prefix: 'hello ',
  suffix: ' world',
  comment: 'note',
};
const token = { sha256: 'a', byteSize: 1, mtime: 1 };
const signal = new AbortController().signal;
function setup() {
  const archive = new EpubArchive(sampleBook());
  const notify = vi.fn(),
    latest = vi.fn(async () => ({ archive, token })),
    sync = vi.fn();
  const save = new BookSave(epubFormat, { archive, token }, latest, sync);
  save.onRevision = notify;
  return { archive, save, notify, latest, sync };
}
it('restores a CFI and preserves edits made during a write', async () => {
  const { archive, save, notify } = setup();
  const book = await openPublication(archive);
  const doc = await book.sections[0]?.createDocument();
  if (doc === undefined) throw new Error();
  const range = doc.createRange();
  const text = doc.querySelector('p')?.firstChild;
  if (text == null) throw new Error();
  range.setStart(text, 3);
  const address = point(book, 0, range);
  const location = { coordinateSpace: 'text', section: 0, address } as const;
  save.queueReadingPosition(location);
  save.queueReadingPosition(location);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(save.isReadingPositionOnly(1)).toBe(true);
  const prepared = await save.prepare(1, signal);
  save.edit([mark]);
  save.commit(prepared, token);
  expect(save.isReadingPositionOnly(1)).toBe(true);
  expect(save.isReadingPositionOnly(2)).toBe(false);
  save.discardReadingPosition(2);
  expect(save.isDirty).toBe(true);
  const next = await save.prepare(2, signal);
  expect(readState(new EpubArchive(next.bytes))).toMatchObject({
    position: address,
    marks: [mark],
  });
  save.commit(next, token);
  expect(save.isDirty).toBe(false);
  save.destroy();
  book.destroy();
});
it('allows discarding a queued position once the in-flight highlight is saved', async () => {
  const { save } = setup();
  save.edit([mark]);
  const highlight = await save.prepare(1, signal);
  save.queueReadingPosition({ coordinateSpace: 'text', section: 1, address: 'epubcfi(/6/4)' });
  expect(save.isReadingPositionOnly(2)).toBe(false);
  save.commit(highlight, token);
  expect(save.isReadingPositionOnly(1)).toBe(false);
  expect(save.isReadingPositionOnly(2)).toBe(true);
  save.discardReadingPosition(2);
  expect(save.isDirty).toBe(false);
  expect(save.marks).toEqual([mark]);
});
it('refuses different publications on rebase and corrupt files on reopen', async () => {
  const { latest, save } = setup();
  save.edit([mark]);
  latest.mockResolvedValue({ archive: new EpubArchive(sampleBook('different')), token });
  expect(await save.canRebase(signal)).toBe(false);
  await expect(save.rebase(signal)).rejects.toThrow();
  await expect(save.verify(new Uint8Array([1]), signal)).rejects.toThrow();
});
it('keeps new annotations on disk when rebasing disjoint edits', async () => {
  const { archive, latest, save } = setup();
  const other = { ...mark, id: crypto.randomUUID() };
  latest.mockResolvedValue({ archive: new EpubArchive(writeState(archive, null, [other])), token });
  save.edit([mark]);
  expect(await save.canRebase(signal)).toBe(true);
  expect(save.marks).toEqual([mark]);
  await save.rebase(signal);
  expect(latest).toHaveBeenCalledTimes(2);
  const prepared = await save.prepare(1, signal);
  expect(readState(new EpubArchive(prepared.bytes)).marks).toEqual([other, mark]);
});

it('includes the last reading motion in an annotation autosave without queuing a duplicate rewrite', async () => {
  const { save } = setup();
  const location = { coordinateSpace: 'text', section: 1, address: 'epubcfi(/6/4)' } as const;
  save.motion = () => location;
  save.edit([mark]);
  const saved = await save.prepare(1, signal);
  expect(readState(new EpubArchive(saved.bytes)).position).toBe(location.address);
  save.commit(saved, token);
  save.queueReadingPosition(location);
  expect(save.isDirty).toBe(false);
});
it('discards only the latest position-only revision and keeps pending annotations', async () => {
  const { save } = setup();
  const first = { coordinateSpace: 'text', section: 0, address: 'epubcfi(/6/2)' } as const;
  const second = { coordinateSpace: 'text', section: 1, address: 'epubcfi(/6/4)' } as const;
  save.queueReadingPosition({ pageIndex: 1 });
  expect(save.isDirty).toBe(false);
  save.queueReadingPosition(first);
  save.queueReadingPosition(second);
  save.discardReadingPosition(1);
  expect(save.isDirty).toBe(true);
  save.discardReadingPosition(2);
  expect(save.isDirty).toBe(false);
  await expect(save.prepare(2, signal)).rejects.toThrow();
  save.edit([mark]);
  save.queueReadingPosition(second);
  save.discardReadingPosition(4);
  expect(save.isDirty).toBe(true);
  const replacement = { ...token, sha256: 'b' };
  save.acceptVerifiedReload(replacement);
  const prepared = await save.prepare(4, signal);
  expect(prepared.baseToken).toEqual(replacement);
  expect(readState(new EpubArchive(prepared.bytes))).toMatchObject({
    position: second.address,
    marks: [mark],
  });
  save.commit(prepared, replacement);
  expect(save.isReadingPositionOnly(4)).toBe(false);
});

it('refuses to delete an externally edited highlight without losing the local revision', async () => {
  const { save, latest } = setup();
  save.edit([mark]);
  const original = await save.prepare(1, signal);
  save.commit(original, token);
  save.edit([]);
  const base = new EpubArchive(original.bytes);
  const external = { ...mark, comment: 'edited elsewhere' };
  const updatedToken = { ...token, sha256: 'updated' };
  latest.mockResolvedValue({
    archive: new EpubArchive(writeState(base, null, [external])),
    token: updatedToken,
  });
  expect(await save.canRebase(signal)).toBe(false);
  await expect(save.rebase(signal)).rejects.toThrow(/both copies/u);
  expect(save.baseToken).toEqual(token);
  expect(save.isDirty).toBe(true);
  expect(save.marks).toEqual([]);
  const json = base.text('META-INF/annotations.json');
  if (json === null) throw new Error();
  const added = json.replace('"items":[{', '"items":[{"extra":{"note":"from another reader"},');
  expect(added).not.toEqual(json);
  latest.mockResolvedValue({
    archive: new EpubArchive(
      base.replace(new Map([['META-INF/annotations.json', new TextEncoder().encode(added)]])),
    ),
    token: updatedToken,
  });
  expect(await save.canRebase(signal)).toBe(false);
  await expect(save.rebase(signal)).rejects.toThrow();
  const other = { ...mark, id: crypto.randomUUID() };
  latest.mockResolvedValue({
    archive: new EpubArchive(writeState(base, null, [mark, other])),
    token: updatedToken,
  });
  await save.rebase(signal);
  const prepared = await save.prepare(2, signal);
  expect(prepared.baseToken).toEqual(updatedToken);
  expect(readState(new EpubArchive(prepared.bytes)).marks).toEqual([other]);
});
