import type { TFile, Vault } from 'obsidian';
import type {
  BaseToken,
  NativePdfWriteBoundary,
  NativeSaveRecoveryFailure,
  PdfReopenVerifier,
  PdfWriteRequest,
  VerifiedPdfWrite,
  WriteCapability,
} from '../document-core/save-coordinator.js';
import {
  NativeSaveRecoveryError,
  SaveConflictError,
  hasRecoveryPreimage,
  tokensEqual,
} from '../document-core/save-coordinator.js';
import { beginReaderTimedOperation } from '../reader-performance.js';

type BinaryVault = Pick<Vault, 'getFileByPath' | 'readBinary' | 'modifyBinary'>;

interface FileRevision {
  readonly bytes: Uint8Array;
  readonly token: BaseToken;
}

interface SealedWrite extends PdfWriteRequest {
  readonly preparedToken: BaseToken;
  readonly output: Uint8Array<ArrayBuffer> | null;
}

type SaveFailureStage =
  'pre-read' | 'pre-write' | 'write' | 'post-write' | 'readback' | 'parser-reopen';

interface WriteFailure {
  stage: SaveFailureStage;
  cause: unknown;
  observed?: BaseToken;
  corruption?: BaseToken | undefined;
}

interface SaveRecoveryAuthority {
  readonly preimage: Uint8Array | null;
  readonly preparedBytes: Uint8Array;
  readonly preparedToken?: BaseToken | undefined;
}

const MISSING_RECOVERY_COPY = 'No last verified PDF copy is available for recovery.';
const recoveryAuthority = new WeakMap<NativeSaveRecoveryFailure, SaveRecoveryAuthority>();
const recoveryResult = new WeakMap<SaveVerificationError, SaveRecoveryResult>();

interface SaveRecoveryResult {
  restored: boolean;
  restoreCause: unknown;
  restoredToken: BaseToken | null;
}

export class SaveVerificationError extends NativeSaveRecoveryError {
  readonly path: string;
  readonly stage: SaveFailureStage;
  readonly cause?: unknown;

  constructor(details: {
    readonly path: string;
    readonly stage: SaveFailureStage;
    readonly preimage?: Uint8Array | null;
    readonly preparedBytes: Uint8Array;
    readonly preparedToken?: BaseToken | undefined;
    readonly cause?: unknown;
    readonly restored?: boolean;
    readonly restoreCause?: unknown;
    readonly restoredToken?: BaseToken | null;
  }) {
    super(`Could not verify the PDF annotation save during ${details.stage}: ${details.path}`);
    this.name = new.target.name;
    this.path = details.path;
    this.stage = details.stage;
    this.cause = details.cause;
    recoveryAuthority.set(this, {
      preimage: details.preimage == null ? null : Uint8Array.from(details.preimage),
      preparedBytes:
        details.preparedBytes.byteLength === 0
          ? new Uint8Array()
          : Uint8Array.from(details.preparedBytes),
      preparedToken:
        details.preparedToken === undefined
          ? undefined
          : Object.freeze({ ...details.preparedToken }),
    });
    recoveryResult.set(this, {
      restored: details.restored ?? false,
      restoreCause: details.restoreCause,
      restoredToken:
        details.restoredToken == null ? null : Object.freeze({ ...details.restoredToken }),
    });
  }

  get hasPreimage(): boolean {
    return authorityFor(this).preimage !== null;
  }

  get preimage(): Uint8Array | null {
    const preimage = authorityFor(this).preimage;
    return preimage === null ? null : Uint8Array.from(preimage);
  }

  get preparedBytes(): Uint8Array {
    return Uint8Array.from(authorityFor(this).preparedBytes);
  }

  get restored(): boolean {
    return resultFor(this).restored;
  }

  get restoreCause(): unknown {
    return resultFor(this).restoreCause;
  }

  get restoredToken(): BaseToken | null {
    const token = resultFor(this).restoredToken;
    return token === null ? null : Object.freeze({ ...token });
  }
}

function saveFailure(
  request: PdfWriteRequest,
  stage: SaveFailureStage,
  preimage: Uint8Array | null,
  cause: unknown,
): SaveVerificationError {
  return new SaveVerificationError({
    path: request.path,
    stage,
    preimage,
    preparedBytes: request.bytes,
    preparedToken: request.binary?.token,
    cause,
  });
}

