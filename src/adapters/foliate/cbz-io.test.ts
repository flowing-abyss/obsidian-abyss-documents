import { createHash } from 'node:crypto';
import { Platform } from 'obsidian';
import { App, FileSystemAdapter, TFile } from 'obsidian-test-mocks/obsidian';
import { afterEach, expect, it, vi } from 'vitest';
import { baseTokenFor } from '../binary-write-boundary.js';
import { comicZip } from './cbz-fixture.test-support.js';
import { hashComic, readComic } from './cbz-io.js';
import { ComicAdapter } from './cbz-session.js';

const desktop = Platform.isDesktopApp;
afterEach(() => {
  Object.assign(Platform, { isDesktopApp: desktop });
});
function local() {
  const name = 'nested/book.cbz';
  const file = App.createConfigured__({ files: { [name]: '' } }).vault.getFileByPath(name);
  if (!(file instanceof TFile)) throw new Error('test file missing');
  const bytes = comicZip([
    { name: '1.png' },
    { name: 'data.bin', data: new Uint8Array(8 * 1024 ** 2) },
  ]);
  file.stat.size = bytes.length;
  const stats = { size: bytes.length, ino: 3, dev: 5, mtimeMs: 1, ctimeMs: 1, isFile: () => true };
  const cancel = new AbortController();
  const afterRead = vi.fn(() => {});
  const handle = {
    stat: async () => ({ ...stats }),
    close: vi.fn(async () => {}),
    read: vi.fn(async (dest: Uint8Array, offset: number, length: number, position: number) => {
      const chunk = bytes.subarray(position, position + Math.min(length, 1024 ** 2 + 1));
      dest.set(chunk, offset);
      afterRead();
      return { bytesRead: chunk.length };
    }),
  };
  const fs = { open: vi.fn(async () => handle), stat: handle.stat };
  Object.assign(Platform, { isDesktopApp: true });
  vi.stubGlobal('require', (module: string) => (module === 'crypto' ? { createHash } : fs));
  const vault = {
    adapter: FileSystemAdapter.create__('/vault').asOriginalType__(),
    readBinary: vi.fn(async () => {
      throw new Error('Unexpected non-streaming read.');
    }),
    getFileByPath: () => file.asOriginalType2__(),
    createBinary: vi.fn(),
    trash: vi.fn(),
    on: vi.fn(),
    offref: vi.fn(),
  };
  const open = () => new ComicAdapter(vault).open(file.asOriginalType2__(), cancel.signal);
  return { bytes, vault, fs, handle, open, afterRead, cancel, stats, file };
}

it('reads large vault files in bounded positional chunks and hashes only bytes actually read', async () => {
  const { open, bytes, fs, handle, file } = local();
  const session = await open();
  expect(session.descriptor.fingerprint).toBe((await baseTokenFor(bytes, file.stat.mtime)).sha256);
  expect(fs.open).toHaveBeenCalledWith('/vault/nested/book.cbz', 'r');
  expect(handle.read.mock.calls.every(([, , length]) => length <= 4 * 1024 ** 2)).toBe(true);
  expect(handle.close).toHaveBeenCalledOnce();
  await session.close();
});

it.each(['EOF', 'abort', 'replacement', 'edit', 'rename', 'size'])(
  'closes a large read and rejects %s',
  async (failure) => {
    const f = local();
    if (failure === 'EOF') f.handle.read.mockResolvedValueOnce({ bytesRead: 0 });
    if (failure === 'size') f.stats.size++;
    f.afterRead.mockImplementationOnce(() => {
      if (failure === 'abort') f.cancel.abort();
      if (failure === 'replacement') f.stats.ino++;
      if (failure === 'edit') f.stats.ctimeMs++;
      if (failure === 'rename') f.file.path = 'new.cbz';
    });
    await expect(f.open()).rejects.toThrow();
    expect(f.handle.close).toHaveBeenCalledOnce();
    expect(f.vault.readBinary).not.toHaveBeenCalled();
  },
);
it.each(['ok', 'cancel', 'error', 'unsupported', 'truncated', 'digestFallback'])(
  'transfers fresh mobile reads for SHA-256 and cleans up on %s',
  async (mode) => {
    const { bytes, vault, open, cancel, file } = local();
    const expected = await baseTokenFor(bytes, file.stat.mtime);
    const terminate = vi.fn();
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL: () => 'blob:sha', revokeObjectURL });
    Object.assign(Platform, { isDesktopApp: false });
    const fresh = bytes.slice().buffer;
    Object.assign(vault, { readBinary: async () => fresh });
    vi.stubGlobal(
      'Worker',
      class {
        terminate = terminate;
        constructor() {
          if (mode === 'unsupported') throw new Error('No workers');
        }
        postMessage(this: Worker, input: Uint8Array, transfer: ArrayBuffer[]) {
          const owned = structuredClone(input, { transfer });
          if (mode === 'cancel') cancel.abort();
          else if (mode === 'error') this.onerror?.(new ErrorEvent('error'));
          else {
            const digest = Uint8Array.from(createHash('sha256').update(owned).digest()).buffer;
            this.onmessage?.(
              new MessageEvent('message', {
                data: {
                  bytes: mode === 'truncated' ? owned.subarray(1) : owned,
                  digest: mode === 'digestFallback' ? null : digest,
                },
              }),
            );
          }
        }
      },
    );
    const result = open();
    if (mode === 'cancel' || mode === 'error' || mode === 'truncated')
      await expect(result).rejects.toThrow();
    else {
      const session = await result;
      expect(session.descriptor.fingerprint).toBe(expected.sha256);
      await session.close();
    }
    expect(revokeObjectURL).toHaveBeenCalledOnce();
    if (mode !== 'unsupported') {
      expect(terminate).toHaveBeenCalledOnce();
      expect(fresh.byteLength).toBe(0);
    }
  },
);
it('conserves a single scratch block for digest-only desktop rechecks', async () => {
  const { vault, file, cancel, bytes, handle } = local();
  const snapshot = await readComic(vault, file.asOriginalType2__(), cancel.signal, true);
  expect(snapshot.token).toEqual(await baseTokenFor(bytes, file.stat.mtime));
  expect(snapshot.bytes.byteLength).toBe(0);
  expect(
    handle.read.mock.calls.every(
      ([buffer, offset]) => buffer.byteLength === 4 * 1024 ** 2 && offset === 0,
    ),
  ).toBe(true);
});
it('keeps scheduled timer events responsive during large native hashes', async () => {
  const { bytes, file, cancel } = local();
  const expected = await baseTokenFor(bytes, file.stat.mtime);
  let clock = 0;
  let serviced = false;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('scheduler', {
    yield: async () => {
      clock += 25;
    },
  });
  window.setTimeout(() => {
    serviced = true;
  }, 0);
  const result = await hashComic(bytes, file.stat.mtime, cancel.signal);
  expect(result.token).toEqual(expected);
  expect(serviced).toBe(true);
});
it('falls back to the public Vault and standard WebCrypto when Node modules and workers are absent', async () => {
  const { bytes, vault, open, file } = local();
  vi.stubGlobal('require', () => {
    throw new Error('module unavailable');
  });
  vi.stubGlobal('Worker', undefined);
  Object.assign(vault, { readBinary: async () => bytes.slice().buffer });
  const session = await open();
  expect(session.descriptor.fingerprint).toBe((await baseTokenFor(bytes, file.stat.mtime)).sha256);
  await session.close();
});
