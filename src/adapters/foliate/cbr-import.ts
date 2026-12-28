import type { EventRef, TAbstractFile, TFile, Vault } from 'obsidian';
import {
  DocumentImportError,
  DocumentImportOffer,
  type DocumentImportProgress,
  type DocumentImportResult,
} from '../../document-core/errors.js';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import { inspectRar, type RarPlan } from './cbr-worker.js';
import script from './cbr-worker.ts?raw';
import { CbzArchive } from './cbz-archive.js';
import { decodeComicImage } from './cbz-image.js';
import {
  captureLocalFiles,
  chunkSize,
  comicBreaks,
  comicPageBreaks,
  hashComic,
  readComic,
  type ComicReader,
} from './cbz-io.js';
import { checksum } from './crc32.js';
import { indexZip } from './epub-zip.js';

export type ComicVault = ComicReader & Pick<Vault, 'createBinary' | 'trash' | 'on' | 'offref'>;
export const localConversion =
  'Extract it locally and save the files as a ZIP with a .cbz extension.';
interface Snapshot {
  file: TFile;
  path: string;
  token: BaseToken;
}
const running = new Set<string>();

async function convert(
  bytes: Uint8Array<ArrayBuffer>,
  plan: RarPlan,
  signal: AbortSignal,
  { owner, onProgress }: Conversion,
): Promise<Uint8Array<ArrayBuffer>> {
  const win = owner as Window & typeof globalThis;
  const url = win.URL.createObjectURL(new win.Blob([script], { type: 'text/javascript' }));
  let worker: Worker | undefined;
  let timer: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    const decoder = new win.Worker(url);
    worker = decoder;
    return await new Promise((resolve, reject) => {
      const fail = (reason: string): void => {
        decoder.onmessage = null;
        reject(new Error(reason));
      };
      cancel = () => {
        fail('Conversion cancelled.');
      };
      signal.addEventListener('abort', cancel, { once: true });
      timer = owner.setTimeout(() => {
        fail('RAR conversion timed out.');
      }, 120000);
      decoder.onmessage = ({
        data,
      }: MessageEvent<Uint8Array<ArrayBuffer> | string | DocumentImportProgress>) => {
        if (typeof data === 'string') fail(data);
        else if (ArrayBuffer.isView(data)) {
          decoder.onmessage = null;
          resolve(data);
        } else onProgress?.(data);
      };
      decoder.onerror = decoder.onmessageerror = () => {
        fail('The local RAR decoder failed.');
      };
      decoder.postMessage({ bytes, plan }, [bytes.buffer]);
    });
  } finally {
    if (cancel !== undefined) signal.removeEventListener('abort', cancel);
    owner.clearTimeout(timer);
    worker?.terminate();
    win.URL.revokeObjectURL(url);
  }
}

async function verifyCrc(
  data: Uint8Array,
  expected: number,
  pause: () => Promise<void>,
  pending: number,
): Promise<number> {
  let crc = 0;
  let processed = pending;
  for (let at = 0; at < data.length; at += chunkSize) {
    const chunk = data.subarray(at, at + chunkSize);
    crc = checksum(chunk, crc);
    processed += chunk.length;
    if (processed >= chunkSize) {
      await pause();
      processed = 0;
    }
  }
  if (crc !== expected) throw new Error('ZIP member CRC verification failed.');
  return processed;
}

async function verifyMembers(zip: Uint8Array, plan: RarPlan, signal: AbortSignal): Promise<void> {
  if (zip.byteLength !== zip.buffer.byteLength || zip.length !== plan.length)
    throw new Error('Incomplete ZIP output.');
  const { entries } = indexZip(zip, 'cbz');
  if (entries.size !== plan.members.length) throw new Error('Missing ZIP entries.');
  const pause = comicBreaks(signal);
  let processed = 0;
  for (const member of plan.members) {
    const entry = entries.get(member.name);
    if (entry?.method !== 0 || entry.size !== member.uncompressedSize || entry.crc !== member.crc)
      throw new Error('ZIP member verification failed.');
    processed = await verifyCrc(entry.data, member.crc, pause, processed);
  }
}