function privateOutput({ bytes, binary }: PdfWriteRequest): Uint8Array<ArrayBuffer> {
  const { buffer } = bytes;
  // A fresh comic snapshot may be hundreds of MiB. Its adapter adopts only the readback.
  if (
    binary?.transferOwnership === true &&
    typeof structuredClone === 'function' &&
    buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === buffer.byteLength
  ) {
    return new Uint8Array(structuredClone(buffer, { transfer: [buffer] }));
  }
  return Uint8Array.from(bytes);
}

async function confirmCorruption(
  request: SealedWrite,
  readback: BaseToken,
): Promise<BaseToken | undefined> {
  const { output } = request;
  if (
    request.binary === undefined ||
    output?.byteLength !== readback.byteSize ||
    output.byteLength !== request.preparedToken.byteSize
  )
    return;
  const attempted = await baseTokenFor(output, readback.mtime);
  if (contentTokensEqual(attempted, readback)) return readback;
  return undefined;
}

async function failureBytes(request: SealedWrite, preimage: Uint8Array): Promise<Uint8Array> {
  const { output, bytes, preparedToken } = request;
  if (output === null) return preimage;
  if (output.byteLength !== preparedToken.byteSize || identicalBytes(bytes, output)) return bytes;
  if (bytes.byteLength !== preparedToken.byteSize) return output;
  // The caller and Vault can each change their own buffer. Resolve disagreements on failure only.
  try {
    if (contentTokensEqual(preparedToken, await baseTokenFor(output, preparedToken.mtime)))
      return output;
  } catch {
    // Keep the original failure and the caller's preparation if hashing is unavailable.
  }
  return bytes;
}

export class BinaryWriteBoundary implements NativePdfWriteBoundary {
  readonly capability: WriteCapability = 'best-effort-verified';

  constructor(private readonly vault: BinaryVault) {}

  async write(request: PdfWriteRequest): Promise<VerifiedPdfWrite> {
    throwIfAborted(request.signal);
    const file = this.requireFile(request.path);
    const { mtime } = file.stat;
    const { bytes: preimage, token } = await this.readPreimage(file, request);
    const sealed = await this.sealWrite(request, preimage, mtime, token);
    request.beforeWrite?.();
    this.checkFile(file, request.path, request.expected);
    throwIfAborted(request.signal);
    await this.writePrepared(file, sealed, preimage);
    const verified = await this.readAndVerifyBytes(file, sealed, preimage);
    await this.verifyParser(file, sealed, preimage, verified);
    return Object.freeze({ token: Object.freeze(verified.token) });
  }

  private checkFile(file: TFile, path: string, token: BaseToken): void {
    if (
      file.path !== path ||
      this.vault.getFileByPath(path) !== file ||
      file.stat.mtime !== token.mtime ||
      file.stat.size !== token.byteSize
    )
      throw new SaveConflictError(path, token, {
        ...token,
        mtime: file.stat.mtime,
        byteSize: file.stat.size,
      });
  }

  private async readRevision(file: TFile, path: string): Promise<FileRevision> {
    const { mtime } = file.stat;
    const bytes = new Uint8Array(await this.vault.readBinary(file));
    const token = await baseTokenFor(bytes, mtime);
    this.checkFile(file, path, token);
    return { bytes, token };
  }

  protected permitsRecoveryOverwrite(_path: string): boolean {
    return false;
  }

  private async recoveryToken(failure: NativeSaveRecoveryFailure, file: TFile): Promise<BaseToken> {
    const { bytes: current, token: actual } = await this.readRevision(file, failure.path);
    if (this.permitsRecoveryOverwrite(failure.path)) return actual;
    const authority = recoveryAuthority.get(failure);
    const sealed = authority?.preparedToken;
    if (sealed !== undefined) {
      if (!contentTokensEqual(sealed, actual))
        throw new SaveConflictError(failure.path, sealed, actual);
    } else {
      const attempted = authority?.preparedBytes ?? failure.preparedBytes;
      if (!identicalBytes(current, attempted))
        throw new SaveConflictError(
          failure.path,
          await baseTokenFor(attempted, actual.mtime),
          actual,
        );
    }
    return actual;
  }

  async inspectRecovery(
    failure: NativeSaveRecoveryFailure,
    signal: AbortSignal,
  ): Promise<BaseToken> {
    throwIfAborted(signal);
    if (!hasRecoveryPreimage(failure)) {
      throw new TypeError(MISSING_RECOVERY_COPY);
    }
    const file = this.requireFile(failure.path);
    const token = await this.recoveryToken(failure, file);
    this.checkFile(file, failure.path, token);
    return token;
  }

