import type * as crypto from 'node:crypto';
import type { Stats } from 'node:fs';
import type * as fs from 'node:fs/promises';
import { CapacitorAdapter, FileSystemAdapter, Platform, type TFile, type Vault } from 'obsidian';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { ComicError } from './cbz-book.js';
import { workerDigest } from './cbz-digest.js';

export const MiB = 1024 ** 2;
export const chunkSize = 4 * MiB;
const large = 8 * MiB;
export type ComicReader = Pick<Vault, 'readBinary' | 'getFileByPath'> &
  Partial<Pick<Vault, 'adapter' | 'getResourcePath'>>;
interface Snapshot {
  bytes: Uint8Array<ArrayBuffer>;
  token: BaseToken;
}

export function comicLimits(): { read: number; write: number; import: number } {
  const memory = Platform.isAndroidApp
    ? ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 0)
    : 0;
  if (!Platform.isMobile || memory >= 8) return { read: 640, write: 640, import: 640 };
  if (memory >= 4) return { read: 256, write: 192, import: 192 };
  return { read: 192, write: 128, import: 128 };
}

export function checkSize(size: number, cbr = false): void {
  const { read, import: limit } = comicLimits();
  if (cbr && size > limit * MiB)
    throw new ComicError(
      `This archive exceeds the ${limit} MiB import limit. Extract it locally and split it into smaller .cbz files under ${read} MiB each.`,
    );
  if (size > read * MiB)
    throw new ComicError(
      `This comic exceeds the ${read} MiB reading limit. Split it locally into smaller .cbz files.`,
    );
}

