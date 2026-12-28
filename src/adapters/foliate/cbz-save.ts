import type { DocumentLocation } from '../../document-core/document.js';
import {
  tokensEqual,
  type BaseToken,
  type NativeEditableSaveSession,
  type PreparedNativeSave,
} from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { CbzArchive, ComicError } from './cbz-archive.js';
import type { ComicPosition } from './cbz-position.js';
import { equalBytes } from './epub-zip.js';

function sameFraction(a: number, b: number, max: number): boolean {
  return Math.round(a * max) === Math.round(b * max);
}
function samePoint(saved: ComicPosition | null, point: ComicPosition): boolean {
  return (
    saved?.pageIndex === point.pageIndex &&
    saved.scale ===
      (typeof point.scale === 'number' ? Math.round(point.scale * 1000) / 1000 : point.scale) &&
    sameFraction(saved.x, point.x, 0xffffffff) &&
    sameFraction(saved.y, point.y, 0xffffffff) &&
    sameFraction(saved.viewX, point.viewX, 65535) &&
    sameFraction(saved.viewY, point.viewY, 65535)
  );
}

async function checkPage(archive: CbzArchive, point: ComicPosition): Promise<void> {
  if (!archive.writable || !samePoint(archive.position, point))
    throw new ComicError('The comic reading position could not be verified.');
  await archive.blob(point.pageIndex);
}

type Verify = (bytes: Uint8Array, signal: AbortSignal) => Promise<void>;
const unprepared: Verify = async () => {
  throw new ComicError('No comic save is prepared.');
};
function verifyRevision(before: CbzArchive, expected: BaseToken, point: ComicPosition): Verify {
  return async (bytes, signal) => {
    signal.throwIfAborted();
    const restored = equalBytes(before.bytes, bytes);
    if (!restored && !tokensEqual(await baseTokenFor(bytes, expected.mtime), expected))
      throw new ComicError('Unexpected comic data during verification.');
    const reopened = new CbzArchive(bytes);
    try {
      if (!before.sameSource(reopened))
        throw new ComicError('The comic changed during verification.');
      if (!restored) await checkPage(reopened, point);
      signal.throwIfAborted();
    } finally {
      reopened.destroy();
    }
  };
}

export class CbzSave implements NativeEditableSaveSession {
  pendingRevision = 0;
  committedRevision = 0;
  private readonly changes = new Map<number, ComicPosition>();
  private readonly prepared = new WeakMap<
    PreparedNativeSave,
    { next: CbzArchive; expected: BaseToken }
  >();
  private current: ComicPosition | null;
  verify: Verify = unprepared;
  constructor(
    private archive: CbzArchive,
    public baseToken: BaseToken,
    private readonly resolve: (location: DocumentLocation) => ComicPosition | null,
    private readonly onRevision: (n: number) => void,
  ) {
    this.current = archive.position;
  }
  get recoveryBytes(): Uint8Array {
    return this.archive.bytes;
  }
  get isDirty(): boolean {
    return this.pendingRevision > this.committedRevision;
  }

  queueReadingPosition(location?: DocumentLocation): void {
    if (location === undefined || !this.archive.writable) return;
    const point = this.resolve(location);
    if (point === null || samePoint(this.current, point)) return;
    this.current = Object.freeze({ ...point });
    this.changes.set(++this.pendingRevision, this.current);
    this.onRevision(this.pendingRevision);
  }
  isReadingPositionOnly(revision: number): boolean {
    return revision > 0 && revision <= this.pendingRevision;
  }
  discardReadingPosition(revision: number): void {
    if (revision !== this.pendingRevision) return;
    this.current = this.archive.position;
    this.committedRevision = revision;
    this.verify = unprepared;
    this.changes.clear();
  }

  async prepare(revision: number, signal: AbortSignal): Promise<PreparedNativeSave> {
    signal.throwIfAborted();
    const point = this.changes.get(revision);
    if (point === undefined) throw new ComicError('Unknown comic revision.');
    const { archive, baseToken } = this;
    const token = await baseTokenFor(archive.bytes, baseToken.mtime);
    signal.throwIfAborted();
    if (!tokensEqual(token, baseToken))
      throw new ComicError('Comic source no longer matches its file.');
    const bytes = archive.write(point);
    const next = new CbzArchive(bytes);
    let expected: BaseToken;
    try {
      if (!archive.sameSource(next)) throw new ComicError('The comic changed while saving.');
      await checkPage(next, point);
      signal.throwIfAborted();
      // The vault can mutate the buffer handed to modifyBinary. Capture its digest before that handoff.
      expected = await baseTokenFor(bytes, baseToken.mtime);
      signal.throwIfAborted();
    } catch (cause) {
      next.destroy();
      throw cause;
    }
    const prepared = Object.freeze({ revision, baseToken, bytes });
    this.prepared.set(prepared, { next, expected });
    // The coordinator captures this function for both readback and later recovery.
    this.verify = verifyRevision(archive, expected, point);
    return prepared;
  }
  commit(prepared: PreparedNativeSave, token: BaseToken): void {
    const snapshot = this.prepared.get(prepared);
    if (snapshot === undefined) throw new ComicError('Unknown comic save.');
    this.prepared.delete(prepared);
    this.verify = unprepared;
    const { next, expected } = snapshot;
    // The verifier accepts a restored preimage. Only the exact prepared result can commit.
    if (token.sha256 !== expected.sha256 || token.byteSize !== expected.byteSize) {
      next.destroy();
      this.acceptVerifiedReload(token);
      throw new ComicError('The comic reading position was not written.');
    }
    this.archive = next;
    this.baseToken = token;
    this.committedRevision = prepared.revision;
    for (const n of this.changes.keys()) if (n <= prepared.revision) this.changes.delete(n);
  }
  acceptVerifiedReload(token: BaseToken): void {
    if (token.sha256 === this.baseToken.sha256 && token.byteSize === this.baseToken.byteSize)
      this.baseToken = token;
  }
  async canRebase(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    return false;
  }
  async rebase(signal: AbortSignal): Promise<BaseToken> {
    signal.throwIfAborted();
    throw new ComicError('Cannot merge a reading position into a changed comic.');
  }
  destroy(): void {
    this.verify = unprepared;
    this.changes.clear();
    this.archive.destroy();
  }
}