  async recover(
    failure: NativeSaveRecoveryFailure,
    acknowledgedCurrent: BaseToken,
    verifyPdf: PdfReopenVerifier,
    signal: AbortSignal,
  ): Promise<BaseToken> {
    throwIfAborted(signal);
    const preimage = this.requireRecoverable(failure);
    const file = this.requireFile(failure.path);
    const actualCurrent = await this.recoveryToken(failure, file);
    if (!tokensEqual(actualCurrent, acknowledgedCurrent)) {
      throw new SaveConflictError(failure.path, acknowledgedCurrent, actualCurrent);
    }
    const expected = await baseTokenFor(preimage, actualCurrent.mtime);
    this.checkFile(file, failure.path, actualCurrent);
    throwIfAborted(signal);
    return this.restore(file, failure, { bytes: preimage, token: expected }, verifyPdf);
  }

  private async restore(
    file: TFile,
    failure: NativeSaveRecoveryFailure,
    { bytes: preimage, token: expected }: FileRevision,
    verifyPdf: PdfReopenVerifier,
  ): Promise<BaseToken> {
    await this.vault.modifyBinary(file, Uint8Array.from(preimage).buffer);
    const { bytes: readback, token: actual } = await this.readRevision(file, failure.path);
    if (!contentTokensEqual(expected, actual)) {
      throw new SaveVerificationError({
        path: failure.path,
        stage: 'readback',
        preimage,
        preparedBytes: failure.preparedBytes,
        preparedToken: recoveryAuthority.get(failure)?.preparedToken,
        cause: new Error('The restored PDF differs from the last verified copy.'),
      });
    }
    await verifyPdf(readback, new AbortController().signal);
    this.checkFile(file, failure.path, actual);
    return actual;
  }

  private requireRecoverable(failure: NativeSaveRecoveryFailure): Uint8Array {
    const preimage = failure.preimage;
    if (preimage === null) {
      throw new TypeError(MISSING_RECOVERY_COPY);
    }
    return preimage;
  }

  private async readPreimage(
    file: TFile,
    request: PdfWriteRequest,
  ): Promise<{ bytes: Uint8Array; token?: BaseToken }> {
    try {
      if (request.binary !== undefined)
        return await request.binary.read(this.vault, file, request.signal);
      return { bytes: new Uint8Array(await this.vault.readBinary(file)) };
    } catch (cause) {
      throw saveFailure(request, 'pre-read', null, cause);
    }
  }

  private async sealWrite(
    request: PdfWriteRequest,
    preimage: Uint8Array,
    mtime: number,
    token?: BaseToken,
  ): Promise<SealedWrite> {
    try {
      const before = token ?? (await baseTokenFor(preimage, mtime));
      if (!tokensEqual(before, request.expected))
        throw new SaveConflictError(request.path, request.expected, before);
      throwIfAborted(request.signal);
      // PDF.js can mark unchanged output dirty. Reopen it without waking sync clients.
      const unchanged =
        request.binary === undefined
          ? identicalBytes(preimage, request.bytes)
          : contentTokensEqual(before, request.binary.token);
      if (unchanged) return { ...request, preparedToken: before, output: null };
      const output = privateOutput(request);
      const preparedToken = request.binary?.token ?? (await baseTokenFor(output, mtime));
      throwIfAborted(request.signal);
      return { ...request, preparedToken, output };
    } catch (cause) {
      if (cause instanceof SaveConflictError) throw cause;
      throw saveFailure(request, 'pre-write', preimage, cause);
    }
  }

  private async writePrepared(
    file: TFile,
    request: SealedWrite,
    preimage: Uint8Array,
  ): Promise<void> {
    if (request.output === null) return;
    const finishWrite = beginReaderTimedOperation('annotation-write');
    try {
      await this.vault.modifyBinary(file, request.output.buffer);
    } catch (cause) {
      await this.failAfterPossibleMutation(file, request, preimage, { stage: 'write', cause });
    } finally {
      finishWrite();
    }
  }

  private async readAndVerifyBytes(
    file: TFile,
    request: SealedWrite,
    preimage: Uint8Array,
  ): Promise<FileRevision> {
    let saved: FileRevision;
    let corruption: BaseToken | undefined;
    try {
      if (request.binary === undefined) saved = await this.readRevision(file, request.path);
      else {
        saved = await request.binary.read(this.vault, file, new AbortController().signal);
        this.checkFile(file, request.path, saved.token);
      }
      if (contentTokensEqual(request.preparedToken, saved.token)) return saved;
      // A damaged vault input can authorize recovery, never a successful commit.
      corruption = await confirmCorruption(request, saved.token);
    } catch (cause) {
      return this.failAfterPossibleMutation(file, request, preimage, { stage: 'readback', cause });
    }
    return this.failAfterPossibleMutation(file, request, preimage, {
      stage: corruption === undefined ? 'readback' : 'parser-reopen',
      cause: new Error('The bytes read back from the vault differ from the prepared PDF.'),
      observed: saved.token,
      corruption,
    });
  }

