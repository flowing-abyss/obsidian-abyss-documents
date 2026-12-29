import type { TFile, Vault } from 'obsidian';
import type { DocumentAdapter, DocumentSession } from '../../document-core/document.js';
import { DocumentOpenError } from '../../document-core/errors.js';
import { baseTokenFor } from '../binary-write-boundary.js';
import { TxtSave } from './save.js';
import { decodeTxt, txtTitle } from './source.js';
import { TxtViewport } from './viewport.js';

interface TxtSession extends DocumentSession {
  createNativeEditableSession(onRevision: (revision: number) => void): TxtSave;
}

export class TxtAdapter implements DocumentAdapter {
  static readonly extension = 'txt';
  readonly id = TxtAdapter.extension;

  constructor(private readonly vault: Pick<Vault, 'readBinary' | 'getFileByPath'>) {}

  static displayName(this: void, file: TFile): string {
    return file.extension.toLowerCase() === TxtAdapter.extension
      ? txtTitle(file.basename)
      : file.basename;
  }

  supports(file: TFile): boolean {
    return file.extension.toLowerCase() === this.id;
  }

  async open(file: TFile, signal: AbortSignal): Promise<TxtSession> {
    signal.throwIfAborted();
    try {
      const { mtime, size } = file.stat;
      const bytes = new Uint8Array(await this.vault.readBinary(file));
      const token = await baseTokenFor(bytes, mtime);
      signal.throwIfAborted();
      if (
        file.stat.mtime !== mtime ||
        bytes.length !== size ||
        file.stat.size !== size ||
        this.vault.getFileByPath(file.path) !== file ||
        !this.supports(file)
      )
        throw new Error('Text file changed while opening.');
      const source = decodeTxt(bytes);
      const save = new TxtSave(this.vault, file, { bytes, token, source });
      return {
        descriptor: {
          get path() {
            return file.path;
          },
          get name() {
            return file.name;
          },
          fingerprint: token.sha256,
          pageCount: 0,
        },
        capabilities: new Set([
          'reflow',
          'text-write',
          'text-search',
          'text-selection',
          'zoom',
          'reading-colors',
        ]),
        annotationCapabilities: { canCopyText: true, readOnlyReason: null },
        createViewport: async () =>
          new TxtViewport(source.text, (snapshot) => {
            save.edit(snapshot);
          }),
        createNativeEditableSession(onRevision) {
          save.onRevision = onRevision;
          return save;
        },
        close: async () => {
          save.destroy();
        },
      };
    } catch (cause) {
      signal.throwIfAborted();
      throw new DocumentOpenError(
        file.path,
        'Could not read the text file. Check that the file is complete and contains plain text.',
        cause,
      );
    }
  }
}
