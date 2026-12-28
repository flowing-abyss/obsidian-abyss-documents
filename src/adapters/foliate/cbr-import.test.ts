import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { DocumentImportOffer } from '../../document-core/errors.js';
import { archive } from './cbr-fixture.test-support.js';
import { convertRar, type RarPlan } from './cbr-worker.js';
import { CbzArchive } from './cbz-archive.js';
import { ComicAdapter } from './cbz-session.js';

function file(path: string) {
  const mock = App.createConfigured__({ files: { [path]: '' } }).vault.getFileByPath(path);
  if (!(mock instanceof TFile)) throw new Error('test file missing');
  return mock.asOriginalType2__();
}
function fixture(path = 'book.cbr') {
  const source = file(path);
  const bytes = archive();
  source.stat.size = bytes.length;
  const files = new Map([[path, source]]);
  const contents = new Map([[source, bytes.buffer]]);
  const createBinary = vi.fn(async (dest: string, data: ArrayBuffer) => {
    const target = file(dest);
    target.stat.size = data.byteLength;
    files.set(dest, target);
    contents.set(target, data);
    return target;
  });
  const content = (entry: typeof source): ArrayBuffer => {
    const data = contents.get(entry);
    if (data === undefined) throw new Error('test data missing');
    return data;
  };
  const readBinary = vi.fn(async (entry: typeof source) => content(entry).slice(0));
  const trash = vi.fn(async () => {
    files.delete(path);
  });
  const vault = {
    createBinary,
    readBinary,
    getFileByPath: (name: string) => files.get(name) ?? null,
    trash,
  };
  const adapter = new ComicAdapter(vault);
  const abort = new AbortController();
  const offer = async () => {
    try {
      await adapter.open(source, abort.signal);
    } catch (error) {
      if (error instanceof DocumentImportOffer) return error;
      throw error;
    }
    throw new Error('Missing conversion offer');
  };
  const terminate = vi.fn();
  const revoke = vi.fn();
  Object.assign(URL, { createObjectURL: () => 'blob:worker', revokeObjectURL: revoke });
  const post = vi.fn(async (worker: Worker, msg: { bytes: Uint8Array; plan: RarPlan }) => {
    const zip = await convertRar(msg.bytes, msg.plan, vi.fn());
    worker.onmessage?.(new MessageEvent('message', { data: zip }));
  });
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate;
      postMessage(this: Worker, msg: Parameters<typeof post>[1]) {
        post(this, msg).catch((cause: unknown) => {
          this.onmessage?.(new MessageEvent('message', { data: String(cause) }));
        });
      }
    },
  );
  return {
    offer,
    source,
    files,
    contents,
    content,
    createBinary,
    readBinary,
    trash,
    abort,
    signal: abort.signal,
    terminate,
    revoke,
    post,
  };
}
it.each([
  ['book.cbr', 'book.cbz'],
  ['book.cbz', 'book (converted).cbz'],
])('offers an offline copy for %s and keeps by default', async (path, dest) => {
  const f = fixture(path);
  const offer = await f.offer();
  expect(offer.destination).toBe(dest);
  expect(offer.message).toMatch(/RAR.*CBZ/);
  expect(f.post).not.toHaveBeenCalled();
  const result = await offer.run(f.signal);
  const archive = new CbzArchive(new Uint8Array(f.content(result.file)));
  expect(archive.pages).toHaveLength(2);
  archive.destroy();
  expect(f.terminate).toHaveBeenCalledOnce();
  expect(f.revoke).toHaveBeenCalledWith('blob:worker');
  expect(f.trash).not.toHaveBeenCalled();
  expect(f.files.get(dest)).toBe(result.file);
  await result.trashOriginal(f.signal);
  expect(f.trash).toHaveBeenCalledExactlyOnceWith(f.source, false);
});
it('refuses oversized sources before reading', async () => {
  const f = fixture();
  f.source.stat.size = 257 * 1024 ** 2;
  await expect(f.offer()).rejects.toThrow(/limit.*split.*cbz/);
  expect(f.readBinary).not.toHaveBeenCalled();
});
it('rejects duplicate conversion and target races between leaves', async () => {
  const f = fixture();
  const offer = await f.offer();
  const other = await f.offer();
  const converting = offer.run(f.signal);
  await expect(other.run(f.signal)).rejects.toThrow(/already/);
  await converting;
  await expect(other.run(f.signal)).rejects.toThrow(/exists/);
  expect(f.createBinary).toHaveBeenCalledOnce();
});
it.each(['source', 'copy', 'replaced', 'renamed', 'abort', 'trash'])(
  'preserves originals on stale or failed %s without retrying',
  async (reason) => {
    const f = fixture();
    const copy = await (await f.offer()).run(f.signal);
    if (reason === 'source' || reason === 'copy')
      new Uint8Array(f.content(reason === 'source' ? f.source : copy.file))[1] = 0;
    if (reason === 'replaced') f.files.set(f.source.path, file(f.source.path));
    if (reason === 'renamed') copy.file.path = 'other.cbz';
    if (reason === 'abort') f.abort.abort();
    if (reason === 'trash') f.trash.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(copy.trashOriginal(f.signal)).rejects.toThrow();
    await expect(copy.trashOriginal(f.signal)).rejects.toThrow();
    expect(f.trash).toHaveBeenCalledTimes(reason === 'trash' ? 1 : 0);
  },
);
it.each(['before', 'after', 'partial'])(
  'never trashes when interrupted %s creation',
  async (stage) => {
    const f = fixture();
    const offer = await f.offer();
    if (stage === 'before') f.abort.abort();
    else {
      const create = f.createBinary.getMockImplementation();
      if (create === undefined) throw new Error('missing test vault');
      f.createBinary.mockImplementationOnce(async (path, bytes) => {
        const copy = await create(path, bytes);
        if (stage === 'after') f.abort.abort();
        else new Uint8Array(bytes)[1] = 0;
        return copy;
      });
    }
    await expect(offer.run(f.signal)).rejects.toThrow();
    expect(f.createBinary).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
    expect(f.trash).not.toHaveBeenCalled();
  },
);
it.each(['timeout', 'error', 'invalid', 'crc', 'cancel'])(
  'terminates and revokes local worker on %s',
  async (failure) => {
    const f = fixture();
    const offer = await f.offer();
    let release!: () => void;
    const posted = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.post.mockImplementationOnce(async (worker, msg) => {
      release();
      if (failure === 'error') worker.onmessageerror?.(new MessageEvent('messageerror'));
      if (failure === 'invalid')
        worker.onmessage?.(new MessageEvent('message', { data: 'Bad compression' }));
      if (failure === 'crc') {
        const zip = await convertRar(msg.bytes, msg.plan, vi.fn());
        zip[45] = 0;
        worker.onmessage?.(new MessageEvent('message', { data: zip }));
      }
    });
    vi.useFakeTimers();
    try {
      const running = offer.run(f.signal);
      await posted;
      if (failure === 'cancel') f.abort.abort();
      if (failure === 'timeout') vi.advanceTimersByTime(120000);
      await expect(running).rejects.toThrow(/failed|cancelled|timed out|compression/);
      expect(f.createBinary).not.toHaveBeenCalled();
      expect(f.terminate).toHaveBeenCalledOnce();
      expect(f.revoke).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('refuses a stale original or raced target during conversion before issuing a write', async () => {
  for (const reason of ['source', 'target']) {
    const f = fixture();
    const offer = await f.offer();
    f.post.mockImplementationOnce(async (worker, msg) => {
      const zip = await convertRar(msg.bytes, msg.plan, vi.fn());
      if (reason === 'target') f.files.set(offer.destination, file(offer.destination));
      else f.contents.set(f.source, new ArrayBuffer(f.source.stat.size));
      worker.onmessage?.(new MessageEvent('message', { data: zip }));
    });
    await expect(offer.run(f.signal)).rejects.toThrow(/exists|changed/);
    expect(f.createBinary).not.toHaveBeenCalled();
  }
});
it('reports uncertainty if createBinary throws after the vault accepted the destination', async () => {
  const f = fixture();
  const offer = await f.offer();
  f.createBinary.mockImplementationOnce(async (dest) => {
    f.files.set(dest, file(dest));
    throw new Error('device full');
  });
  await expect(offer.run(f.signal)).rejects.toThrow(/creation of book.cbz.*Kept book.cbr/);
  expect(f.trash).not.toHaveBeenCalled();
});

it.each(['source', 'copy', 'abort'])(
  'stops before local trash on a late %s change during final readback',
  async (reason) => {
    const f = fixture();
    const copy = await (await f.offer()).run(f.signal);
    const final = new AbortController();
    f.readBinary.mockImplementationOnce(async (entry) => {
      await Promise.resolve();
      if (reason === 'abort') final.abort();
      else {
        const current = reason === 'source' ? f.source : copy.file;
        f.files.set(current.path, file(current.path));
      }
      return f.content(entry).slice(0);
    });
    await expect(copy.trashOriginal(final.signal)).rejects.toThrow();
    expect(f.trash).not.toHaveBeenCalled();
  },
);