  private async verifyParser(
    file: TFile,
    request: SealedWrite,
    preimage: Uint8Array,
    verified: FileRevision,
  ): Promise<void> {
    try {
      if (request.binary !== undefined) await request.binary.reopen(verified.bytes);
      else await request.verifyPdf(verified.bytes, new AbortController().signal);
      this.checkFile(file, request.path, verified.token);
    } catch (cause) {
      await this.failAfterPossibleMutation(file, request, preimage, {
        stage: 'parser-reopen',
        cause,
        observed: verified.token,
      });
    }
  }

  private async failAfterPossibleMutation(
    file: TFile,
    request: SealedWrite,
    preimage: Uint8Array,
    { stage, cause, observed, corruption }: WriteFailure,
  ): Promise<never> {
    const failure = new SaveVerificationError({
      path: request.path,
      stage,
      cause,
      preimage,
      preparedBytes: await failureBytes(request, preimage),
      preparedToken: corruption ?? request.preparedToken,
    });
    const recoverySignal = new AbortController().signal;
    const authority = authorityFor(failure);
    let restoredToken: BaseToken;
    try {
      if (authority.preimage === null)
        throw new Error('No PDF preimage is available for recovery.');
      if (failure.cause instanceof SaveConflictError) throw failure.cause;
      if (observed !== undefined) this.checkFile(file, request.path, observed);
      const { bytes: current, token: currentToken } = await this.readRevision(file, failure.path);
      const preimageToken = await baseTokenFor(authority.preimage, currentToken.mtime);
      if (contentTokensEqual(currentToken, preimageToken)) {
        await request.verifyPdf(current, recoverySignal);
        this.checkFile(file, request.path, currentToken);
        restoredToken = currentToken;
      } else {
        const attemptedToken = authority.preparedToken ?? request.preparedToken;
        if (!contentTokensEqual(currentToken, attemptedToken)) {
          throw new SaveConflictError(failure.path, attemptedToken, currentToken);
        }
        this.checkFile(file, request.path, currentToken);
        restoredToken = await this.restore(
          file,
          failure,
          { bytes: authority.preimage, token: preimageToken },
          request.verifyPdf,
        );
      }
    } catch (restoreCause) {
      throw reconciled(failure, false, restoreCause);
    }
    throw reconciled(failure, true, undefined, restoredToken);
  }

  private requireFile(path: string): TFile {
    const file = this.vault.getFileByPath(path);
    if (file === null) throw new Error(`The PDF no longer exists in the vault: ${path}`);
    return file;
  }
}

function authorityFor(failure: SaveVerificationError): SaveRecoveryAuthority {
  const authority = recoveryAuthority.get(failure);
  if (authority === undefined) throw new TypeError('PDF recovery authority is unavailable.');
  return authority;
}

function resultFor(failure: SaveVerificationError): SaveRecoveryResult {
  const result = recoveryResult.get(failure);
  if (result === undefined) throw new TypeError('PDF recovery result is unavailable.');
  return result;
}

function reconciled(
  failure: SaveVerificationError,
  restored: boolean,
  restoreCause?: unknown,
  restoredToken: BaseToken | null = null,
): SaveVerificationError {
  const result = resultFor(failure);
  result.restored = restored;
  result.restoreCause = restoreCause;
  result.restoredToken = restoredToken;
  return failure;
}

export function identicalBytes(first: Uint8Array, second: Uint8Array): boolean {
  if (first.byteLength !== second.byteLength) return false;
  for (let i = 0; i < first.byteLength; i++) if (first[i] !== second[i]) return false;
  return true;
}

function contentTokensEqual(left: BaseToken, right: BaseToken): boolean {
  return left.sha256 === right.sha256 && left.byteSize === right.byteSize;
}

export async function baseTokenFor(bytes: Uint8Array, mtime: number): Promise<BaseToken> {
  // PDF.js can transfer the buffer to its worker while the digest is pending.
  const byteSize = bytes.byteLength;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', digestInput(bytes)));
  const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return Object.freeze({ sha256, byteSize, mtime });
}

function digestInput(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : exactArrayBuffer(bytes);
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  )
    return bytes.buffer;
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException('Saving PDF annotations was cancelled.', 'AbortError');
}
