import type { DocumentLocation } from '../../document-core/document.js';
import type {
  BaseToken,
  NativeEditableSaveSession,
  NativeSaveSource,
  PreparedNativeSave,
} from '../../document-core/save-coordinator.js';
import type { PdfReadingPosition } from './pdf-reading-position.js';

interface NativePdfSaveBridge {
  readonly position?: ReadingPositionAccess;
  onDirty(listener: (dirty: boolean) => void): () => void;
  save(signal: AbortSignal, position?: string): Promise<Uint8Array>;
}

interface ReadingPositionAccess {
  readonly viewport: { readonly readingAnchor?: DocumentLocation | null };
  readonly codec: PdfReadingPosition;
  saveOnly(json: string): Promise<Uint8Array>;
}

interface PositionSnapshot {
  readonly revision: number;
  readonly location: DocumentLocation | null;
  readonly positionOnly: boolean;
}

export class PdfEditableSession implements NativeEditableSaveSession, NativeSaveSource {
  static readonly recoveryGuarantee = 'last-verified-pdf-bytes-only';

  private revision = 0;
  private acknowledgedRevision = 0;
  private lastAnnotationRevision = 0;
  private readonly position: ReadingPositionAccess | null;
  private verifiedLocation: DocumentLocation | null;
  private queuedLocation: DocumentLocation | null = null;
  private snapshot: PositionSnapshot | null = null;
  private base: BaseToken;
  private retained: PreparedNativeSave | null = null;
  private readonly detachDirty: () => void;
  private destroyed = false;

  constructor(
    readonly path: string,
    baseToken: BaseToken,
    private readonly bridge: NativePdfSaveBridge,
    private readonly onNativeRevision?: (revision: number) => void,
  ) {
    this.base = Object.freeze({ ...baseToken });
    this.position = bridge.position?.codec.writable === true ? bridge.position : null;
    this.verifiedLocation = this.position?.codec.location ?? null;
    this.detachDirty = bridge.onDirty((dirty) => {
      if (!dirty || this.destroyed) return;
      this.revision += 1;
      this.lastAnnotationRevision = this.revision;
      this.onNativeRevision?.(this.revision);
    });
  }

  get pendingRevision(): number {
    return this.revision;
  }

  get committedRevision(): number {
    return this.acknowledgedRevision;
  }

  get isDirty(): boolean {
    return this.revision > this.acknowledgedRevision;
  }

  get baseToken(): BaseToken {
    return this.base;
  }

  queueReadingPosition(fallback?: DocumentLocation): void {
    if (this.destroyed || this.position === null) return;
    const anchor = this.position.viewport.readingAnchor ?? fallback;
    if (!isNewPosition(anchor, this.queuedLocation ?? this.verifiedLocation)) return;
    this.queuedLocation = anchor;
    // An uncaptured revision can still take the latest anchor in prepare().
    if (this.isDirty && this.snapshot?.revision !== this.revision) return;
    this.revision += 1;
    this.onNativeRevision?.(this.revision);
  }

  isReadingPositionOnly(revision: number): boolean {
    if (this.snapshot?.revision === revision) return this.snapshot.positionOnly;
    return (
      revision === this.revision &&
      this.isDirty &&
      this.lastAnnotationRevision <= this.acknowledgedRevision
    );
  }

  discardReadingPosition(revision: number): void {
    if (!this.isReadingPositionOnly(revision) || revision <= this.acknowledgedRevision) return;
    this.acknowledgedRevision = revision;
    if (!this.isDirty) this.queuedLocation = null;
    this.retained = null;
  }

  async prepare(revision: number, signal: AbortSignal): Promise<PreparedNativeSave> {
    this.requireLiveRevision(revision);
    if (this.retained?.revision === revision) return this.retained;
    signal.throwIfAborted();
    const location =
      this.position?.viewport.readingAnchor ?? this.queuedLocation ?? this.verifiedLocation;
    this.queuedLocation = location;
    this.snapshot = { revision, location, positionOnly: this.isReadingPositionOnly(revision) };
    const ownedBytes = await this.serialize(signal, location);
    signal.throwIfAborted();
    const prepared = Object.freeze({ revision, baseToken: this.base, bytes: ownedBytes });
    this.retained = prepared;
    return prepared;
  }

  private serialize(signal: AbortSignal, location: DocumentLocation | null): Promise<Uint8Array> {
    if (location === null || this.position === null) return this.bridge.save(signal);
    const json = this.position.codec.encode(location);
    // Each incremental update starts from the opening proxy. Even verified edits
    // must be serialized again to survive a later position-only revision.
    return this.lastAnnotationRevision === 0
      ? this.position.saveOnly(json)
      : this.bridge.save(signal, json);
  }

  commit(prepared: PreparedNativeSave, token: BaseToken): void {
    if (this.retained !== prepared || this.snapshot?.revision !== prepared.revision) {
      throw new DOMException('The prepared PDF revision is no longer active.', 'InvalidStateError');
    }
    this.acknowledgedRevision = Math.max(this.acknowledgedRevision, prepared.revision);
    this.verifiedLocation = this.snapshot.location;
    if (!this.isDirty) this.queuedLocation = null;
    this.base = Object.freeze({ ...token });
    this.retained = null;
  }

  acceptVerifiedReload(token: BaseToken): void {
    this.base = Object.freeze({ ...token });
    this.retained = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.detachDirty();
  }

  private requireLiveRevision(revision: number): void {
    if (this.destroyed)
      throw new DOMException('The PDF edit session is closed.', 'InvalidStateError');
    if (
      !Number.isSafeInteger(revision) ||
      revision <= this.acknowledgedRevision ||
      revision > this.revision
    ) {
      throw new DOMException('The requested PDF revision is not pending.', 'InvalidStateError');
    }
  }
}

function isNewPosition(
  location: DocumentLocation | null | undefined,
  previous: DocumentLocation | null,
): location is DocumentLocation {
  return (
    location != null &&
    (location.pageIndex !== (previous?.pageIndex ?? 0) ||
      Math.abs((location.y ?? 0) - (previous?.y ?? 0)) > 1)
  );
}
