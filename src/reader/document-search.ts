import { Menu, Notice } from 'obsidian';
import type { SearchHit } from '../document-core/document.js';
import { ownerWindow } from './owner-dom.js';
import type { SearchPanel } from './search-panel.js';

const modes = ['Default', 'Hybrid', 'Semantic', 'Fulltext'] as const;
type Mode = (typeof modes)[number];
type Rows = ReadonlyArray<{ page: number; snippet: string; annotation?: string }>;
interface Batch {
  hits: Rows;
  complete: boolean;
}
interface Request {
  provider: Provider;
  path: string;
  query: string;
  mode: string;
  current: () => boolean;
}
interface Provider {
  readonly signal: AbortSignal;
  reveal?(root: HTMLElement, page: number, snippet: string): void;
  search(path: string, query: string, mode: string): Promise<Rows>;
  searchPage?(path: string, query: string, mode: string, offset: number): Promise<Batch>;
}

async function batch({ provider, path, query, mode }: Request, offset: number): Promise<Batch> {
  if (provider.searchPage !== undefined) return provider.searchPage(path, query, mode, offset);
  const hits = await provider.search(path, query, mode);
  return { hits, complete: hits.length < 20 };
}

function findProvider(root: HTMLElement): Provider | undefined {
  let provider: Provider | undefined;
  const offer = (service: Provider): void => {
    provider = service;
  };
  root.dispatchEvent(
    new (ownerWindow(root).CustomEvent)('hybrid-search:document-v1', {
      bubbles: true,
      detail: offer,
    }),
  );
  return provider;
}

export function revealDocumentHit(root: HTMLElement, page: number, snippet: string): void {
  const provider = findProvider(root);
  if (provider === undefined || provider.signal.aborted) return;
  provider.reveal?.(root, page, snippet);
}

// The provider only exists while its plugin is enabled. No desktop imports
// or persistent settings are required, including in secondary windows.
export class DocumentSearch {
  private mode: Mode = 'Default';
  private generation = 0;
  private timer: number | undefined;
  private provider: Provider | undefined;
  private disposed = false;
  private readonly annotations = new Map<string, string>();
  annotation(id: string): string | undefined {
    return this.annotations.get(id);
  }
  constructor(
    private readonly panel: SearchPanel,
    private readonly path: () => string | undefined,
    private readonly native: (query: string) => void,
    private readonly show: () => void,
  ) {}
  get active(): boolean {
    return this.mode !== 'Default';
  }

  menu(event: MouseEvent): void {
    const service = findProvider(this.panel.root);
    if (service === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu();
    for (const mode of modes) {
      menu.addItem((item) =>
        item
          .setTitle(mode)
          .setChecked(mode === this.mode)
          .onClick(() => {
            if (this.disposed) return;
            if (mode !== 'Default' && !/\.pdf$/iu.test(this.path() ?? '')) {
              new Notice(
                'Hybrid search is available for indexed PDFs. Use Default for this document.',
              );
              return;
            }
            this.show();
            this.choose(mode, service);
          }),
      );
    }
    menu.showAtMouseEvent(event);
  }

  private readonly reset = (): void => {
    this.choose('Default');
  };

  private choose(mode: Mode, provider?: Provider): void {
    if (this.disposed || provider?.signal.aborted === true) return;
    this.provider?.signal.removeEventListener('abort', this.reset);
    this.mode = mode;
    this.provider = this.active ? provider : undefined;
    if (this.provider !== undefined) {
      this.provider.signal.addEventListener('abort', this.reset, { once: true });
      this.native('');
    }
    this.panel.restoreQuery(this.panel.input.value);
  }

  private cancel(): void {
    ++this.generation;
    this.annotations.clear();
    ownerWindow(this.panel.root).clearTimeout(this.timer);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.provider?.signal.removeEventListener('abort', this.reset);
  }

  request(value: string): boolean {
    this.cancel();
    const provider = this.provider;
    if (provider === undefined) return false;
    const path = this.path();
    const query = value.trim();
    if (query.length === 0 || path === undefined) return true;
    const mode = this.mode.toLowerCase();
    const generation = this.generation;
    const current = (): boolean =>
      generation === this.generation && path === this.path() && !provider.signal.aborted;
    const request = { provider, path, query, mode, current };
    this.timer = ownerWindow(this.panel.root).setTimeout(() => {
      const hits: SearchHit[] = [];
      this.load(request, hits).catch(() => {
        if (!current()) return;
        if (hits.length === 0)
          this.panel.setResults({ query, hits: [], complete: false, failed: true });
        new Notice(
          hits.length === 0
            ? 'Document search unavailable. Check Hybrid Search and the index, or choose Default.'
            : 'Could not load more search results. Showing partial results.',
        );
      });
    }, 160);
    return true;
  }

  private async load(request: Request, hits: SearchHit[]): Promise<void> {
    const seen = new Set<string>();
    while (request.current()) {
      const { hits: rows, complete } = await batch(request, hits.length);
      if (!request.current()) return;
      // A provider ignoring the offset must not keep the reader fetching forever.
      const key = JSON.stringify(rows);
      if (seen.has(key) || (rows.length === 0 && !complete)) return;
      seen.add(key);
      this.append(hits, rows);
      this.panel.setResults({ query: request.query, hits: hits.slice(), complete });
      if (complete || request.provider.searchPage === undefined) return;
    }
  }

  private append(hits: SearchHit[], rows: Rows): void {
    for (const { page, snippet, annotation } of rows) {
      const id = `document-${String(this.generation)}-${String(hits.length)}`;
      if (annotation !== undefined && /^[1-9]\d{0,9}R(?:[1-9]\d{0,4})?$/u.test(annotation))
        this.annotations.set(id, annotation);
      hits.push({
        id,
        pageIndex: page - 1,
        matchIndex: hits.length,
        preview: snippet,
        previewMatches: [],
      });
    }
  }
}
