import type { TFile, Vault } from 'obsidian';
import type { DocumentAdapter, DocumentSession } from '../../document-core/document.js';
import {
  publicationPreview,
  type PublicationPreview,
} from '../../document-core/publication-preview.js';
import { readOnlyText } from '../txt/viewport.js';
import { readDocx } from './docx.js';

export interface WordSource {
  read(start: number, length: number): Promise<{ text: string; start: number; total: number }>;
}

interface WindowedWord extends WordSource {
  kind: 'word';
}

function validWindow(start: number, length: number): boolean {
  return (
    Number.isSafeInteger(start) &&
    start >= 0 &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    length <= 32768
  );
}

function windowed(source: WordSource, signal: AbortSignal): WindowedWord {
  return {
    kind: 'word',
    async read(start, length) {
      signal.throwIfAborted();
      if (!validWindow(start, length)) throw new RangeError('Invalid Word preview window.');
      const result = await source.read(start, length);
      signal.throwIfAborted();
      // A boundary inside a surrogate pair moves back to the leading code unit.
      const aligned =
        start > 0 && result.start === start - 1 && (result.text.codePointAt(0) ?? 0) > 0xffff;
      if (
        (result.start !== start && !aligned) ||
        result.text.length > length ||
        !Number.isSafeInteger(result.total) ||
        result.start + result.text.length > result.total
      )
        throw new Error('Word preview changed.');
      return result;
    },
  };
}

interface CachedText {
  file: TFile;
  path: string;
  mtime: number;
  size: number;
  text: string;
}

export class WordPreviews implements DocumentAdapter {
  readonly id = 'docx';
  private recent: CachedText | undefined;
  constructor(private readonly vault: Pick<Vault, 'readBinary'>) {}

  supports(file: TFile): boolean {
    return file.extension.toLowerCase() === this.id;
  }

  canOpen(file: TFile): boolean {
    const saved = this.recent;
    return (
      saved?.file === file &&
      saved.path === file.path &&
      saved.mtime === file.stat.mtime &&
      saved.size === file.stat.size
    );
  }

  private async document(file: TFile, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (this.recent !== undefined && this.canOpen(file)) return this.recent.text;
    const { mtime, size } = file.stat;
    const path = file.path;
    if (size > 64 * 1024 * 1024) throw new Error('Word file too large for local preview.');
    const bytes = await this.vault.readBinary(file);
    signal.throwIfAborted();
    if (file.path !== path || file.stat.mtime !== mtime || file.stat.size !== size)
      throw new Error('Word document changed while opening.');
    const text = readDocx(new Uint8Array(bytes));
    this.recent = { file, path, mtime, size, text };
    return text;
  }

  async open(file: TFile, signal: AbortSignal): Promise<DocumentSession> {
    const text = await this.document(file, signal);
    return {
      descriptor: {
        get path() {
          return file.path;
        },
        get name() {
          return file.name;
        },
        fingerprint: [file.stat.mtime, file.stat.size].join('-'),
        pageCount: 0,
      },
      capabilities: new Set(['reflow', 'text-selection', 'zoom', 'reading-colors']),
      createViewport: async () => readOnlyText(text),
      close: async () => {},
    };
  }

  async preview(
    file: TFile,
    signal: AbortSignal,
    source?: WordSource,
  ): Promise<WindowedWord | PublicationPreview> {
    if (this.supports(file)) {
      try {
        const text = await this.document(file, signal);
        return publicationPreview(
          { kind: 'word', initialSection: 0, sections: ['body'] },
          async () => text,
          signal,
        );
      } catch (cause) {
        signal.throwIfAborted();
        if (source === undefined) throw cause;
      }
    }
    if (source === undefined) throw new Error('This Word document needs an indexed text source.');
    return windowed(source, signal);
  }
}
