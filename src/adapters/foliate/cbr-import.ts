import type { TFile, Vault } from 'obsidian';
import {
  DocumentImportError,
  DocumentImportOffer,
  type DocumentImportProgress,
  type DocumentImportResult,
} from '../../document-core/errors.js';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { inspectRar, type RarPlan } from './cbr-worker.js';
import script from './cbr-worker.ts?raw';
import { CbzArchive } from './cbz-archive.js';
import { decodeComicImage } from './cbz-image.js';
import { checksum } from './crc32.js';
import { indexZip } from './epub-zip.js';

export type ComicVault = Pick<Vault, 'createBinary' | 'getFileByPath' | 'readBinary' | 'trash'>;
export const localConversion =
  'Extract it locally and save the files as a ZIP with a .cbz extension.';
interface Snapshot {
  file: TFile;
  path: string;
  token: BaseToken;
}
const running = new WeakMap<ComicVault, Set<string>>();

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

function verifyMembers(zip: Uint8Array, plan: RarPlan): void {
  if (zip.length !== plan.length) throw new Error('Incomplete ZIP output.');
  const { entries } = indexZip(zip, 'cbz');
  if (entries.size !== plan.members.length) throw new Error('Missing ZIP entries.');
  for (const member of plan.members) {
    const entry = entries.get(member.name);
    if (
      entry?.method !== 0 ||
      entry.size !== member.uncompressedSize ||
      entry.crc !== member.crc ||
      checksum(entry.data) !== member.crc
    )
      throw new Error('ZIP member verification failed.');
  }
}

async function verifyReadablePage(
  zip: Uint8Array,
  owner: Window,
  signal: AbortSignal,
): Promise<void> {
  const archive = new CbzArchive(zip);
  const timeout = new AbortController();
  const abort = AbortSignal.any([signal, timeout.signal]);
  const timer = owner.setTimeout(() => {
    timeout.abort(new Error('Comic image verification timed out.'));
  }, 30000);
  try {
    let failure: unknown;
    for (const index of archive.pages.keys()) {
      try {
        await decodeComicImage(await archive.blob(index), owner, abort);
        return;
      } catch (cause) {
        abort.throwIfAborted();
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
  guard: () => void,
): Promise<Uint8Array<ArrayBuffer>> {
  guard();
  const bytes = new Uint8Array(await vault.readBinary(snapshot.file));
  guard();
  if (
    bytes.length !== snapshot.token.byteSize ||
    (await baseTokenFor(bytes, snapshot.token.mtime)).sha256 !== snapshot.token.sha256
  )
    throw new Error(`${snapshot.path} changed.`);
  guard();
  return bytes;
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
      const guard = (): void => {
        operation.throwIfAborted();
        check(vault, signal, copy);
        check(vault, signal, source);
      };
      await Promise.all([freshBytes(vault, copy, guard), freshBytes(vault, source, guard)]);
      guard();
      await vault.trash(source.file, false);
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

async function create(request: Conversion, signal: AbortSignal): Promise<DocumentImportResult> {
  const { vault, source, destination, limit, owner, onProgress } = request;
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
    const bytes = await freshBytes(vault, source, guard);
    guard();
    stage = 'convert';
    const plan = inspectRar(bytes, limit);
    const zip = await convert(bytes, plan, signal, request);
    guard();
    onProgress?.({ stage: 'verifying' });
    verifyMembers(zip, plan);
    await verifyReadablePage(zip, owner, signal);
    guard();
    const token = await baseTokenFor(zip, 0);
    guard();
    await freshBytes(vault, source, guard);
    onProgress?.({ stage: 'saving' });
    guard();
    stage = 'create';
    const file = await vault.createBinary(destination, zip.buffer);
    stage = 'verify';
    onProgress?.({ stage: 'verifying' });
    const copy = { file, path: destination, token: { ...token, mtime: file.stat.mtime } };
    const checkBoth = (): void => {
      check(vault, signal, source);
      check(vault, signal, copy);
    };
    const saved = await freshBytes(vault, copy, checkBoth);
    checkBoth();
    new CbzArchive(saved).destroy();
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
      const active = running.get(vault) ?? new Set<string>();
      if (active.has(destination))
        throw new Error(`Conversion to ${destination} is already running.`);
      active.add(destination);
      running.set(vault, active);
      try {
        return await create({ vault, source, destination, limit, owner, onProgress }, signal);
      } finally {
        active.delete(destination);
      }
    },
  );
}