async function verifyReadablePage(
  zip: Uint8Array,
  owner: Window,
  signal: AbortSignal,
): Promise<void> {
  const archive = await CbzArchive.open(zip, signal);
  const timeout = new AbortController();
  const abort = AbortSignal.any([signal, timeout.signal]);
  const failed = comicPageBreaks(abort);
  const timer = owner.setTimeout(() => {
    timeout.abort(new Error('Comic image verification timed out.'));
  }, 30000);
  try {
    let failure: unknown;
    for (const [index, page] of archive.pages.entries()) {
      // Conversion produces only Store entries, so inspection has seen every header.
      if (page.width === undefined) continue;
      try {
        await decodeComicImage(await archive.blob(index), owner, abort);
        return;
      } catch (cause) {
        await failed(page.size);
        failure = cause;
      }
    }
    throw Object.assign(new Error('No comic page could be decoded.'), { cause: failure });
  } finally {
    owner.clearTimeout(timer);
    archive.destroy();
  }
}

function check(vault: ComicVault, signal: AbortSignal, snapshot: Snapshot): void {
  signal.throwIfAborted();
  const { file, path, token } = snapshot;
  if (
    file.path !== path ||
    vault.getFileByPath(path) !== file ||
    file.stat.size !== token.byteSize ||
    file.stat.mtime !== token.mtime
  )
    throw new Error(`${path} changed. Reopen it before converting.`);
}
async function freshBytes(
  vault: ComicVault,
  snapshot: Snapshot,
  signal: AbortSignal,
  tokenOnly = false,
): Promise<Uint8Array<ArrayBuffer>> {
  check(vault, signal, snapshot);
  const { bytes, token } = await readComic(vault, snapshot.file, signal, tokenOnly);
  check(vault, signal, snapshot);
  if (token.byteSize !== snapshot.token.byteSize || token.sha256 !== snapshot.token.sha256)
    throw new Error(`${snapshot.path} changed.`);
  return bytes;
}

async function trashVerifiedSource(
  vault: ComicVault,
  source: Snapshot,
  copy: Snapshot,
  operation: AbortSignal,
): Promise<void> {
  const changed = new AbortController();
  const signal = AbortSignal.any([operation, changed.signal]);
  const guard = (): void => {
    check(vault, signal, copy);
    check(vault, signal, source);
  };
  const invalidate = (file: TAbstractFile, oldPath?: string): void => {
    if (
      [source, copy].some(
        (item) => item.file === file || item.path === file.path || item.path === oldPath,
      )
    )
      changed.abort(new Error('The comic files changed. Kept the original.'));
  };
  const refs: EventRef[] = [];
  try {
    refs.push(vault.on('modify', invalidate));
    refs.push(vault.on('rename', invalidate));
    refs.push(vault.on('delete', invalidate));
    guard();
    const recheck = await captureLocalFiles(vault, [copy.file, source.file]);
    // The source read can take seconds. Check the surviving copy again even
    // if a same-size in-place edit did not produce a vault event.
    for (const snapshot of [copy, source, copy]) {
      guard();
      await freshBytes(vault, snapshot, signal, true);
    }
    guard();
    await recheck();
  } finally {
    for (const ref of refs) vault.offref(ref);
  }
  guard();
  await vault.trash(source.file, false);
}

function verifiedCopy(
  vault: ComicVault,
  source: Snapshot,
  copy: Snapshot,
  operation: AbortSignal,
): DocumentImportResult {
  let used = false;
  return {
    file: copy.file,
    async trashOriginal(signal) {
      if (used) throw new Error('This trash request has ended.');
      used = true;
      await trashVerifiedSource(vault, source, copy, AbortSignal.any([operation, signal]));
    },
  };
}

interface Conversion {
  vault: ComicVault;
  source: Snapshot;
  destination: string;
  limit: number;
  owner: Window;
  onProgress: ((progress: DocumentImportProgress) => void) | undefined;
}

