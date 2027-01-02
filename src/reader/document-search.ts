import { Menu, Notice } from 'obsidian';
import { ownerWindow } from './owner-dom.js';
import type { SearchPanel } from './search-panel.js';

const modes = ['Default', 'Hybrid', 'Semantic', 'Fulltext'] as const;
type Mode = (typeof modes)[number];
interface Provider {
  readonly signal: AbortSignal;
  reveal?(root: HTMLElement, page: number, snippet: string): void;
  search(
    path: string,
    query: string,
    mode: string,
  ): Promise<ReadonlyArray<{ page: number; snippet: string; annotation?: string }>>;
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
    this.timer = ownerWindow(this.panel.root).setTimeout(() => {
      if (!current()) return;
      void provider
        .search(path, query, mode)
        .then((rows) => {
          if (!current()) return;
          const hits = rows.map(({ page, snippet }, index) => ({
            id: `document-${String(generation)}-${String(page)}`,
            pageIndex: page - 1,
            matchIndex: index,
            preview: snippet,
            previewMatches: [],
          }));
          for (const [index, hit] of hits.entries()) {
            const id = rows[index]?.annotation;
            if (id !== undefined && /^[1-9]\d{0,9}R(?:[1-9]\d{0,4})?$/u.test(id))
              this.annotations.set(hit.id, id);
          }
          this.panel.setResults({ query, hits, complete: true });
        })
        .catch(() => {
          if (!current()) return;
          this.panel.setResults({ query, hits: [], complete: true, failed: true });
          new Notice(
            'Document search unavailable. Check Hybrid Search and the index, or choose Default.',
          );
        });
    }, 160);
    return true;
  }
}
