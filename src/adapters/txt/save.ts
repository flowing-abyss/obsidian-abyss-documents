import type { TFile } from 'obsidian';
import {
  tokensEqual,
  type BaseToken,
  type NativeEditableSaveSession,
  type PreparedNativeSave,
} from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { decodeTxt } from './source.js';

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

function encode(source: Source): Uint8Array {
  const bytes = new TextEncoder().encode(`${source.bom ? '\uFEFF' : ''}${source.text}`);
  // TextEncoder replaces lone surrogates. Detect that before touching the vault.
  checkText(bytes, source);
  return bytes;
}

function checkBytes(actual: Uint8Array, expected: Uint8Array): void {
  if (actual.length !== expected.length || !actual.every((n, i) => n === expected[i]))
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
  private readonly prepared = new WeakMap<PreparedNativeSave, Revision>();
  constructor(
    private readonly file: TFile,
    private original: Uint8Array,
    public baseToken: BaseToken,
    private source: Source,
  ) {}

  get isDirty(): boolean {
    return this.committedRevision < this.pendingRevision;
  }

  get recoveryBytes(): Uint8Array {
    return encode({ text: this.latest?.() ?? this.source.text, bom: this.source.bom });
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
    const source = { text: snapshot(), bom: this.source.bom };
    const unchanged = source.text === this.source.text;
    const bytes = unchanged ? this.original.slice() : encode(source);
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
    return prepared;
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
    this.queued.clear();
    this.latest = undefined;
  }
}
