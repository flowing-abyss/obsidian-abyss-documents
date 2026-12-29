import type { DocumentLocation, TextLocation } from '../../document-core/document.js';
import type {
  BaseToken,
  NativeEditableSaveSession,
  PreparedNativeSave,
} from '../../document-core/save-coordinator.js';
import type { BookFormat } from './book-format.js';
import type { FoliateBook } from './book.js';
import type { EpubMark } from './epub-state.js';
import { resolveMark } from './marks-chapter.js';
import { point } from './publication.js';

export async function savedLocation(
  book: FoliateBook,
  address: string | null,
): Promise<TextLocation | null> {
  if (address === null) return null;
  try {
    if (book.resolveCFI === undefined) {
      const target = /^(?:fb2|mobi|html):/u.test(address) ? book.resolveHref(address) : null;
      return target === null ? null : { coordinateSpace: 'text', section: target.index, address };
    }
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
  book: FoliateBook,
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
      (await book.sections.find((s) => s.id === mark.source)?.createDocument('text'));
    if (
      doc === undefined ||
      resolveMark(doc, mark, book.sections[0]?.sourceText !== undefined) === null
    )
      throw new Error('Highlighted text could not be located.');
    chapters.set(mark.source, doc);
  }
}
interface Snapshot {
  marks: readonly EpubMark[];
  position: string | null;
  editRevision: number;
}
type Source<A> = { archive: A; token: BaseToken };
type MergePlan<A> = Source<A> & {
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
export interface BookEdits {
  readonly marks: readonly EpubMark[];
  edit(marks: readonly EpubMark[]): void;
}

export class BookSave<A> implements NativeEditableSaveSession {
  private async verifyPublication(archive: A, signal: AbortSignal): Promise<void> {
    const { format, archive: original, projection } = this;
    signal.throwIfAborted();
    const book = projection ?? (await format.open(archive));
    try {
      const before = format.state(original);
      const state = format.state(archive);
      if (
        (projection !== undefined || book.point !== undefined) &&
        (!state.marksWritable || !format.same(original, archive))
      )
        throw new Error('Book source or embedded data changed during save.');
      if (
        state.position !== null &&
        state.position !== before.position &&
        (await savedLocation(book, state.position)) === null
      )
        throw new Error('Invalid reading position.');
      await validateChanges(book, state.marks, before.marks, signal);
      signal.throwIfAborted();
    } finally {
      if (projection === undefined) book.destroy();
    }
  }
  readonly verify = async (bytes: Uint8Array, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    await this.verifyPublication(this.format.parse(bytes, this.archive), signal);
  };
  positionProtected = false;
  pendingRevision = 0;
  committedRevision = 0;
  onRevision: (revision: number) => void = () => {};
  private readonly changes = new Map<number, Snapshot>();
  private readonly prepared = new WeakMap<PreparedNativeSave, A>();
  private lastPositionRevision = 0;
  private current: Snapshot;
  motion?: () => TextLocation | null;
  private archive: A;
  private readonly projection: FoliateBook | undefined;
  baseToken: BaseToken;
  constructor(
    private readonly format: BookFormat<A>,
    source: Source<A> & { book?: FoliateBook },
    private readonly latest: () => Promise<Source<A>>,
    private readonly sync: (marks: readonly EpubMark[]) => void,
  ) {
    this.archive = source.archive;
    this.projection = format.projectsPublicationOnly === true ? source.book : undefined;
    this.baseToken = source.token;
    const { position, marks } = this.format.state(this.archive);
    this.current = { position, marks, editRevision: 0 };
  }
  get isDirty(): boolean {
    return this.pendingRevision > this.committedRevision;
  }
  get marks(): readonly EpubMark[] {
    return this.current.marks;
  }
  edit(marks: readonly EpubMark[]): void {
    const anchor = this.motion?.();
    const position =
      anchor != null && !this.positionProtected && this.format.state(this.archive).positionWritable
        ? anchor.address
        : this.current.position;
    this.push({ position, marks, editRevision: this.pendingRevision + 1 });
  }
  queueReadingPosition(location?: DocumentLocation): void {
    if (
      this.positionProtected ||
      location?.coordinateSpace !== 'text' ||
      this.current.position === location.address ||
      !this.format.state(this.archive).positionWritable
    )
      return;
    this.push({ ...this.current, position: location.address });
  }
  private push(snapshot: Snapshot): void {
    this.current = snapshot;
    this.changes.set(++this.pendingRevision, snapshot);
    this.onRevision(this.pendingRevision);
  }
  isReadingPositionOnly(revision: number): boolean {
    // A highlight may finish saving after a position is queued.
    const snapshot = this.changes.get(revision);
    return snapshot === undefined
      ? revision === this.lastPositionRevision
      : snapshot.editRevision <= this.committedRevision;
  }
  discardReadingPosition(revision: number): void {
    if (revision !== this.pendingRevision || !this.isReadingPositionOnly(revision)) return;
    this.current = { ...this.current, position: this.format.state(this.archive).position };
    this.committedRevision = revision;
    this.changes.clear();
  }
  async prepare(revision: number, signal: AbortSignal): Promise<PreparedNativeSave> {
    signal.throwIfAborted();
    const snapshot = this.changes.get(revision);
    if (snapshot === undefined) throw new Error('Unknown book revision.');
    const { position, marks } = snapshot;
    const baseToken = this.baseToken;
    const bytes = await this.format.write(this.archive, position, marks, signal);
    signal.throwIfAborted();
    const reopened = this.format.parse(bytes, this.archive);
    const saved = this.format.state(reopened);
    const expected = new Map(marks.map((m) => [m.id, m]));
    if (
      saved.position !== position ||
      saved.marks.length !== marks.length ||
      saved.marks.some((m) => !sameMark(m, expected.get(m.id)))
    )
      throw new Error('Book data did not round-trip.');
    await this.verifyPublication(reopened, signal);
    const prepared = { revision, baseToken, bytes };
    this.prepared.set(prepared, reopened);
    return prepared;
  }
  commit(prepared: PreparedNativeSave, token: BaseToken): void {
    this.archive = this.prepared.get(prepared) ?? this.format.parse(prepared.bytes);
    this.baseToken = token;
    if (this.isReadingPositionOnly(prepared.revision))
      this.lastPositionRevision = prepared.revision;
    this.committedRevision = prepared.revision;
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
  private async planRebase(signal: AbortSignal): Promise<MergePlan<A>> {
    const { archive, token } = await this.latest();
    signal.throwIfAborted();
    const disk = this.format.state(archive);
    if (!disk.marksWritable || !this.format.same(this.archive, archive))
      throw new Error('This book has incompatible changes.');
    const original = this.format.state(this.archive);
    const book = await this.format.open(archive);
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
    const previous = this.format.versions?.(this.archive);
    const fresh = this.format.versions?.(archive);
    const unchanged = (id: string): boolean => previous?.get(id) === fresh?.get(id);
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
