import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { Platform } from 'obsidian';
import { App, FileSystemAdapter, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { DocumentImportOffer, type DocumentImportProgress } from '../../document-core/errors.js';
import { archive } from './cbr-fixture.test-support.js';
import { convertRar, type RarPlan } from './cbr-worker.js';
import { CbzArchive } from './cbz-archive.js';
import { comicImage } from './cbz-fixture.test-support.js';
import { ComicAdapter } from './cbz-session.js';

function file(path: string) {
  const mock = App.createConfigured__({ files: { [path]: '' } }).vault.getFileByPath(path);
  if (!(mock instanceof TFile)) throw new Error('test file missing');
  return mock.asOriginalType2__();
}
function fixture(path = 'book.cbr', bytes = archive()) {
  const source = file(path);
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
  const events = App.createConfigured__({ files: {} }).vault.asOriginalType2__();
  const offref = vi.spyOn(events, 'offref');
  const vault = {
    on: events.on.bind(events),
    offref: events.offref.bind(events),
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
  const decode = vi.fn(async () => undefined);
  Object.assign(HTMLImageElement.prototype, { decode });
  Object.assign(URL, {
    createObjectURL: (blob: Blob) =>
      blob.type === 'text/javascript' ? 'blob:worker' : 'blob:page',
    revokeObjectURL: revoke,
  });
  const post = vi.fn(async (worker: Worker, msg: { bytes: Uint8Array; plan: RarPlan }) => {
    const zip = await convertRar(msg.bytes, msg.plan, vi.fn(), (data) => {
      worker.onmessage?.(new MessageEvent('message', { data }));
    });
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
    events,
    offref,
    vault,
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
    decode,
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
  expect(offer.message).toBe('Convert to CBZ');
  expect(offer.description).toBe(
    'Abyss Documents reads CBZ files. Convert this comic to start reading.',
  );
  expect(f.post).not.toHaveBeenCalled();
  const result = await offer.run(f.signal);
  const archive = await CbzArchive.open(new Uint8Array(f.content(result.file)));
  expect(archive.pages).toHaveLength(2);
  archive.destroy();
  expect(f.terminate).toHaveBeenCalledOnce();
  expect(f.revoke).toHaveBeenCalledWith('blob:worker');
  expect(f.trash).not.toHaveBeenCalled();
  expect(f.files.get(dest)).toBe(result.file);
  await result.trashOriginal(f.signal);
  expect(f.trash).toHaveBeenCalledExactlyOnceWith(f.source, false);
});
it('forwards decoder progress and verifies the copy on both sides of the save', async () => {
  const f = fixture();
  const offer = await f.offer();
  const events: DocumentImportProgress[] = [];
  const result = await offer.run(f.signal, window, (update) => events.push(update));
  const total = 2 * comicImage.length + 3;
  expect(events).toContainEqual({ stage: 'converting', processed: comicImage.length, total });
  expect(events.slice(-4)).toEqual([
    { stage: 'converting', processed: total, total },
    { stage: 'verifying' },
    { stage: 'saving' },
    { stage: 'verifying' },
  ]);
  expect(f.files.get('book.cbz')).toBe(result.file);
});

it.each(['cancel', 'error'])(
  'does not treat worker progress as a ZIP or forward late events on %s',
  async (mode) => {
    const f = fixture();
    const offer = await f.offer();
    const events: DocumentImportProgress[] = [];
    f.post.mockImplementationOnce(async (worker) => {
      const update = (processed: number): void => {
        worker.onmessage?.(
          new MessageEvent('message', {
            data: { stage: 'converting', processed, total: 500 },
          }),
        );
      };
      update(25);
      if (mode === 'cancel') f.abort.abort();
      else worker.onerror?.(new ErrorEvent('error'));
      await Promise.resolve();
      update(125);
    });
    await expect(offer.run(f.signal, window, (update) => events.push(update))).rejects.toThrow(
      mode === 'cancel' ? /cancelled/ : /decoder failed/,
    );
    expect(events.filter(({ stage }) => stage === 'converting')).toEqual([
      { stage: 'converting', processed: 25, total: 500 },
    ]);
    expect(f.createBinary).not.toHaveBeenCalled();
    expect(f.terminate).toHaveBeenCalledOnce();
    expect(f.trash).not.toHaveBeenCalled();
  },
);
const truncated = { name: '1.png', data: comicImage.slice(0, 24) };
it('services cancellation between failing decode attempts before creating a copy', async () => {
  const pages = Array.from({ length: 80 }, (_, i) => ({ ...truncated, name: `${i}.png` }));
  const f = fixture('book.cbr', archive(pages));
  f.decode.mockRejectedValue(new Error('Truncated PNG')).mockImplementationOnce(async () => {
    window.setTimeout(() => {
      f.abort.abort();
    }, 0);
    throw new Error('Truncated PNG');
  });
  await expect((await f.offer()).run(f.signal)).rejects.toThrow(/cancel/);
  expect(f.decode.mock.calls.length).toBeLessThan(pages.length);
  expect(f.createBinary).not.toHaveBeenCalled();
  expect(f.trash).not.toHaveBeenCalled();
});

it('keeps the original and refuses a CRC-valid archive when the only image cannot decode', async () => {
  const f = fixture('book.cbr', archive([truncated]));
  f.decode.mockRejectedValue(new Error('Truncated PNG'));
  await expect((await f.offer()).run(f.signal)).rejects.toThrow(/no .*page.*decode/i);
  expect(f.revoke).toHaveBeenCalledWith('blob:page');
  expect(f.createBinary).not.toHaveBeenCalled();
  expect(f.trash).not.toHaveBeenCalled();
  expect(f.files.get('book.cbr')).toBe(f.source);
});
it('checks images in the initiating window until one decodes and keeps every page', async () => {
  const f = fixture('book.cbr', archive([truncated, { name: '2.png' }, { name: '3.png' }]));
  const frame = document.body.createEl('iframe');
  try {
    const owner = frame.contentWindow as Window & typeof globalThis;
    Object.assign(owner, { Worker });
    const released: string[] = [];
    Object.assign(owner.URL, {
      createObjectURL: (blob: Blob) => `blob:${blob.type}/${blob.size}`,
      revokeObjectURL: (url: string) => released.push(url),
    });
    const checked: HTMLImageElement[] = [];
    Object.assign(owner.HTMLImageElement.prototype, {
      async decode(this: HTMLImageElement) {
        checked.push(this);
        if (this.src === 'blob:image/png/24') throw new Error('Truncated PNG');
      },
    });
    const copy = await (await f.offer()).run(f.signal, owner);
    expect(checked).toHaveLength(2);
    expect(checked.every((image) => !image.hasAttribute('src'))).toBe(true);
    expect(released.slice(1)).toEqual(['blob:image/png/24', `blob:image/png/${comicImage.length}`]);
    const saved = await CbzArchive.open(new Uint8Array(f.content(copy.file)));
    expect(saved.pages.map((page) => page.name)).toEqual(['1.png', '2.png', '3.png']);
    saved.destroy();
    await copy.trashOriginal(f.signal);
    expect(f.trash).toHaveBeenCalledExactlyOnceWith(f.source, false);
  } finally {
    frame.remove();
  }
});
it.each(['cancel', 'timeout'])(
  'releases a stalled image on %s and leaves the source alone',
  async (reason) => {
    const f = fixture();
    const offer = await f.offer();
    let release!: () => void;
    const decoding = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.decode.mockImplementationOnce(() => {
      release();
      return new Promise(() => {});
    });
    vi.useFakeTimers();
    try {
      const running = offer.run(f.signal);
      await Promise.race([decoding, running]);
      if (reason === 'cancel') f.abort.abort();
      else vi.advanceTimersByTime(120000);
      await expect(running).rejects.toThrow(reason === 'cancel' ? /cancelled/ : /timed out/);
      expect(f.revoke).toHaveBeenCalledWith('blob:page');
      expect(f.decode).toHaveBeenCalledOnce();
      expect(f.createBinary).not.toHaveBeenCalled();
      expect(f.trash).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('refuses oversized sources before reading', async () => {
  const f = fixture();
  f.source.stat.size = 641 * 1024 ** 2;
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

it('bounds conversion work across different books and releases the slot after cancellation', async () => {
  const first = fixture('first.cbr');
  const second = fixture('second.cbr');
  const a = await first.offer();
  const b = await second.offer();
  const running = a.run(first.signal);
  await expect(b.run(second.signal)).rejects.toThrow(/already running/i);
  first.abort.abort();
  await expect(running).rejects.toThrow(/cancel/);
  expect((await b.run(second.signal)).file.path).toBe('second.cbz');
});
it('rejects a worker view with trailing bytes outside the checked ZIP', async () => {
  const f = fixture();
  const offer = await f.offer();
  f.post.mockImplementationOnce(async (worker, msg) => {
    const zip = await convertRar(msg.bytes, msg.plan, vi.fn());
    const padded = new Uint8Array(zip.length + 1);
    padded.set(zip);
    worker.onmessage?.(new MessageEvent('message', { data: padded.subarray(0, zip.length) }));
  });
  await expect(offer.run(f.signal)).rejects.toThrow(/ZIP/);
  expect(f.createBinary).not.toHaveBeenCalled();
});
it('services cancellation while checking a large worker output before creating a copy', async () => {
  const data = new Uint8Array(8 * 1024 ** 2);
  const f = fixture(
    'book.cbr',
    archive([
      { name: '1.png' },
      { name: '2.bin', method: 0x33, size: data.length, crc: crc32(data) },
    ]),
  );
  const offer = await f.offer();
  f.post.mockImplementationOnce(async (worker, msg) => {
    const zip = await convertRar(msg.bytes, msg.plan, async () => data.buffer);
    worker.onmessage?.(new MessageEvent('message', { data: zip }));
  });
  const result = offer.run(f.signal, window, ({ stage }) => {
    if (stage === 'verifying')
      window.setTimeout(() => {
        f.abort.abort();
      }, 0);
  });
  await expect(result).rejects.toThrow(/cancel/);
  expect(f.decode).not.toHaveBeenCalled();
  expect(f.createBinary).not.toHaveBeenCalled();
});
it('protects the original when the destination bytes change without a stat or event during the source read', async () => {
  const f = fixture();
  const copy = await (await f.offer()).run(f.signal);
  f.readBinary.mockImplementation(async (file) => {
    if (file === f.source) new Uint8Array(f.content(copy.file))[1] = 0;
    return f.content(file).slice(0);
  });
  await expect(copy.trashOriginal(f.signal)).rejects.toThrow(/changed/);
  expect(f.trash).not.toHaveBeenCalled();
});
it.each(['modify', 'rename', 'delete'])(
  'invalidates final verification on a transient %s and removes observers',
  async (event) => {
    const f = fixture();
    const copy = await (await f.offer()).run(f.signal);
    f.readBinary.mockImplementation(async (entry) => {
      const snapshot = f.content(entry).slice(0);
      if (entry === f.source) {
        new Uint8Array(f.content(f.source))[1] = 0;
        f.events.trigger(event, f.source, f.source.path);
      }
      return snapshot;
    });
    await expect(copy.trashOriginal(f.signal)).rejects.toThrow(/changed/);
    expect(f.trash).not.toHaveBeenCalled();
    expect(f.offref).toHaveBeenCalledTimes(3);
  },
);
it('ignores unrelated vault notifications and removes observers on successful trash', async () => {
  const f = fixture();
  const copy = await (await f.offer()).run(f.signal);
  f.readBinary.mockImplementationOnce(async (entry) => {
    f.events.trigger('modify', file('other.cbr'));
    return f.content(entry).slice(0);
  });
  await copy.trashOriginal(f.signal);
  expect(f.offref).toHaveBeenCalledTimes(3);
  expect(f.trash).toHaveBeenCalledOnce();
});
it('detects native replacement between scans even if the vault sees no change', async () => {
  const f = fixture();
  const copy = await (await f.offer()).run(f.signal);
  const { isDesktopApp } = Platform;
  let ino = 1;
  const fs = {
    stat: async (path: string) => ({
      ino: path.endsWith('.cbr') ? ino : 3,
      dev: 1,
      size: 1,
      mtimeMs: 0,
      ctimeMs: 0,
    }),
  };
  vi.stubGlobal('require', (module: string) => (module === 'crypto' ? { createHash } : fs));
  Object.assign(f.vault, { adapter: FileSystemAdapter.create__('/vault').asOriginalType__() });
  Object.assign(Platform, { isDesktopApp: true });
  try {
    f.readBinary.mockImplementation(async (entry) => {
      if (entry === f.source) ino++;
      return f.content(entry).slice(0);
    });
    await expect(copy.trashOriginal(f.signal)).rejects.toThrow(/changed/);
    expect(f.trash).not.toHaveBeenCalled();
  } finally {
    Object.assign(Platform, { isDesktopApp });
  }
});
