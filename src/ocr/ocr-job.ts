import type { TFile, Vault } from 'obsidian';
import { baseTokenFor } from '../adapters/pdf/pdf-write-boundary.js';
import type { DocumentOcr } from '../document-core/document.js';
import {
  tokensEqual,
  type BaseToken,
  type DocumentSaveCoordinator,
  type NativePdfWriteBoundary,
  type PdfReopenVerifier,
} from '../document-core/save-coordinator.js';
import type { OcrProgress } from './ocr-provider.js';

export interface OcrContext {
  readonly file: TFile;
  readonly pageIndex: number;
  readonly engine: DocumentOcr;
  readonly signal: AbortSignal;
  flush(): Promise<BaseToken>;
  ready(): boolean;
  resumeCopy(file: TFile): void;
  refresh(token: BaseToken): Promise<void>;
}

export interface OcrServices {
  readonly vault: Vault;
  readonly queue: DocumentSaveCoordinator;
  readonly boundary: Pick<NativePdfWriteBoundary, 'write'>;
  readonly verify: PdfReopenVerifier;
  open(file: TFile): Promise<void>;
}

export interface OcrJob {
  readonly copy: boolean;
  readonly pageOnly: boolean;
  readonly signal: AbortSignal;
  recognize(this: void, bytes: Uint8Array): Promise<Uint8Array>;
  readonly progress: (event: OcrProgress) => void;
}

async function sibling(vault: Vault, path: string): Promise<string> {
  const stem = `${path.slice(0, -4)}.ocr`;
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? '' : ` ${i}`;
    const name = `${stem}${suffix}.pdf`;
    if (vault.getAbstractFileByPath(name) === null && !(await vault.adapter.exists(name)))
      return name;
  }
}

async function snapshot(vault: Vault, file: TFile, expected: BaseToken): Promise<Uint8Array> {
  const bytes = new Uint8Array(await vault.readBinary(file));
  if (!tokensEqual(await baseTokenFor(bytes, file.stat.mtime), expected))
    throw new Error('The PDF changed. Reopen it before starting OCR again.');
  return bytes;
}

export async function runOcr(
  services: OcrServices,
  ctx: OcrContext,
  job: OcrJob,
): Promise<boolean> {
  const { vault, queue, verify, boundary } = services;
  const { file } = ctx;
  const { path } = file;
  const check = (): void => {
    job.signal.throwIfAborted();
    ctx.signal.throwIfAborted();
    if (!ctx.ready() || file.path !== path || vault.getFileByPath(path) !== file)
      throw new Error('The PDF moved or has pending edits. Reopen it and try again.');
  };
  const expected = await ctx.flush();
  await queue.whenIdle(path);
  check();
  const original = await snapshot(vault, file, expected);
  check();
  const bytes = await ctx.engine.process(
    original,
    job.recognize,
    job.pageOnly ? ctx.pageIndex : undefined,
    job.signal,
  );
  check();
  if (bytes === null) return false;
  job.progress({ phase: 'verifying', completed: 0, total: 1 });
  // PDF.js transfers the buffer to its worker.
  await verify(bytes.slice(), job.signal);
  const result = await queue.withCleanViews(path, async (checkPeers) => {
    const beforeWrite = (): void => {
      check();
      checkPeers();
      job.progress({ phase: 'writing', completed: 0, total: 1 });
    };
    check();
    if (job.copy) {
      await snapshot(vault, file, expected);
      const name = await sibling(vault, path);
      if (file.stat.mtime !== expected.mtime || file.stat.size !== expected.byteSize)
        throw new Error('The PDF changed. Reopen it before starting OCR again.');
      beforeWrite();
      const copy = await vault.createBinary(name, Uint8Array.from(bytes).buffer);
      try {
        const readback = await snapshot(vault, copy, await baseTokenFor(bytes, copy.stat.mtime));
        await verify(readback, new AbortController().signal);
      } catch (cause) {
        console.error('[abyss-documents] Cannot verify the saved OCR copy', { cause });
        throw new Error(`Created ${name} but could not verify it. The original PDF is unchanged.`);
      }
      return { copy };
    }
    return boundary.write({
      path,
      expected,
      bytes,
      overwrite: false,
      signal: job.signal,
      beforeWrite,
      verifyPdf: verify,
    });
  });
  // The invoking view also waits for the save queue. Reopen outside it.
  try {
    if ('copy' in result) {
      ctx.signal.throwIfAborted();
      await services.open(result.copy);
      ctx.resumeCopy(result.copy);
    } else await ctx.refresh(result.token);
  } catch (cause) {
    console.error('[abyss-documents] Cannot open the saved OCR result', { cause });
    throw new Error(
      `OCR saved. Open ${'copy' in result ? result.copy.path : path} to see the result.`,
    );
  }
  return true;
}
