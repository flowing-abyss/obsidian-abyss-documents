import type { EPUB } from 'foliate-js/epub.js';
import type { DocumentLocation, TextLocation } from '../../document-core/document.js';
import type {
  BaseToken,
  NativeEditableSaveSession,
  PreparedNativeSave,
} from '../../document-core/save-coordinator.js';
import { EpubArchive } from './epub-archive.js';
import { annotationVersions, readState, writeState, type EpubMark } from './epub-state.js';
import { resolveMark } from './marks-chapter.js';
import { openPublication, point } from './publication.js';

export async function savedLocation(
  book: EPUB,
  address: string | null,
): Promise<TextLocation | null> {
  if (address === null) return null;
  try {
    const { index, anchor } = book.resolveCFI(address);
    const section = book.sections[index];
    if (section === undefined) return null;
    // A missing CFI step can resolve to its neighbour. Only accept points we can reproduce.
    const range = address.includes('!') ? anchor(await section.createDocument()) : undefined;
    if (point(book, index, range) !== address) return null;
    return { coordinateSpace: 'text', section: index, address };
  } catch {
    // A stale locator cannot prevent opening the original publication.
  }
  return null;
}
async function validateChanges(
  book: EPUB,
  marks: readonly EpubMark[],
  original: readonly EpubMark[],
  signal: AbortSignal,
): Promise<void> {
  const old = new Map(original.map((m) => [m.id, m]));
  const chapters = new Map<string, Document>();
  for (const mark of marks) {
    if (sameMark(old.get(mark.id), mark)) continue;
    signal.throwIfAborted();
    const doc =
      chapters.get(mark.source) ??
      (await book.sections.find((s) => s.id === mark.source)?.createDocument());
    if (doc === undefined || resolveMark(doc, mark) === null)
      throw new Error('Highlighted text could not be located.');
    chapters.set(mark.source, doc);
  }
}
export async function verifyPublication(
  bytes: Uint8Array,
  signal: AbortSignal,
  original?: EpubArchive,
): Promise<void> {
  signal.throwIfAborted();
  const archive = new EpubArchive(bytes);
  const book = await openPublication(archive);
  try {
    const before = original === undefined ? undefined : readState(original);
    const state = readState(archive);
    if (
      state.position !== null &&
      state.position !== before?.position &&
      (await savedLocation(book, state.position)) === null
    )
      throw new Error('Invalid reading position.');
    await validateChanges(book, state.marks, before?.marks ?? [], signal);
    signal.throwIfAborted();
  } finally {
    book.destroy();
  }
}
interface Snapshot {
  marks: readonly EpubMark[];
  position: string | null;
  onlyPosition: boolean;
}
type Source = { archive: EpubArchive; token: BaseToken };
type MergePlan = Source & {
  revision: number;
  positionProtected: boolean;
  updates: ReadonlyArray<readonly [number, Snapshot]>;
};
function merge(
  original: readonly EpubMark[],
  mine: readonly EpubMark[],
  theirs: readonly EpubMark[],
  unchanged: (id: string) => boolean,
): EpubMark[] {
  const merged = new Map(theirs.map((m) => [m.id, m]));
  const old = new Map(original.map((m) => [m.id, m]));
  const local = new Map(mine.map((m) => [m.id, m]));
  for (const id of new Set([...old.keys(), ...local.keys()])) {
    const a = old.get(id),
      b = local.get(id),
      c = merged.get(id);
    if (sameMark(a, b)) continue;
    if (!sameMark(a, c) || !unchanged(id)) throw new Error('A highlight changed in both copies.');
    if (b !== undefined) merged.set(id, b);
    else merged.delete(id);
  }
  return [...merged.values()];
}
export class EpubSave implements NativeEditableSaveSession {
  readonly verify = (bytes: Uint8Array, signal: AbortSignal): Promise<void> =>
    verifyPublication(bytes, signal, this.archive);
  positionProtected = false;
  pendingRevision = 0;
  committedRevision = 0;
  onRevision: (revision: number) => void = () => {};
  private lastEdit = 0;
  private readonly changes = new Map<number, Snapshot>();
  private lastPositionRevision = 0;
  private current: Snapshot;
  motion?: () => TextLocation | null;
  constructor(
    private archive: EpubArchive,
    public baseToken: BaseToken,
    private readonly latest: () => Promise<Source>,
    private readonly sync: (marks: readonly EpubMark[]) => void,
  ) {
    const { position, marks } = readState(archive);
    this.current = { position, marks, onlyPosition: false };
  }
  get isDirty(): boolean {
    return this.pendingRevision > this.committedRevision;
  }
  get marks(): readonly EpubMark[] {
    return this.current.marks;
  }
  edit(marks: readonly EpubMark[]): void {
    this.lastEdit = this.pendingRevision + 1;
    const anchor = this.motion?.();
    const position =
      anchor != null && !this.positionProtected && readState(this.archive).positionWritable
        ? anchor.address
        : this.current.position;
    this.push({ position, marks, onlyPosition: false });
  }
  queueReadingPosition(location?: DocumentLocation): void {
    if (
      this.positionProtected ||
      location?.coordinateSpace !== 'text' ||
      this.current.position === location.address ||
      !readState(this.archive).positionWritable
    )
      return;
    this.push({
      ...this.current,
      position: location.address,
      onlyPosition: this.lastEdit <= this.committedRevision,
    });
  }
  private push(snapshot: Snapshot): void {
    this.current = snapshot;
    this.changes.set(++this.pendingRevision, snapshot);
    this.onRevision(this.pendingRevision);
  }
  isReadingPositionOnly(revision: number): boolean {
    return this.changes.get(revision)?.onlyPosition ?? revision === this.lastPositionRevision;
  }
  discardReadingPosition(revision: number): void {
    if (revision !== this.pendingRevision || !this.isReadingPositionOnly(revision)) return;
    this.current = { ...this.current, position: readState(this.archive).position };
    this.committedRevision = revision;
    this.changes.clear();
  }
  async prepare(revision: number, signal: AbortSignal): Promise<PreparedNativeSave> {
    signal.throwIfAborted();
    const snapshot = this.changes.get(revision);
    if (snapshot === undefined) throw new Error('Unknown book revision.');
    const { position, marks } = snapshot;
    const baseToken = this.baseToken;
    const bytes = writeState(this.archive, position, marks);
    const saved = readState(new EpubArchive(bytes));
    const expected = new Map(marks.map((m) => [m.id, m]));
    if (
      saved.position !== position ||
      saved.marks.length !== marks.length ||
      saved.marks.some((m) => !sameMark(m, expected.get(m.id)))
    )
      throw new Error('Book data did not round-trip.');
    await this.verify(bytes, signal);
    return { revision, baseToken, bytes };
  }
  commit(prepared: PreparedNativeSave, token: BaseToken): void {
    this.archive = new EpubArchive(prepared.bytes);
    this.baseToken = token;
    this.committedRevision = prepared.revision;
    if (this.isReadingPositionOnly(prepared.revision))
      this.lastPositionRevision = prepared.revision;
    for (const rev of this.changes.keys()) if (rev <= prepared.revision) this.changes.delete(rev);
  }
  acceptVerifiedReload(token: BaseToken): void {
    this.baseToken = token;
  }
  async canRebase(signal: AbortSignal): Promise<boolean> {
    try {
      await this.planRebase(signal);
      return true;
    } catch {
      signal.throwIfAborted();
      // An unreadable or incompatible replacement must never offer a merge.
      return false;
    }
  }
  private async planRebase(signal: AbortSignal): Promise<MergePlan> {
    const { archive, token } = await this.latest();
    signal.throwIfAborted();
    const disk = readState(archive);
    if (!disk.marksWritable || !this.archive.samePublication(archive))
      throw new Error('This book has incompatible changes.');
    const original = readState(this.archive);
    const book = await openPublication(archive);
    const revision = this.pendingRevision;
    let positionProtected: boolean;
    try {
      await validateChanges(book, this.current.marks, original.marks, signal);
      positionProtected =
        disk.position !== null && (await savedLocation(book, disk.position)) === null;
    } finally {
      book.destroy();
    }
    signal.throwIfAborted();
    if (revision !== this.pendingRevision)
      throw new Error('A note changed while merging. Please retry.');
    const previous = annotationVersions(this.archive);
    const fresh = annotationVersions(archive);
    const unchanged = (id: string): boolean => previous.get(id) === fresh.get(id);
    const updates = Array.from(
      this.changes,
      ([rev, snapshot]) =>
        [
          rev,
          {
            ...snapshot,
            marks: merge(original.marks, snapshot.marks, disk.marks, unchanged),
            position: disk.position,
          },
        ] as const,
    );
    return { updates, archive, token, positionProtected, revision };
  }
  async rebase(signal: AbortSignal): Promise<BaseToken> {
    const { updates, archive, token, positionProtected, revision } = await this.planRebase(signal);
    signal.throwIfAborted();
    const pending = updates.find(([rev]) => rev === this.pendingRevision)?.[1];
    if (pending === undefined || revision !== this.pendingRevision)
      throw new Error('Missing revision.');
    for (const [rev, snapshot] of updates) this.changes.set(rev, snapshot);
    this.positionProtected = positionProtected;
    this.current = pending;
    this.archive = archive;
    this.baseToken = token;
    this.sync(this.current.marks);
    return token;
  }
  destroy(): void {
    this.changes.clear();
    this.onRevision = () => {};
  }
}
export function sameMark(a: EpubMark | undefined, b: EpubMark | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (Object.keys(a) as Array<keyof EpubMark>).every((k) => a[k] === b[k]);
}