export function comicBreaks(signal: AbortSignal): () => Promise<void> {
  const scheduler = (window as { scheduler?: { yield(): Promise<void> } }).scheduler;
  // Boosted scheduler continuations alone can starve timer callbacks for an entire save.
  let deadline = performance.now() + 16;
  return async () => {
    if (typeof scheduler?.yield === 'function' && performance.now() < deadline)
      await scheduler.yield();
    else {
      deadline = performance.now() + 16;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
    signal.throwIfAborted();
  };
}

export function comicPageBreaks(signal: AbortSignal): (size: number) => Promise<void> {
  const pause = comicBreaks(signal);
  let pages = 0;
  let bytes = 0;
  let deadline = performance.now() + 8;
  return async (size) => {
    signal.throwIfAborted();
    bytes += size;
    if (++pages < 32 && bytes < MiB && performance.now() < deadline) return;
    pages = bytes = 0;
    deadline = performance.now() + 8;
    await pause();
  };
}

interface Desktop {
  fs: typeof fs;
  hash: crypto.Hash;
}
function desktop(): Desktop | null {
  const load = Platform.isDesktopApp ? window.require : undefined;
  if (load === undefined) return null;
  try {
    return {
      fs: load('fs/promises') as typeof fs,
      hash: (load('crypto') as typeof crypto).createHash('sha256'),
    };
  } catch {
    // Older hosts without the bundled Node modules still support the Vault API.
    return null;
  }
}

function unchanged(ok: boolean): void {
  if (!ok) throw new ComicError('The comic file changed. Reopen it and try again.');
}

function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.size === b.size &&
    a.ino === b.ino &&
    a.dev === b.dev &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export async function captureLocalFiles(
  vault: ComicReader,
  files: TFile[],
): Promise<() => Promise<void>> {
  const { adapter } = vault;
  const native = desktop();
  if (native === null || !(adapter instanceof FileSystemAdapter)) return async () => {};
  const snapshots = await Promise.all(
    files.map(async (file) => {
      const path = adapter.getFullPath(file.path);
      return { path, stat: await native.fs.stat(path) };
    }),
  );
  return async () => {
    await Promise.all(
      snapshots.map(async ({ path, stat }) => {
        unchanged(sameFile(stat, await native.fs.stat(path)));
      }),
    );
  };
}

interface LocalRead extends Desktop {
  path: string;
  size: number;
  mtime: number;
  tokenOnly: boolean;
  check: () => void;
}
async function localRead({
  fs,
  hash,
  path,
  size,
  mtime,
  tokenOnly,
  check,
}: LocalRead): Promise<Snapshot> {
  const handle = await fs.open(path, 'r');
  try {
    check();
    const before = await handle.stat();
    check();
    unchanged(before.isFile() && before.size === size);
    const buffer = new Uint8Array(tokenOnly ? chunkSize : size);
    for (let i = 0; i < size;) {
      const offset = tokenOnly ? 0 : i;
      const length = Math.min(chunkSize, size - i);
      const { bytesRead } = await handle.read(buffer, offset, length, i);
      check();
      unchanged(bytesRead > 0 && bytesRead <= length);
      hash.update(buffer.subarray(offset, offset + bytesRead));
      i += bytesRead;
    }
    unchanged(sameFile(before, await fs.stat(path)));
    return {
      bytes: tokenOnly ? new Uint8Array() : buffer,
      token: Object.freeze({ sha256: hash.digest('hex'), byteSize: size, mtime }),
    };
  } finally {
    await handle.close();
  }
}

export async function hashComic(
  bytes: Uint8Array<ArrayBuffer>,
  mtime: number,
  signal: AbortSignal,
): Promise<Snapshot> {
  signal.throwIfAborted();
  const native = bytes.length >= large ? desktop() : null;
  if (native === null) {
    if (bytes.length >= large) {
      const result = await workerDigest(bytes, mtime, signal);
      if (result !== null) return result;
    }
    const token = await baseTokenFor(bytes, mtime);
    signal.throwIfAborted();
    return { bytes, token };
  }
  const pause = comicBreaks(signal);
  for (let i = 0; i < bytes.length; i += chunkSize) {
    if (i > 0) await pause();
    native.hash.update(bytes.subarray(i, i + chunkSize));
  }
  return {
    bytes,
    token: Object.freeze({ sha256: native.hash.digest('hex'), byteSize: bytes.length, mtime }),
  };
}

// Capacitor serves this virtual route from device storage. Pass only the URL
// issued by the vault for this file, never a URL from a document.
function androidAsset(vault: ComicReader, file: TFile): string | null {
  if (
    !Platform.isAndroidApp ||
    !(vault.adapter instanceof CapacitorAdapter) ||
    file.stat.size < large
  )
    return null;
  return localUrl(vault, file);
}

function localUrl(vault: ComicReader, file: TFile): string | null {
  const origin = window.location.origin;
  if (origin !== 'http://localhost' && origin !== 'https://localhost') return null;
  try {
    const src = vault.getResourcePath?.(file);
    if (src?.startsWith(`${origin}/_capacitor_file_/`) !== true) return null;
    const url = new URL(src);
    const path = decodeURIComponent(url.pathname);
    if (
      url.origin !== origin ||
      !path.startsWith('/_capacitor_file_/') ||
      !path.endsWith(`/${file.path}`)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

async function vaultRead(
  vault: ComicReader,
  file: TFile,
  signal: AbortSignal,
  check: () => void,
): Promise<Snapshot> {
  const src = androidAsset(vault, file);
  const { size, mtime } = file.stat;
  if (src !== null) {
    const result = await workerDigest({ src, size }, mtime, signal);
    check();
    if (result !== null) return result;
  }
  const input = await vault.readBinary(file);
  check();
  checkSize(input.byteLength, file.extension.toLowerCase() === 'cbr');
  unchanged(input.byteLength === size);
  const owned =
    input.byteLength >= large && typeof structuredClone === 'function'
      ? structuredClone(input, { transfer: [input] })
      : input.slice(0);
  return hashComic(new Uint8Array(owned), mtime, signal);
}

export function checkComicFile(
  vault: ComicReader,
  file: TFile,
  path: string,
  { byteSize, mtime }: Pick<BaseToken, 'byteSize' | 'mtime'>,
): void {
  unchanged(
    file.path === path &&
      vault.getFileByPath(path) === file &&
      file.stat.size === byteSize &&
      file.stat.mtime === mtime,
  );
}

export async function readComic(
  vault: ComicReader,
  file: TFile,
  signal: AbortSignal,
  tokenOnly = false,
): Promise<Snapshot> {
  const {
    path,
    stat: { size, mtime },
  } = file;
  const cbr = file.extension.toLowerCase() === 'cbr';
  const check = (): void => {
    signal.throwIfAborted();
    checkComicFile(vault, file, path, { byteSize: size, mtime });
  };
  checkSize(size, cbr);
  check();
  const native = size >= large ? desktop() : null;
  let snapshot: Snapshot;
  if (native !== null && vault.adapter instanceof FileSystemAdapter) {
    snapshot = await localRead({
      ...native,
      path: vault.adapter.getFullPath(path),
      size,
      mtime,
      tokenOnly,
      check,
    });
  } else snapshot = await vaultRead(vault, file, signal, check);
  check();
  return snapshot;
}

export async function snapshotComic(
  bytes: Uint8Array,
  size: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const copy = new Uint8Array(size);
  const pause = comicBreaks(signal);
  for (let i = 0; i < bytes.length; i += chunkSize) {
    if (i > 0) await pause();
    copy.set(bytes.subarray(i, i + chunkSize), i);
  }
  return copy.subarray(0, bytes.length);
}
