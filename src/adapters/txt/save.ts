import type { TFile } from 'obsidian';
import {
  SaveConflictError,
  tokensEqual,
  type BaseToken,
  type NativeEditableSaveSession,
  type PreparedNativeSave,
} from '../../document-core/save-coordinator.js';
import { baseTokenFor, identicalBytes } from '../binary-write-boundary.js';
import { decodeTxt, hasBinarySignature } from './source.js';

type Source = ReturnType<typeof decodeTxt>;
type Snapshot = () => string;
type BinarySave = NonNullable<PreparedNativeSave['binary']>;

function sameContent(left: BaseToken, right: BaseToken): boolean {
  return left.sha256 === right.sha256 && left.byteSize === right.byteSize;
}

function checkText(bytes: Uint8Array, { text, bom }: Source): void {
  const reopened = decodeTxt(bytes);
  if (reopened.text !== text || reopened.bom !== bom)
    throw new Error('TXT content did not round-trip.');
}

function editedSource(text: string, bom: boolean): Source {
  // An explicit BOM keeps a pasted leading U+FEFF or binary signature
  // literal when the file is opened again.
  return { text, bom: bom || text.startsWith('\uFEFF') || hasBinarySignature(text) };
}

function encode(source: Source): Uint8Array {
  return new TextEncoder().encode(source.bom ? `\uFEFF${source.text}` : source.text);
}

function checkBytes(actual: Uint8Array, expected: Uint8Array): void {
  if (!identicalBytes(actual, expected))
    throw new Error('TXT bytes differ from the expected revision.');
}

function readRevision(target: TFile, path: string): BinarySave['read'] {
  return async (vault, file, signal) => {
    const { mtime, size } = target.stat;
    const check = (): void => {
      signal.throwIfAborted();
      if (
        target !== file ||
        file.path !== path ||
        vault.getFileByPath(path) !== file ||
        file.stat.size !== size ||
        file.stat.mtime !== mtime
      )
        throw new Error('TXT file changed while reading.');
    };
    check();
    const bytes = new Uint8Array(await vault.readBinary(file));
    const token = await baseTokenFor(bytes, mtime);
    check();
    return { bytes, token };
  };
}

interface Revision {
  source: Source;
  token: BaseToken;
  path: string;
  readback?: Uint8Array;
}

export class TxtSave implements NativeEditableSaveSession {
  pendingRevision = 0;
  committedRevision = 0;
  onRevision: (revision: number) => void = () => {};
  private latest: Snapshot | undefined;
  private readonly queued = new Map<number, Snapshot>();
  private attempt: PreparedNativeSave | undefined;
  private readonly prepared = new WeakMap<PreparedNativeSave, Revision>();
  private original: Uint8Array;
  private source: Source;
  baseToken: BaseToken;

  constructor(
    private readonly vault: Parameters<BinarySave['read']>[0],
    private readonly file: TFile,
    initial: { bytes: Uint8Array; token: BaseToken; source: Source },
  ) {
    this.original = initial.bytes;
    this.baseToken = initial.token;
    this.source = initial.source;
  }

  get isDirty(): boolean {
    return this.committedRevision < this.pendingRevision;
  }

  get recoveryBytes(): Uint8Array {
    const source = editedSource(this.latest?.() ?? this.source.text, this.source.bom);
    const bytes = encode(source);
    // Recovery must retain even drafts that fail TXT file checks. Reject
    // only a lossy encoding, e.g. replacement of an unpaired surrogate.
    if (new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== source.text)
      throw new Error('TXT recovery would lose text.');
    return bytes;
  }

  get verify(): (bytes: Uint8Array, signal: AbortSignal) => Promise<void> {
    // Recovery verifies the preimage, which may still be a legacy encoding.
    const { original, source } = this;
    return async (bytes, signal) => {
      signal.throwIfAborted();
      checkBytes(bytes, original);
      checkText(bytes, source);
    };
  }

