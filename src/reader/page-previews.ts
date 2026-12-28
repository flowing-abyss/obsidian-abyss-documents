import { isComposing, isRTL } from '@ui-sdk/core';
import { Component } from 'obsidian';
import { ownerWindow } from './owner-dom.js';
import { VirtualList } from './virtual-list.js';

export interface PagePreviewOptions {
  count: number;
  initialPage?: number;
  render(index: number, canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void>;
  navigate(index: number): void;
}

interface Preview {
  button: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  abort: AbortController;
  started: boolean;
}

export class PagePreviews extends Component {
  readonly root: HTMLElement;
  private readonly virtual: VirtualList;
  private readonly pages = new Map<number, Preview>();
  private current: number;
  private visible = false;
  private running = 0;
  private queue: number[] = [];

  constructor(
    host: HTMLElement,
    private readonly options: PagePreviewOptions,
  ) {
    super();
    this.current = options.initialPage ?? 0;
    this.load();
    this.root = host.createDiv({
      cls: 'abyss-page-previews',
      attr: { 'data-sidebar-panel': 'previews' },
    });
    this.virtual = new VirtualList(this.root, this.root, {
      count: () => Math.ceil(options.count / 2),
      key: (index) => String(index),
      estimate: 218,
      pinned: () => Math.floor(this.focused() / 2),
      onChange: () => {
        this.refresh();
      },
    });
    this.registerDomEvent(this.root, 'keydown', (event) => {
      this.move(event);
    });
    this.registerDomEvent(this.root, 'click', (event) => {
      if (!(event.target instanceof ownerWindow(host).Element)) return;
      const button = event.target.closest('button');
      if (button !== null) options.navigate(Number(button.dataset['pageIndex']));
    });
    this.register(() => {
      this.setVisible(false);
      this.virtual.unload();
    });
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (visible) {
      this.virtual.refresh();
      // Mount the spacer before scrolling. Browsers clamp scrollTop on an empty list.
      this.virtual.render([], this.renderRow);
      this.reveal(this.current);
    } else {
      this.prune(new Set());
      this.queue = [];
      this.virtual.render([], this.renderRow);
    }
  }

  setCurrentPage(index: number): void {
    if (index === this.current) return;
    this.current = index;
    if (this.visible) this.reveal(index);
  }

  private reveal(index: number): void {
    this.virtual.reveal(Math.floor(index / 2), 'auto');
    this.refresh();
  }

  private focused(): number {
    const active = this.root.doc.activeElement;
    return active !== null && this.root.contains(active) && active.hasAttribute('data-page-index')
      ? Number(active.getAttribute('data-page-index'))
      : -1;
  }

  private move(event: KeyboardEvent): void {
    const index = this.focused();
    if (
      index < 0 ||
      event.defaultPrevented ||
      isComposing(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const step = isRTL(this.root) ? -1 : 1;
    const keys: Record<string, number> = {
      ArrowLeft: index - step,
      ArrowRight: index + step,
      ArrowUp: index - 2,
      ArrowDown: index + 2,
      Home: 0,
      End: this.options.count - 1,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const page = Math.max(0, Math.min(this.options.count - 1, next));
    this.reveal(page);
    this.pages.get(page)?.button.focus();
    this.reflect();
  }

  private refresh(): void {
    if (!this.visible) return;
    const items = this.virtual.items();
    const top = this.root.scrollTop;
    const bottom = top + this.root.clientHeight;
    const distance = (item: (typeof items)[number]): number =>
      Math.max(top - item.start - item.size, item.start - bottom);
    this.queue = [...items]
      .sort((a, b) => distance(a) - distance(b))
      .flatMap(({ index }) => [index * 2, index * 2 + 1]);
    this.prune(new Set(items.map((item) => item.index)));
    this.virtual.render(items, this.renderRow);
    this.reflect();
    this.pump();
  }

  private reflect(): void {
    const focus = this.focused();
    const entry = focus >= 0 ? focus : this.current;
    const stop = this.pages.has(entry) ? entry : Math.min(...this.pages.keys());
    for (const [index, { button }] of this.pages) {
      button.tabIndex = index === stop ? 0 : -1;
      if (index === this.current) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }

  private prune(rows: Set<number>): void {
    for (const [index, preview] of this.pages) {
      if (rows.has(Math.floor(index / 2))) continue;
      this.pages.delete(index);
      preview.abort.abort();
      preview.canvas.width = preview.canvas.height = 0;
    }
  }

  private readonly renderRow = (index: number): HTMLElement => this.row(index * 2);

  private row(start: number): HTMLElement {
    const previous = this.pages.get(start)?.button.parentElement;
    if (previous != null) return previous;
    const row = ownerWindow(this.root).createDiv();
    row.className = 'abyss-preview-row';
    for (let i = start; i < Math.min(this.options.count, start + 2); i++) {
      const button = row.createEl('button', {
        type: 'button',
        attr: {
          'aria-label': `Page ${i + 1}`,
          'aria-description': `of ${this.options.count}`,
          'data-page-index': String(i),
        },
      });
      const canvas = button
        .createDiv({ cls: 'abyss-preview-paper' })
        .createEl('canvas', { cls: 'abyss-preview-canvas', attr: { 'aria-hidden': 'true' } });
      button.createSpan({ text: String(i + 1) });
      this.pages.set(i, { button, canvas, abort: new AbortController(), started: false });
    }
    return row;
  }

  private pump(): void {
    while (this.running < 2) {
      const index = this.queue.shift();
      if (index === undefined) return;
      const preview = this.pages.get(index);
      if (preview === undefined || preview.started) continue;
      this.running++;
      preview.started = true;
      this.paint(index, preview).catch((cause: unknown) => {
        if (preview.abort.signal.aborted) return;
        preview.canvas.replaceWith('Preview unavailable');
        console.error('[abyss-documents] Could not render page preview', { index, cause });
      });
    }
  }

  private async paint(index: number, { abort, button, canvas }: Preview): Promise<void> {
    try {
      await this.options.render(index, canvas, abort.signal);
      if (!abort.signal.aborted) button.dataset['ready'] = '';
    } finally {
      this.running--;
      this.pump();
    }
  }
}
