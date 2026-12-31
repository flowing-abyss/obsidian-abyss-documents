import type { TFile, Vault } from 'obsidian';
import { asUtcTimestamp } from './annotations.js';
import type { DocumentLocation } from './document.js';
import type { VerifiedSaveResult } from './mutation-ledger.js';

export interface BaseToken {
  readonly sha256: string;
  readonly byteSize: number;
  readonly mtime: number;
}

export type WriteCapability = 'atomic-conditional' | 'best-effort-verified' | 'read-only';

interface BinarySave {
  readonly token: BaseToken;
  /** A one-use snapshot that neither commit nor retry reads again. */
  readonly transferOwnership?: boolean;
  read(
    vault: Pick<Vault, 'getFileByPath' | 'readBinary'>,
    file: TFile,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; token: BaseToken }>;
  reopen(verified: Uint8Array): Promise<void>;
}

export interface PdfWriteRequest {
  readonly binary?: BinarySave;
  readonly path: string;
  readonly expected: BaseToken;
  readonly bytes: Uint8Array;
  readonly overwrite: boolean;
  readonly beforeWrite?: () => void;
  readonly verifyPdf: PdfReopenVerifier;
  readonly signal: AbortSignal;
}

export interface VerifiedPdfWrite {
  readonly token: BaseToken;
}

export interface NativePdfWriteBoundary {
  readonly capability: WriteCapability;
  write(request: PdfWriteRequest): Promise<VerifiedPdfWrite>;
  inspectRecovery(failure: NativeSaveRecoveryFailure, signal: AbortSignal): Promise<BaseToken>;
  recover(
    failure: NativeSaveRecoveryFailure,
    acknowledgedCurrent: BaseToken,
    verifyPdf: PdfReopenVerifier,
    signal: AbortSignal,
  ): Promise<BaseToken>;
}

export abstract class NativeSaveRecoveryError extends Error {
  abstract readonly path: string;
  abstract readonly hasPreimage: boolean;
  abstract readonly preimage: Uint8Array | null;
  abstract readonly preparedBytes: Uint8Array;
  abstract readonly restored: boolean;
  abstract readonly restoreCause?: unknown;
  abstract readonly restoredToken?: BaseToken | null;
}

// Foreign errors can provide the recovery data without the cheap presence check.
export type NativeSaveRecoveryFailure = Omit<NativeSaveRecoveryError, 'hasPreimage'>;

export function isNativeSaveRecoveryFailure(cause: unknown): cause is NativeSaveRecoveryFailure {
  if (cause instanceof NativeSaveRecoveryError) return true;
  if (!(cause instanceof Error)) return false;
  const failure: Partial<NativeSaveRecoveryFailure> = cause;
  if (typeof failure.path !== 'string') return false;
  const preimage = failure.preimage;
  return (
    (preimage === null || preimage instanceof Uint8Array) &&
    failure.preparedBytes instanceof Uint8Array &&
    typeof failure.restored === 'boolean'
  );
}

export function hasRecoveryPreimage(failure: NativeSaveRecoveryFailure): boolean {
  return failure instanceof NativeSaveRecoveryError
    ? failure.hasPreimage
    : failure.preimage !== null;
}

export class SaveConflictError extends Error {
  constructor(
    readonly path: string,
    readonly expected: BaseToken,
    readonly actual: BaseToken,
  ) {
    super(`The document changed outside this view before annotations could be saved: ${path}`);
    this.name = new.target.name;
  }
}

export interface PreparedNativeSave {
  readonly binary?: BinarySave;
  readonly revision: number;
  readonly baseToken: BaseToken;
  readonly bytes: Uint8Array;
}

export interface NativeSaveSource {
  captureRevision?(revision: number): void;
  readonly verify?: PdfReopenVerifier;
  canRebase?(signal: AbortSignal): Promise<boolean>;
  rebase?(signal: AbortSignal): Promise<BaseToken>;
  isReadingPositionOnly?(revision: number): boolean;
  prepare(revision: number, signal: AbortSignal): Promise<PreparedNativeSave>;
  commit(prepared: PreparedNativeSave, token: BaseToken): void | Promise<void>;
  acceptVerifiedReload?(token: BaseToken): void;
}

export interface NativeRecoverySource {
  readonly kind: 'recovery';
  readonly origin: NativeSaveSource | null;
}

export const NATIVE_RECOVERY_SOURCE: NativeRecoverySource = Object.freeze({
  kind: 'recovery',
  origin: null,
});

export type VerifiedReloadSource = NativeSaveSource | NativeRecoverySource;

export function isNativeRecoverySource(
  source: VerifiedReloadSource,
): source is NativeRecoverySource {
  return 'origin' in source;
}

export interface NativeEditableSaveSession extends NativeSaveSource {
  readonly baseToken: BaseToken;
  /** Verify the same file before retrying a failed or moved write. */
  reconcileSave?(revision: number, signal: AbortSignal): Promise<boolean>;
  /** Snapshot a changed anchor into the normal native save queue. */
  queueReadingPosition?(fallback?: DocumentLocation): void;
  discardReadingPosition?(revision: number): void;
  readonly recoveryBytes?: Uint8Array;
  readonly committedRevision?: number;
  readonly pendingRevision: number;
  readonly isDirty: boolean;
  destroy(): void;
}

