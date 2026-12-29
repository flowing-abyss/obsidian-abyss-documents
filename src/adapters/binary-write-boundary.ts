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
import { SaveConflictError, tokensEqual } from '../document-core/save-coordinator.js';
import { beginReaderTimedOperation } from '../reader-performance.js';

type BinaryVault = Pick<Vault, 'getFileByPath' | 'readBinary' | 'modifyBinary'>;

type SaveFailureStage =
  'pre-read' | 'pre-write' | 'write' | 'post-write' | 'readback' | 'parser-reopen';

interface SaveRecoveryAuthority {
  readonly preimage: Uint8Array | null;
  readonly preparedBytes: Uint8Array;
  readonly preparedToken?: BaseToken | undefined;
}

const recoveryAuthority = new WeakMap<NativeSaveRecoveryFailure, SaveRecoveryAuthority>();
const recoveryResult = new WeakMap<SaveVerificationError, SaveRecoveryResult>();

interface SaveRecoveryResult {
  restored: boolean;
  restoreCause: unknown;
  restoredToken: BaseToken | null;
}

export class SaveVerificationError extends Error {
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

async function confirmCorruption(
  request: PdfWriteRequest,
  readback: BaseToken,
): Promise<BaseToken | undefined> {
  if (request.binary === undefined || contentTokensEqual(request.expected, request.binary.token))
    return;
  const attempted = await baseTokenFor(request.bytes, readback.mtime);
  if (contentTokensEqual(attempted, readback)) return readback;
  return undefined;
}

function readbackFailure(
  request: PdfWriteRequest,
  preimage: Uint8Array,
  confirmedCorruption: BaseToken | undefined,
): SaveVerificationError {
  // Only an acknowledged write with matching damaged input and readback
  // can replace the sealed candidate for both automatic and manual recovery.
  return new SaveVerificationError({
    path: request.path,
    stage: confirmedCorruption === undefined ? 'readback' : 'parser-reopen',
    preimage,
    preparedBytes: request.bytes,
    preparedToken: confirmedCorruption ?? request.binary?.token,
    cause: new Error('The bytes read back from the vault differ from the prepared PDF.'),
  });
}

export class BinaryWriteBoundary implements NativePdfWriteBoundary {
  readonly capability: WriteCapability = 'best-effort-verified';

  constructor(private readonly vault: BinaryVault) {}

  async write(request: PdfWriteRequest): Promise<VerifiedPdfWrite> {
    throwIfAborted(request.signal);
    const file = this.requireFile(request.path);
    const { bytes: preimage, token } = await this.readPreimage(file, request);
    await this.assertMayWrite(file, request, preimage, token);
    request.beforeWrite?.();
    // Materializing a stored annotation may mark PDF.js storage dirty even
    // when saveDocument returns the original bytes. Keep all verification
    // steps, but avoid modifying the file's timestamp or waking sync clients.
    if (request.binary !== undefined) {
      this.checkFile(file, request, request.expected);
      throwIfAborted(request.signal);
      if (!contentTokensEqual(request.expected, request.binary.token))
        await this.writePrepared(file, request, preimage);
    } else if (!identicalBytes(preimage, request.bytes))
      await this.writePrepared(file, request, preimage);
    const verified = await this.readAndVerifyBytes(file, request, preimage);
    await this.verifyParser(file, request, preimage, verified);
    return Object.freeze({ token: Object.freeze(verified.token) });
  }

  private checkFile(file: TFile, request: PdfWriteRequest, token?: BaseToken): void {
    if (request.binary === undefined) return;
    if (
      file.path !== request.path ||
      this.vault.getFileByPath(request.path) !== file ||
      (token !== undefined &&
        (file.stat.mtime !== token.mtime || file.stat.size !== token.byteSize))
    )
      throw new SaveConflictError(request.path, token ?? request.expected, {
        ...(token ?? request.expected),
        mtime: file.stat.mtime,
        byteSize: file.stat.size,
      });
  }

