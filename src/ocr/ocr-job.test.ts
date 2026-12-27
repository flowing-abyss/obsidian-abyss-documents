import type { TFile, Vault } from 'obsidian';
import { expect, it, vi } from 'vitest';
import { baseTokenFor, PdfWriteBoundary } from '../adapters/pdf/pdf-write-boundary.js';
import { DocumentSaveCoordinator } from '../document-core/save-coordinator.js';
import { runOcr, type OcrContext } from './ocr-job.js';

async function fixture() {
  const file = { path: 'А/Book.pdf', stat: { mtime: 10, size: 1 } } as TFile;
  let data = new Uint8Array([5]);
  const original = await baseTokenFor(data, 10);
  const files = new Map<string, TFile>([
    [file.path, file],
    ['А/Book.ocr.pdf', file],
  ]);
  const output = new Uint8Array([5, 1]);
  const vault = {
    getFileByPath: (name: string) => files.get(name) ?? null,
    getAbstractFileByPath: (name: string) => files.get(name) ?? null,
    adapter: { exists: vi.fn(async (name: string) => name === 'А/Book.ocr 2.pdf') },
    readBinary: vi.fn(async (source: TFile) => (source === file ? data : output).slice().buffer),
    modifyBinary: vi.fn(async (_: TFile, bytes: ArrayBuffer) => {
      data = new Uint8Array(bytes);
      file.stat.mtime++;
      file.stat.size = data.length;
    }),
    createBinary: vi.fn(async (path: string) => ({ path, stat: { mtime: 20, size: 2 } }) as TFile),
  };
  const boundary = new PdfWriteBoundary(vault);
  const verify = vi.fn(async (bytes: Uint8Array) => {
    bytes.fill(0);
  });
  const queue = new DocumentSaveCoordinator(boundary, verify);
  const abort = new AbortController();
  const process = vi.fn(async (): Promise<Uint8Array | null> => output);
  const refresh = vi.fn(async () => undefined);
  const resumeCopy = vi.fn();
  const ready = vi.fn(() => true);
  const open = vi.fn(async () => undefined);
  const finish = vi.fn();
  const offerRecovery = vi.fn();
  const ctx: OcrContext = {
    finish,
    offerRecovery,
    file,
    pageIndex: 1,
    engine: { inspect: vi.fn(), sample: vi.fn(), process },
    flush: async () => original,
    ready,
    refresh,
    resumeCopy,
    signal: abort.signal,
  };
  const progress = vi.fn();
  const run = (copy = false) =>
    runOcr({ vault: vault as unknown as Vault, queue, verify, boundary, open }, ctx, {
      copy,
      pageOnly: true,
      signal: abort.signal,
      recognize: vi.fn(),
      progress,
    });
  return {
    run,
    finish,
    offerRecovery,
    file,
    queue,
    vault,
    abort,
    ready,
    refresh,
    resumeCopy,
    open,
    process,
    verify,
    progress,
    output,
    replace: () => {
      data = new Uint8Array([6]);
    },
  };
}