type Stage = 'read' | 'convert' | 'create' | 'verify';
function failure(
  { source, destination }: Conversion,
  stage: Stage,
  cause: unknown,
  cancelled: boolean,
): DocumentImportError {
  if (cause instanceof DocumentImportError) return cause;
  let reason = cause instanceof Error ? cause.message : 'Conversion failed.';
  if (cancelled) reason = 'Conversion cancelled.';
  const original = source.path.slice(source.path.lastIndexOf('/') + 1);
  const target = destination.slice(destination.lastIndexOf('/') + 1);
  const messages = {
    read: `Could not read ${original}.`,
    convert: `Could not convert ${original} to ${target}.`,
    create: `Could not confirm creation of ${target}. Check the destination. Kept ${original}.`,
    verify: `Created ${target}, but could not verify it. Kept ${original}.`,
  };
  const hint = stage === 'convert' && !cancelled ? ` ${localConversion}` : '';
  return new DocumentImportError(
    `${messages[stage]} ${reason}${hint}`,
    stage === 'create' || stage === 'verify',
    cause,
  );
}

async function validate(
  request: Conversion,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
  guard: () => void,
): Promise<{ token: BaseToken; bytes: Uint8Array<ArrayBuffer> }> {
  const plan = inspectRar(bytes, request.limit);
  const zip = await convert(bytes, plan, signal, request);
  guard();
  request.onProgress?.({ stage: 'verifying' });
  guard();
  await verifyMembers(zip, plan, signal);
  guard();
  await verifyReadablePage(zip, request.owner, signal);
  guard();
  return hashComic(zip, 0, signal);
}

async function create(request: Conversion, signal: AbortSignal): Promise<DocumentImportResult> {
  const { vault, source, destination, onProgress } = request;
  const guard = (): void => {
    check(vault, signal, source);
    if (vault.getFileByPath(destination) !== null)
      throw new DocumentImportError(
        `${destination.slice(destination.lastIndexOf('/') + 1)} already exists. Rename the existing file before converting.`,
        false,
        undefined,
      );
  };
  let stage: Stage = 'read';
  try {
    guard();
    const bytes = await freshBytes(vault, source, signal);
    guard();
    stage = 'convert';
    const { token, bytes: output } = await validate(request, bytes, signal, guard);
    guard();
    await freshBytes(vault, source, signal, true);
    guard();
    onProgress?.({ stage: 'saving' });
    guard();
    stage = 'create';
    const file = await vault.createBinary(destination, output.buffer);
    stage = 'verify';
    onProgress?.({ stage: 'verifying' });
    const copy = { file, path: destination, token: { ...token, mtime: file.stat.mtime } };
    const checkBoth = (): void => {
      check(vault, signal, source);
      check(vault, signal, copy);
    };
    checkBoth();
    const saved = await freshBytes(vault, copy, signal);
    checkBoth();
    (await CbzArchive.open(saved, signal)).destroy();
    checkBoth();
    return verifiedCopy(vault, source, copy, signal);
  } catch (cause) {
    throw failure(request, stage, cause, signal.aborted);
  }
}

export function conversionOffer(
  vault: ComicVault,
  source: Snapshot,
  limit: number,
): DocumentImportOffer {
  const path = source.path;
  const suffix = /\.cbz$/iu.test(path) ? ' (converted).cbz' : '.cbz';
  const destination = path.slice(0, -4) + suffix;
  return new DocumentImportOffer(
    path,
    destination,
    {
      title: 'Convert to CBZ',
      description: 'Abyss Documents reads CBZ files. Convert this comic to start reading.',
    },
    async (signal, owner = activeWindow, onProgress) => {
      if (running.size > 0)
        throw new Error('A comic conversion is already running. Try again when it finishes.');
      running.add(destination);
      try {
        return await create({ vault, source, destination, limit, owner, onProgress }, signal);
      } finally {
        running.delete(destination);
      }
    },
  );
}