  protected permitsRecoveryOverwrite(_path: string): boolean {
    return false;
  }
  private async recoveryToken(
    failure: NativeSaveRecoveryFailure,
    current: Uint8Array,
    mtime: number,
  ): Promise<BaseToken> {
    const actual = await baseTokenFor(current, mtime);
    if (this.permitsRecoveryOverwrite(failure.path)) return actual;
    const sealed = recoveryAuthority.get(failure)?.preparedToken;
    if (sealed !== undefined) {
      if (!contentTokensEqual(sealed, actual))
        throw new SaveConflictError(failure.path, sealed, actual);
    } else {
      const attempted = failure.preparedBytes;
      if (!identicalBytes(current, attempted))
        throw new SaveConflictError(failure.path, await baseTokenFor(attempted, mtime), actual);
    }
    return actual;
  }

  async inspectRecovery(
    failure: NativeSaveRecoveryFailure,
    signal: AbortSignal,
  ): Promise<BaseToken> {
    throwIfAborted(signal);
    this.requireRecoverable(failure);
    const file = this.requireFile(failure.path);
    const current = new Uint8Array(await this.vault.readBinary(file));
    return this.recoveryToken(failure, current, file.stat.mtime);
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
    const current = new Uint8Array(await this.vault.readBinary(file));
    const actualCurrent = await this.recoveryToken(failure, current, file.stat.mtime);
    if (!tokensEqual(actualCurrent, acknowledgedCurrent)) {
      throw new SaveConflictError(failure.path, acknowledgedCurrent, actualCurrent);
    }
    throwIfAborted(signal);
    await this.vault.modifyBinary(file, restoreBuffer(preimage, failure));
    const readback = new Uint8Array(await this.vault.readBinary(file));
    const expected = await baseTokenFor(preimage, file.stat.mtime);
    const actual = await baseTokenFor(readback, file.stat.mtime);
    if (!contentTokensEqual(expected, actual)) {
      throw new SaveVerificationError({
        path: failure.path,
        stage: 'readback',
        preimage,
        preparedBytes: failure.preparedBytes,
        preparedToken: recoveryAuthority.get(failure)?.preparedToken,
        cause: new Error('The explicitly restored PDF differs from the last verified copy.'),
      });
    }
    await verifyPdf(readback, new AbortController().signal);
    return actual;
  }