  edit(snapshot: Snapshot): void {
    this.latest = snapshot;
    this.onRevision(++this.pendingRevision);
  }

  // The coordinator can wait behind another tab. Keep only the snapshots it
  // requested and the latest edit, without flattening the editor on each key.
  captureRevision(revision: number): void {
    if (revision === this.pendingRevision && this.latest !== undefined)
      this.queued.set(revision, this.latest);
  }

  async prepare(revision: number, signal: AbortSignal): Promise<PreparedNativeSave> {
    signal.throwIfAborted();
    this.captureRevision(revision);
    const snapshot = this.queued.get(revision);
    if (snapshot === undefined) throw new Error('Unknown TXT revision.');
    const {
      baseToken,
      file: { path },
    } = this;
    if (!path.toLowerCase().endsWith('.txt')) throw new Error('The TXT file changed format.');
    const text = snapshot();
    const unchanged = text === this.source.text;
    const source = unchanged ? this.source : editedSource(text, this.source.bom);
    const bytes = unchanged ? this.original.slice() : encode(source);
    if (!unchanged) checkText(bytes, source);
    const token = await baseTokenFor(bytes, baseToken.mtime);
    signal.throwIfAborted();
    if (unchanged && !tokensEqual(token, baseToken)) throw new Error('TXT source bytes changed.');
    const result: Revision = { source, path, token };
    const binary: BinarySave = {
      token,
      read: readRevision(this.file, path),
      reopen: async (actual) => {
        checkBytes(actual, bytes);
        checkText(actual, source);
        result.readback = actual;
      },
    };
    const prepared = Object.freeze({ revision, bytes, baseToken, binary: Object.freeze(binary) });
    this.prepared.set(prepared, result);
    this.attempt = prepared;
    return prepared;
  }

  async reconcileSave(revision: number, signal: AbortSignal): Promise<boolean> {
    const { file, attempt } = this;
    const { path } = file;
    if (!path.toLowerCase().endsWith('.txt')) return false;
    const { token, bytes } = await readRevision(file, path)(this.vault, file, signal);
    if (sameContent(this.baseToken, token)) {
      this.baseToken = token;
      return true;
    }
    if (attempt?.revision !== revision) return false;
    const result = this.prepared.get(attempt);
    if (result === undefined) return false;
    if (!sameContent(result.token, token)) throw new SaveConflictError(path, this.baseToken, token);
    // The write landed. Re-enter the normal queue on the current path:
    // identical content skips the write but still verifies and notifies peers.
    checkBytes(bytes, attempt.bytes);
    checkText(bytes, result.source);
    this.baseToken = token;
    this.original = bytes;
    this.source = result.source;
    return true;
  }

  commit(prepared: PreparedNativeSave, token: BaseToken): void {
    const result = this.prepared.get(prepared);
    if (
      result?.readback === undefined ||
      result.path !== this.file.path ||
      !sameContent(result.token, token) ||
      !tokensEqual(this.baseToken, prepared.baseToken) ||
      prepared.revision <= this.committedRevision
    )
      throw new Error('Unverified TXT save.');
    this.prepared.delete(prepared);
    this.attempt = undefined;
    this.original = result.readback;
    this.source = result.source;
    this.baseToken = token;
    this.committedRevision = prepared.revision;
    for (const n of this.queued.keys()) if (n <= prepared.revision) this.queued.delete(n);
    if (!this.isDirty) this.latest = undefined;
  }

  acceptVerifiedReload(token: BaseToken): void {
    if (sameContent(this.baseToken, token)) this.baseToken = token;
  }

  async canRebase(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    return false;
  }

  async rebase(signal: AbortSignal): Promise<BaseToken> {
    signal.throwIfAborted();
    throw new Error('Cannot merge changes into another TXT revision.');
  }

  destroy(): void {
    this.attempt = undefined;
    this.queued.clear();
    this.latest = undefined;
  }
}
