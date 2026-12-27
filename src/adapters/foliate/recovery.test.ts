import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { EpubArchive } from './epub-archive.js';
import { readState, writeState } from './epub-state.js';
import { sampleBook } from './fixture.test-support.js';
import { safeMarkup, textRange } from './publication.js';
import { EpubAdapter } from './session.js';

const signal = new AbortController().signal;
const mark = {
  id: crypto.randomUUID(),
  source: 'a.xhtml',
  created: '2026-01-01T00:00:00Z',
  color: '#ffff00',
  start: 0,
  end: 5,
  prefix: '',
  exact: 'hello',
  suffix: ' ',
  comment: 'hello',
};
async function open(position: string | null) {
  const path = 'Test.epub';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const file = app.vault.getFileByPath(path);
  if (!(file instanceof TFile)) throw new Error('Missing fixture');
  const bytes = writeState(new EpubArchive(sampleBook()), position, []);
  return new EpubAdapter({ readBinary: async () => Uint8Array.from(bytes).buffer }).open(
    file.asOriginalType2__(),
    signal,
  );
}
it.each([
  'epubcfi(/6/2NOTVALID)',
  'epubcfi(/6/2!/4/1:4)',
  'epubcfi(/6/2!/4/2/1:9999)',
  'epubcfi(/6/66!/4/2/1:1)',
])('protects unresolved progress %s independently of highlights', async (position) => {
  const session = await open(position);
  expect(session.initialReadingPosition).toBeNull();
  expect(session.capabilities.has('position-write')).toBe(false);
  const save = session.createNativeEditableSession(vi.fn());
  save.queueReadingPosition({ coordinateSpace: 'text', section: 0, address: 'epubcfi(/6/2)' });
  expect(save.isDirty).toBe(false);
  save.edit([mark]);
  const saved = await save.prepare(1, signal);
  expect(readState(new EpubArchive(saved.bytes))).toMatchObject({ position, marks: [mark] });
  await session.close();
});
it('rejects new notes whose text cannot be resolved', async () => {
  const session = await open(null);
  const save = session.createNativeEditableSession(vi.fn());
  save.edit([{ ...mark, exact: 'unknown' }]);
  await expect(save.prepare(1, signal)).rejects.toThrow();
  await expect(save.rebase(signal)).rejects.toThrow();
  await session.close();
});
it('resolves search ranges across CDATA and rejects malformed spine HTML', () => {
  const source =
    '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body>AB<![CDATA[XYZ]]>CD</body></html>';
  const doc = new DOMParser().parseFromString(safeMarkup(source), 'application/xhtml+xml');
  expect(textRange(doc, 2, 7).toString()).toBe('XYZCD');
  expect(() => safeMarkup('<html><head/><body/></html>')).toThrow();
});