it('verifies a copy before overwriting and reopens the same reader on the new revision', async () => {
  const { run, vault, refresh, process, output, progress } = await fixture();
  await expect(run()).resolves.toBe(true);
  expect(process).toHaveBeenCalledWith(
    new Uint8Array([5]),
    expect.any(Function),
    1,
    expect.any(AbortSignal),
  );
  expect(output).toEqual(new Uint8Array([5, 1]));
  expect(vault.modifyBinary).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ byteSize: 2 }));
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'writing' }));
});
it('selects a free sibling even when an existing file is missing from the index', async () => {
  const { run, vault, open, resumeCopy } = await fixture();
  await expect(run(true)).resolves.toBe(true);
  expect(vault.modifyBinary).not.toHaveBeenCalled();
  expect(resumeCopy).toHaveBeenCalledWith(
    expect.objectContaining({ path: 'А/Book.ocr 3.pdf' }),
    expect.objectContaining({ byteSize: 2, mtime: 20 }),
  );
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: 'А/Book.ocr 3.pdf' }));
});
it('avoids publishing when there is no new layer', async () => {
  const { run, vault, process } = await fixture();
  process.mockResolvedValue(null);
  expect(await run()).toBe(false);
  expect(vault.modifyBinary).not.toHaveBeenCalled();
});
it.each(['external', 'rename', 'abort', 'busy', 'peer', 'bad output'])(
  'rejects %s before publishing',
  async (kind) => {
    const f = await fixture();
    f.process.mockImplementationOnce(async () => {
      if (kind === 'external') f.replace();
      if (kind === 'rename') f.file.path = 'other.pdf';
      if (kind === 'abort') f.abort.abort();
      if (kind === 'busy') f.ready.mockReturnValue(false);
      if (kind === 'peer') {
        f.queue.register(f.file.path, vi.fn(), () => true);
        f.queue.register(f.file.path, vi.fn(), () => false);
      }
      if (kind === 'bad output') f.verify.mockRejectedValue(new Error('broken'));
      return f.output;
    });
    await expect(f.run()).rejects.toThrow();
    expect(f.vault.modifyBinary).not.toHaveBeenCalled();
  },
);
it('distinguishes a failed reopen from a failed save', async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error('closed'));
  await expect(f.run(true)).rejects.toThrow('Book.ocr 3.pdf');
});

it('names the newly created copy on readback failure and leaves the original alone', async () => {
  const f = await fixture();
  f.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('damaged'));
  await expect(f.run(true)).rejects.toThrow('Book.ocr 3.pdf');
  expect(f.vault.modifyBinary).not.toHaveBeenCalled();
  expect(f.open).not.toHaveBeenCalled();
});
it('does not create a copy if the source changed during name selection', async () => {
  const f = await fixture();
  f.vault.adapter.exists.mockImplementationOnce(async () => {
    f.file.stat.mtime++;
    return false;
  });
  await expect(f.run(true)).rejects.toThrow('changed');
  expect(f.vault.createBinary).not.toHaveBeenCalled();
});

it('keeps the verified preimage available for confirmed recovery after a partial write', async () => {
  const f = await fixture();
  f.vault.modifyBinary.mockImplementationOnce(async () => {
    f.replace();
    throw new Error('partial write');
  });
  await expect(f.run()).rejects.toThrow('Restore last verified copy');
  expect(f.vault.modifyBinary).toHaveBeenCalledOnce();
  expect(f.offerRecovery).toHaveBeenCalledWith(
    expect.objectContaining({
      preimage: new Uint8Array([5]),
      restored: false,
    }),
  );
  expect(f.finish).toHaveBeenCalledOnce();
});
it('reports when the original was automatically restored after failed verification', async () => {
  const f = await fixture();
  f.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('broken'));
  await expect(f.run()).rejects.toThrow('original PDF was restored');
  expect(f.vault.modifyBinary).toHaveBeenCalledTimes(2);
  expect(f.offerRecovery).not.toHaveBeenCalled();
  expect(f.finish).toHaveBeenCalledOnce();
});
it('does not offer recovery for cancellation during the final pre-write check', async () => {
  const f = await fixture();
  f.vault.readBinary
    .mockResolvedValueOnce(new Uint8Array([5]).buffer)
    .mockImplementationOnce(async () => {
      f.abort.abort();
      return new Uint8Array([5]).buffer;
    });
  await expect(f.run()).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.offerRecovery).not.toHaveBeenCalled();
  expect(f.vault.modifyBinary).not.toHaveBeenCalled();
});

it('reports a last-minute pre-read problem before saving OCR', async () => {
  const f = await fixture();
  f.vault.readBinary
    .mockResolvedValueOnce(new Uint8Array([5]).buffer)
    .mockRejectedValueOnce(new Error('offline'));
  await expect(f.run()).rejects.toThrow('Check file access');
  expect(f.offerRecovery).not.toHaveBeenCalled();
  expect(f.vault.modifyBinary).not.toHaveBeenCalled();
});
