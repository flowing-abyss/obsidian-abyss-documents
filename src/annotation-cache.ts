import type { DocumentAnnotation } from './document-core/annotations.js';

const MAX_DOCUMENTS = 8;
const MAX_SNAPSHOT_LENGTH = 2 * 1024 * 1024;

interface AnnotationCacheWrite {
  readonly documentPath: string;
  readonly fingerprint: string;
  readonly annotations: readonly DocumentAnnotation[];
}

interface Entry {
  readonly generation: number;
  snapshot?: { readonly fingerprint: string; readonly rows: readonly string[] };
}

export class StaleAnnotationCacheReadError extends Error {
  override readonly name = 'AbortError';

  constructor() {
    super('The annotation cache changed while it was being read.');
  }
}

export class AnnotationCache {
  private readonly entries = new Map<string, Entry>();
  private nextGeneration = 0;

  generation(documentPath: string): number {
    const entry = this.entries.get(documentPath) ?? { generation: ++this.nextGeneration };
    this.entries.delete(documentPath);
    this.entries.set(documentPath, entry);
    if (this.entries.size > MAX_DOCUMENTS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return entry.generation;
  }

  async read(
    documentPath: string,
    fingerprint: string,
    generation = this.generation(documentPath),
  ): Promise<readonly DocumentAnnotation[] | null> {
    const entry = this.entries.get(documentPath);
    if (entry?.generation !== generation) throw new StaleAnnotationCacheReadError();
    const snapshot = entry.snapshot;
    if (snapshot?.fingerprint !== fingerprint) return null;
    return snapshot.rows.map((row) => JSON.parse(row) as DocumentAnnotation);
  }

  async write(
    value: AnnotationCacheWrite,
    generation = this.generation(value.documentPath),
  ): Promise<boolean> {
    const entry = this.entries.get(value.documentPath);
    if (entry?.generation !== generation) return false;
    // Stop at the budget without serializing the rest of a large PDF.
    const rows: string[] = [];
    let remaining = MAX_SNAPSHOT_LENGTH;
    for (const annotation of value.annotations) {
      const row = serializeAnnotation(annotation);
      remaining -= row.length;
      if (remaining < 0) return false;
      rows.push(row);
    }
    entry.snapshot = { fingerprint: value.fingerprint, rows };
    return true;
  }

  async invalidate(documentPath: string): Promise<void> {
    this.entries.delete(documentPath);
  }
}

function serializeAnnotation(annotation: DocumentAnnotation): string {
  return JSON.stringify({
    identity: annotation.identity,
    type: annotation.type,
    ...(annotation.externalType === undefined ? {} : { externalType: annotation.externalType }),
    anchor: annotation.anchor,
    color: annotation.color,
    selectedText: annotation.selectedText,
    author: annotation.author,
    createdAt: annotation.createdAt,
    modifiedAt: annotation.modifiedAt,
    comment: annotation.comment,
    tags: annotation.tags,
    links: annotation.links,
    capabilities: annotation.capabilities,
  } satisfies DocumentAnnotation);
}
