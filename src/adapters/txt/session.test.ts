import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { DocumentOpenError } from '../../document-core/errors.js';
import { TxtAdapter } from './session.js';

function setup(name = 'story.TXT') {
  const app = App.createConfigured__({ files: { [name]: '' } });
  const result = app.vault.getFileByPath(name);
  if (!(result instanceof TFile)) throw new Error('Missing fixture');
  const file = result.asOriginalType2__();
  const bytes = Uint8Array.of(207, 240, 232, 226, 229, 242);
  file.stat.size = bytes.byteLength;
  const abort = new AbortController();
  const vault = {
    readBinary: vi.fn(async () => bytes.slice().buffer),
    getFileByPath: vi.fn((): typeof file | null => file),
  };
  const adapter = new TxtAdapter(vault);
  const open = () => adapter.open(file, abort.signal);
  return { open, file, abort, vault, adapter };
}

it('opens plain text with editable, non-paginated capabilities and follows a rename', async () => {
  const { open, file, adapter } = setup();
  expect(adapter.supports(file)).toBe(true);
  const session = await open();
  expect(session.capabilities).toEqual(
    new Set(['reflow', 'text-write', 'text-search', 'text-selection', 'zoom', 'reading-colors']),
  );
  expect(session.descriptor).toMatchObject({ name: file.name, path: file.path, pageCount: 0 });
  file.path = 'Books/other.txt';
  file.name = 'other.txt';
  expect(session.descriptor).toMatchObject({ name: 'other.txt', path: 'Books/other.txt' });
  const onRevision = vi.fn();
  const save = session.createNativeEditableSession(onRevision);
  expect(save.isDirty).toBe(false);
  save.edit(() => 'Story');
  expect(onRevision).toHaveBeenCalledWith(1);
  await session.close();
});

it('leaves other formats and their names alone', () => {
  const { file, adapter } = setup('îá¬¿áóÑ½½¿ ì¿¬¬«½«. â«ßπñáα∞.pdf');
  expect(adapter.supports(file)).toBe(false);
  expect(TxtAdapter.displayName(file)).toBe(file.basename);
});

it.each(['replacement', 'size', 'mtime', 'short-read', 'binary', 'extension'])(
  'refuses a stale or unreadable source (%s)',
  async (change) => {
    const { file, vault, open } = setup();
    vault.readBinary.mockImplementation(async () => {
      if (change === 'replacement') vault.getFileByPath.mockReturnValue(null);
      if (change === 'size') file.stat.size++;
      if (change === 'mtime') file.stat.mtime++;
      if (change === 'extension') file.extension = 'md';
      if (change === 'binary') return new ArrayBuffer(6);
      return new Uint8Array(change === 'short-read' ? 5 : 6).fill(65).buffer;
    });
    await expect(open()).rejects.toBeInstanceOf(DocumentOpenError);
  },
);

it('propagates cancellation before or during a read', async () => {
  const { abort, open, vault } = setup();
  vault.readBinary.mockImplementation(async () => {
    abort.abort();
    return new ArrayBuffer(6);
  });
  await expect(open()).rejects.toBe(abort.signal.reason);
  await expect(open()).rejects.toBe(abort.signal.reason);
  expect(vault.readBinary).toHaveBeenCalledOnce();
});