export interface NativeDocumentSaveRequest {
  readonly path: string;
  readonly baseToken: BaseToken;
  readonly revision: number;
  readonly source: NativeSaveSource;
  readonly beforeWrite?: ((path: string) => void) | undefined;
  readonly beforePrepare?: ((signal: AbortSignal) => void) | undefined;
  /** The exact external revision approved for replacement. */
  readonly overwrite?: BaseToken;
}

export type VerifiedReloadListener = (
  token: BaseToken,
  revision: number,
  source: VerifiedReloadSource,
) => void | Promise<void>;

export type PdfReopenVerifier = (bytes: Uint8Array, signal: AbortSignal) => Promise<void>;

interface RetainedPreparation {
  readonly path: string;
  readonly revision: number;
  readonly prepared: PreparedNativeSave;
}

export class ReadingPositionDeferredError extends Error {}

type CanReload = (source: NativeSaveSource | null) => boolean;

export class DocumentSaveCoordinator {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly listeners = new Map<
    string,
    Map<VerifiedReloadListener, CanReload | undefined>
  >();
  private readonly verifiers = new WeakMap<Error, PdfReopenVerifier>();
  private readonly retained = new WeakMap<NativeSaveSource, RetainedPreparation>();

  constructor(
    private readonly boundary: Pick<NativePdfWriteBoundary, 'write'> &
      Partial<Pick<NativePdfWriteBoundary, 'inspectRecovery' | 'recover'>>,
    private readonly verifyPdf: PdfReopenVerifier,
  ) {}

  inspectRecovery(failure: NativeSaveRecoveryFailure, signal: AbortSignal): Promise<BaseToken> {
    if (this.boundary.inspectRecovery === undefined)
      return Promise.reject(new TypeError('PDF recovery is unavailable.'));
    return this.boundary.inspectRecovery(failure, signal);
  }

  recover(
    failure: NativeSaveRecoveryFailure,
    acknowledgedCurrent: BaseToken,
    signal: AbortSignal,
  ): Promise<BaseToken> {
    if (this.boundary.recover === undefined)
      return Promise.reject(new TypeError('PDF recovery is unavailable.'));
    const recover = this.boundary.recover.bind(this.boundary);
    const key = normalizeDocumentPath(failure.path);
    return this.enqueue(key, async () => {
      throwIfAborted(signal);
      const token = await recover(
        failure,
        acknowledgedCurrent,
        this.verifiers.get(failure) ?? this.verifyPdf,
        signal,
      );
      await this.broadcast(key, { token }, 0, NATIVE_RECOVERY_SOURCE);
      return token;
    });
  }

  // Vault modify events may arrive before verification and the peer broadcast.
  async whenIdle(path: string): Promise<void> {
    await this.tails.get(normalizeDocumentPath(path));
  }

  hasBusyPeer(path: string, source: NativeSaveSource): boolean {
    const views = this.listeners.get(normalizeDocumentPath(path));
    if (views === undefined || views.size < 2) return false;
    for (const ready of views.values()) if (ready?.(source) !== true) return true;
    return false;
  }