  private requireRecoverable(failure: NativeSaveRecoveryFailure): Uint8Array {
    if (failure.preimage === null) {
      throw new TypeError('No last verified PDF copy is available for recovery.');
    }
    return failure.preimage;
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

  private async assertMayWrite(
    file: TFile,
    request: PdfWriteRequest,
    preimage: Uint8Array,
    token?: BaseToken,
  ): Promise<void> {
    let before: BaseToken;
    try {
      before = token ?? (await baseTokenFor(preimage, file.stat.mtime));
    } catch (cause) {
      throw saveFailure(request, 'pre-write', preimage, cause);
    }
    if (!request.overwrite && !tokensEqual(before, request.expected)) {
      throw new SaveConflictError(request.path, request.expected, before);
    }
    if (!request.overwrite && file.stat.mtime !== request.expected.mtime) {
      throw new SaveConflictError(request.path, request.expected, {
        ...before,
        mtime: file.stat.mtime,
      });
    }
    try {
      throwIfAborted(request.signal);
    } catch (cause) {
      throw saveFailure(request, 'pre-write', preimage, cause);
    }
  }

  private async writePrepared(
    file: TFile,
    request: PdfWriteRequest,
    preimage: Uint8Array,
  ): Promise<void> {
    const finishWrite = beginReaderTimedOperation('annotation-write');
    try {
      await this.vault.modifyBinary(file, exactArrayBuffer(request.bytes));
    } catch (cause) {
      await this.failAfterPossibleMutation(
        file,
        request,
        saveFailure(request, 'write', preimage, cause),
      );
    } finally {
      finishWrite();
    }
  }

  private async readback(
    file: TFile,
    request: PdfWriteRequest,
  ): Promise<{ bytes: Uint8Array; token?: BaseToken }> {
    if (request.binary !== undefined)
      return request.binary.read(this.vault, file, new AbortController().signal);
    return { bytes: new Uint8Array(await this.vault.readBinary(file)) };
  }

  private async readAndVerifyBytes(
    file: TFile,
    request: PdfWriteRequest,
    preimage: Uint8Array,
  ): Promise<{ readonly readback: Uint8Array; readonly token: BaseToken }> {
    let readback: Uint8Array;
    let token: BaseToken | undefined;
    try {
      const saved = await this.readback(file, request);
      readback = saved.bytes;
      token = saved.token;
    } catch (cause) {
      await this.failAfterPossibleMutation(
        file,
        request,
        saveFailure(request, 'readback', preimage, cause),
      );
      throw new Error('Unreachable PDF readback recovery path.');
    }
    let expectedWritten: BaseToken;
    let actualWritten: BaseToken;
    let corruption: BaseToken | undefined;
    try {
      expectedWritten =
        request.binary?.token ?? (await baseTokenFor(request.bytes, file.stat.mtime));
      actualWritten = token ?? (await baseTokenFor(readback, file.stat.mtime));
      // Classify a vault-mutated buffer just as the independent parser would.
      // Its digest must never authorize the commit.
      if (!contentTokensEqual(expectedWritten, actualWritten))
        corruption = await confirmCorruption(request, actualWritten);
    } catch (cause) {
      await this.failAfterPossibleMutation(
        file,
        request,
        saveFailure(request, 'readback', preimage, cause),
      );
      throw new Error('Unreachable PDF token recovery path.');
    }
    if (!contentTokensEqual(expectedWritten, actualWritten)) {
      await this.failAfterPossibleMutation(
        file,
        request,
        readbackFailure(request, preimage, corruption),
      );
    }
    return { readback, token: actualWritten };
  }

  private async verifyParser(
    file: TFile,
    request: PdfWriteRequest,
    preimage: Uint8Array,
    verified: { readonly readback: Uint8Array; readonly token: BaseToken },
  ): Promise<void> {
    try {
      if (request.binary !== undefined) {
        await request.binary.reopen(verified.readback);
        this.checkFile(file, request, verified.token);
      } else await request.verifyPdf(verified.readback, new AbortController().signal);
    } catch (cause) {
      await this.failAfterPossibleMutation(
        file,
        request,
        saveFailure(request, 'parser-reopen', preimage, cause),
      );
    }
  }

  private async failAfterPossibleMutation(
    file: TFile,
    request: PdfWriteRequest,
    failure: SaveVerificationError,
  ): Promise<never> {
    const recoverySignal = new AbortController().signal;
    const authority = authorityFor(failure);
    let restoredToken: BaseToken | null = null;
    try {
      if (authority.preimage === null)
        throw new Error('No PDF preimage is available for recovery.');
      this.checkFile(file, request);
      const current = new Uint8Array(await this.vault.readBinary(file));
      const currentToken = await baseTokenFor(current, file.stat.mtime);
      const preimageToken = await baseTokenFor(authority.preimage, file.stat.mtime);
      if (contentTokensEqual(currentToken, preimageToken)) {
        await request.verifyPdf(current, recoverySignal);
        throw new RestoredPreimage(currentToken);
      }
      const attemptedToken =
        authority.preparedToken ?? (await baseTokenFor(request.bytes, file.stat.mtime));
      if (!contentTokensEqual(currentToken, attemptedToken)) {
        throw new SaveConflictError(failure.path, attemptedToken, currentToken);
      }
      this.checkFile(file, request, currentToken);
      await this.vault.modifyBinary(file, restoreBuffer(authority.preimage, failure));
      const readback = new Uint8Array(await this.vault.readBinary(file));
      const expected = await baseTokenFor(authority.preimage, file.stat.mtime);
      const actual = await baseTokenFor(readback, file.stat.mtime);
      if (expected.sha256 !== actual.sha256 || expected.byteSize !== actual.byteSize) {
        throw new Error('The restored PDF preimage did not match readback.');
      }
      await request.verifyPdf(readback, recoverySignal);
      restoredToken = actual;
    } catch (restoreCause) {
      if (restoreCause instanceof RestoredPreimage) {
        throw reconciled(failure, true, undefined, restoreCause.token);
      }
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

class RestoredPreimage extends Error {
  constructor(readonly token: BaseToken) {
    super();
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

function restoreBuffer(preimage: Uint8Array, failure: NativeSaveRecoveryFailure): ArrayBuffer {
  return recoveryAuthority.get(failure)?.preparedToken === undefined
    ? exactArrayBuffer(preimage)
    : Uint8Array.from(preimage).buffer;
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
