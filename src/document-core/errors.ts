import type { TFile } from 'obsidian';

export class DocumentOpenError extends Error {
  constructor(
    readonly path: string,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export interface DocumentImportResult {
  file: TFile;
  trashOriginal(signal: AbortSignal): Promise<void>;
}

export type DocumentImportProgress =
  | { stage: 'reading' | 'verifying' | 'saving' | 'opening' }
  | { stage: 'converting'; processed: number; total: number };

export class DocumentImportOffer extends DocumentOpenError {
  readonly description: string;

  constructor(
    path: string,
    readonly destination: string,
    text: { title: string; description: string },
    readonly run: (
      signal: AbortSignal,
      owner?: Window,
      onProgress?: (progress: DocumentImportProgress) => void,
    ) => Promise<DocumentImportResult>,
  ) {
    super(path, text.title);
    this.description = text.description;
  }
}

export class DocumentImportError extends Error {
  constructor(
    message: string,
    readonly creationStarted: boolean,
    readonly cause: unknown,
  ) {
    super(message);
  }
}

export class DocumentCancelledError extends DocumentOpenError {}

export class DocumentPasswordError extends DocumentOpenError {}

export class InvalidDocumentError extends DocumentOpenError {}

export type DocumentOperation =
  'list-annotations' | 'apply-mutation' | 'serialize' | 'write' | 'verify';

export class DocumentOperationCancelledError extends Error {
  constructor(
    readonly operation: DocumentOperation,
    readonly path: string,
    readonly cause?: unknown,
  ) {
    super(`${operation.replaceAll('-', ' ')} was cancelled for ${path}.`);
    this.name = new.target.name;
  }
}

export class StaleGenerationError extends Error {
  constructor(
    readonly captureId: number,
    readonly generation: number,
  ) {
    super(`Capture ${captureId} for generation ${generation} is no longer active.`);
    this.name = new.target.name;
  }
}

export class LedgerTransitionError extends Error {
  constructor(
    readonly state: string,
    readonly action: string,
  ) {
    super(`Cannot ${action} while the mutation ledger is ${state}.`);
    this.name = new.target.name;
  }
}

export class InvalidAnnotationMutationError extends Error {
  constructor(
    readonly mutationKind: string,
    readonly reason: string,
  ) {
    super(`Cannot journal ${mutationKind}: ${reason}`);
    this.name = new.target.name;
  }
}