  register(path: string, listener: VerifiedReloadListener, canReload?: CanReload): () => void {
    const key = normalizeDocumentPath(path);
    const listeners =
      this.listeners.get(key) ?? new Map<VerifiedReloadListener, CanReload | undefined>();
    listeners.set(listener, canReload);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  save(request: NativeDocumentSaveRequest, signal: AbortSignal): Promise<VerifiedSaveResult> {
    const snapshot = normalizeRequest(request);
    snapshot.source.captureRevision?.(snapshot.revision);
    const key = normalizeDocumentPath(snapshot.path);
    return this.enqueue(key, async () => {
      throwIfAborted(signal);
      return this.performSave(snapshot, key, signal);
    });
  }

  // Check again immediately before publication. A second pane can start an
  // edit while the writer is reading the previous bytes or hashing them.
  withCleanViews<T>(path: string, publish: (check: () => void) => Promise<T>): Promise<T> {
    const key = normalizeDocumentPath(path);
    return this.enqueue(key, () =>
      publish(() => {
        for (const ready of this.listeners.get(key)?.values() ?? []) {
          if (ready?.(null) !== true)
            throw new Error('Finish editing this PDF in all tabs and try again.');
        }
      }),
    );
  }

  private enqueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      },
      () => {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      },
    );
    this.tails.set(key, tail);
    return result;
  }

  private async performSave(
    request: NativeDocumentSaveRequest,
    key: string,
    signal: AbortSignal,
  ): Promise<VerifiedSaveResult> {
    const positionOnly = request.source.isReadingPositionOnly?.(request.revision) === true;
    const checkPeers = (): void => {
      if (this.hasBusyPeer(key, request.source)) throw new ReadingPositionDeferredError();
    };
    if (positionOnly) checkPeers();
    const prepared = await this.prepareOnce(request, signal);
    requirePreparation(prepared, request);
    // A peer can open or start editing during serialization or preimage hashing.
    const overwrite = request.source.rebase === undefined ? request.overwrite : undefined;
    const writeRequest: PdfWriteRequest = {
      beforeWrite: () => {
        if (positionOnly) checkPeers();
        request.beforeWrite?.(request.path);
      },
      path: request.path,
      expected: overwrite ?? request.baseToken,
      bytes: prepared.bytes,
      ...(prepared.binary !== undefined ? { binary: prepared.binary } : {}),
      overwrite: overwrite !== undefined,
      verifyPdf: request.source.verify ?? this.verifyPdf,
      signal,
    };
    let verified: VerifiedPdfWrite;
    try {
      verified = await this.boundary.write(writeRequest);
    } catch (cause) {
      if (cause instanceof Error) this.verifiers.set(cause, writeRequest.verifyPdf);
      await this.acceptVerifiedRestore(key, request.revision, request.source, cause);
      throw cause;
    }
    await request.source.commit(prepared, verified.token);
    this.retained.delete(request.source);
    await this.broadcast(key, verified, request.revision, request.source);
    return Object.freeze({
      verified: true,
      generation: request.revision,
      sha256: verified.token.sha256,
      byteSize: verified.token.byteSize,
      committedAt: asUtcTimestamp(new Date().toISOString()),
    });
  }

  private async acceptVerifiedRestore(
    key: string,
    revision: number,
    source: NativeSaveSource,
    cause: unknown,
  ): Promise<void> {
    if (!isNativeSaveRecoveryFailure(cause) || !cause.restored || cause.restoredToken == null)
      return;
    const token = cause.restoredToken;
    this.retained.delete(source);
    source.acceptVerifiedReload?.(token);
    await this.broadcast(
      key,
      { token },
      revision,
      Object.freeze({ kind: 'recovery', origin: source }),
    );
  }

  private async prepareOnce(
    request: NativeDocumentSaveRequest,
    signal: AbortSignal,
  ): Promise<PreparedNativeSave> {
    request.beforePrepare?.(signal);
    throwIfAborted(signal);
    const retained = this.retained.get(request.source);
    if (
      retained?.revision === request.revision &&
      retained.path === request.path &&
      tokensEqual(retained.prepared.baseToken, request.baseToken)
    )
      return retained.prepared;
    const prepared = await request.source.prepare(request.revision, signal);
    if (request.source.isReadingPositionOnly?.(request.revision) === true) return prepared;
    const retainedPreparation = Object.freeze({
      path: request.path,
      revision: request.revision,
      prepared,
    });
    this.retained.set(request.source, retainedPreparation);
    return prepared;
  }

  private async broadcast(
    key: string,
    verified: VerifiedPdfWrite,
    revision: number,
    source: VerifiedReloadSource,
  ): Promise<void> {
    const listeners = [...(this.listeners.get(key)?.keys() ?? [])];
    for (const listener of listeners) {
      try {
        await listener(verified.token, revision, source);
      } catch (cause) {
        console.error('[abyss-documents] Failed to reload a verified PDF save in another view', {
          path: key,
          revision,
          cause,
        });
      }
    }
  }
}

function normalizeDocumentPath(path: string): string {
  const normalized = path
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part.length > 0 && part !== '.')
    .join('/');
  if (normalized.length === 0) throw new TypeError('A document save requires a vault path.');
  return normalized;
}

function normalizeRequest(request: NativeDocumentSaveRequest): NativeDocumentSaveRequest {
  if (!Number.isSafeInteger(request.revision) || request.revision <= 0) {
    throw new TypeError('A native save revision must be a positive safe integer.');
  }
  return Object.freeze({
    path: normalizeDocumentPath(request.path),
    baseToken: Object.freeze({ ...request.baseToken }),
    revision: request.revision,
    source: request.source,
    beforeWrite: request.beforeWrite,
    ...(request.beforePrepare === undefined ? {} : { beforePrepare: request.beforePrepare }),
    ...(request.overwrite === undefined
      ? {}
      : { overwrite: Object.freeze({ ...request.overwrite }) }),
  });
}

function requirePreparation(
  prepared: PreparedNativeSave,
  request: NativeDocumentSaveRequest,
): void {
  if (prepared.revision !== request.revision) {
    throw new TypeError('The native PDF snapshot belongs to another revision.');
  }
  if (!tokensEqual(prepared.baseToken, request.baseToken)) {
    throw new TypeError('The native PDF snapshot belongs to another base PDF.');
  }
}

export function tokensEqual(left: BaseToken, right: BaseToken): boolean {
  return (
    left.sha256 === right.sha256 && left.byteSize === right.byteSize && left.mtime === right.mtime
  );
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException('Saving PDF annotations was cancelled.', 'AbortError');
}
