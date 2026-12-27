import { isComposing } from '@ui-sdk/core';
import { Component } from 'obsidian';
import type { SearchHit, SearchResultSet } from '../document-core/document.js';
import { createIconButton } from './icon-button.js';
import { ownerWindow } from './owner-dom.js';
import {
  createPanelSearch,
  isolateTextEditing,
  onCommittedInput,
  replaceFieldValue,
} from './text-editing-guard.js';
import { VirtualList, virtualRow } from './virtual-list.js';

export type SearchNavigationKind = 'direct' | 'next' | 'previous';

export interface SearchPanelCallbacks {
  readonly onClose: () => void;
  readonly onNavigate: (hit: SearchHit, index: number, kind: SearchNavigationKind) => void;
  readonly onQuery: (query: string) => void;
}

const PAGE_STEP = 50;

export class SearchPanel {
  readonly root: HTMLElement;
  readonly input: HTMLInputElement;

  private readonly listeners = new Component();
  private readonly count: HTMLElement;
  private readonly list: HTMLElement;
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private results: SearchResultSet = { query: '', hits: [], complete: true };
  private readonly virtual: VirtualList;
  private selectedIndex = -1;
  private visited = false;
  private readonly visibleHits = new Map<string, { hit: SearchHit; item: HTMLLIElement }>();

  constructor(
    host: HTMLElement,
    private readonly callbacks: SearchPanelCallbacks,
    private readonly pages = true,
  ) {
    const owner = ownerWindow(host);
    this.root = owner.createEl('section');
    this.root.className = 'abyss-reader-search';
    this.root.dataset['sidebarPanel'] = 'search';
    this.root.setAttribute('aria-label', 'Search document');

    const controls = this.createControls();
    this.input = controls.input;
    this.previous = controls.previous;
    this.next = controls.next;

    this.count = owner.createDiv();
    this.count.className = 'abyss-reader-search-count';
    this.count.dataset['searchCount'] = '';
    this.count.setAttribute('aria-live', 'polite');
    this.list = owner.createEl('ul');
    this.list.className = 'abyss-reader-search-results';
    this.root.append(controls.root, this.count, this.list);
    host.append(this.root);
    this.virtual = new VirtualList(this.list, this.list, {
      count: () => this.results.hits.length,
      key: (index) => virtualRow(this.results.hits, index).id,
      estimate: 80,
      pinned: () => this.focusedIndex(),
      onChange: () => {
        this.renderRows();
      },
    });
    this.bindEvents();
    this.render();
  }

  restoreQuery(query: string): void {
    replaceFieldValue(this.input, query);
    this.startSearch();
  }

  private startSearch(): void {
    this.results = { query: this.input.value.trim(), hits: [], complete: false };
    this.selectedIndex = -1;
    this.visited = false;
    this.virtual.refresh(true);
    this.render();
    this.callbacks.onQuery(this.input.value);
  }

  destroy(): void {
    this.virtual.unload();
    this.listeners.unload();
  }

  private bindEvents(): void {
    this.listeners.load();
    this.listeners.register(
      onCommittedInput(this.input, () => {
        this.startSearch();
      }),
    );
    this.listeners.registerDomEvent(this.input, 'keydown', (event) => {
      if (isComposing(event)) return;
      if (event.key === 'Enter' && this.results.failed === true) {
        event.preventDefault();
        this.startSearch();
        return;
      }
      if (event.key === 'Enter' && this.results.hits.length > 0) {
        event.preventDefault();
        this.visitFromInput(event);
        return;
      }
      this.handleEscape(event);
    });
    isolateTextEditing(this.input);
    this.listeners.registerDomEvent(this.root, 'keydown', (event) => {
      this.handleEscape(event);
    });
    this.listeners.registerDomEvent(this.list, 'keydown', (event) => {
      this.moveFocus(event);
    });
    this.listeners.registerDomEvent(this.list, 'click', (event) => {
      const row =
        event.target instanceof ownerWindow(this.list).Element
          ? event.target.closest<HTMLElement>('[data-result-index]')
          : null;
      if (row !== null) this.select(Number(row.dataset['resultIndex']), 'direct');
    });
    this.listeners.registerDomEvent(this.previous, 'click', () => {
      this.moveSelection('previous');
    });
    this.listeners.registerDomEvent(this.next, 'click', () => {
      this.moveSelection('next');
    });
  }

  private visitFromInput(event: KeyboardEvent): void {
    if (!event.shiftKey && !this.visited) this.select(this.selectedIndex, 'direct', true);
    else this.moveSelection(event.shiftKey ? 'previous' : 'next', true);
  }

  private handleEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (this.input.value.length > 0) {
      replaceFieldValue(this.input, '');
      this.results = { query: '', hits: [], complete: true };
      this.selectedIndex = -1;
      this.visited = false;
      this.virtual.refresh(true);
      this.render();
      this.callbacks.onQuery('');
      this.input.focus();
    } else this.callbacks.onClose();
  }

  setResults(results: SearchResultSet): void {
    if (results.query !== this.results.query) return;
    const selectedId = this.results.hits[this.selectedIndex]?.id;
    this.results = results;
    this.selectedIndex = this.hitIndex(selectedId, this.selectedIndex);
    if (this.selectedIndex < 0 && results.hits.length > 0) this.selectedIndex = 0;
    this.virtual.refresh();
    this.render();
  }

  private hitIndex(id: string | undefined, previous: number): number {
    if (id === undefined) return -1;
    if (this.results.hits[previous]?.id === id) return previous;
    return this.results.hits.findIndex((hit) => hit.id === id);
  }

  refreshViewport(): void {
    this.virtual.refresh();
    this.renderRows();
  }

  focus(): void {
    this.input.focus();
    this.input.select();
  }

  private render(): void {
    const hitCount = this.results.hits.length;
    if (this.results.query.length === 0) this.count.textContent = '';
    else if (this.results.failed === true)
      this.count.textContent = 'Search failed. Press Enter to retry.';
    else if (this.results.complete)
      this.count.textContent = `${hitCount} ${hitCount === 1 ? 'result' : 'results'}`;
    else this.count.textContent = `${hitCount}+ results`;

    this.renderRows();
    this.previous.disabled = hitCount === 0;
    this.next.disabled = hitCount === 0;
  }

  private renderRows(): void {
    const items = this.virtual.items();
    const retained = new Set(items.map((item) => item.key));
    for (const id of this.visibleHits.keys()) {
      if (!retained.has(id)) this.visibleHits.delete(id);
    }
    this.virtual.render(items, (index) => {
      const hit = virtualRow(this.results.hits, index);
      let row = this.visibleHits.get(hit.id);
      if (row?.hit !== hit) {
        row = { hit, item: this.resultItem(hit, row?.item) };
        this.visibleHits.set(hit.id, row);
      }
      const { item } = row;
      item.dataset['resultIndex'] = String(index);
      item.setAttribute('aria-posinset', String(index + 1));
      item.setAttribute('aria-setsize', String(this.results.hits.length));
      if (index === this.selectedIndex)
        item.firstElementChild?.setAttribute('aria-current', 'true');
      else item.firstElementChild?.removeAttribute('aria-current');
      return item;
    });
  }

  private resultItem(hit: SearchHit, retained?: HTMLLIElement): HTMLLIElement {
    const owner = ownerWindow(this.root);
    const item = retained ?? owner.createEl('li');
    item.className = 'abyss-reader-search-result-item';
    const button =
      item.querySelector('button') ??
      item.createEl('button', { type: 'button', cls: 'abyss-reader-search-result' });
    button.dataset['searchResult'] = hit.id;
    button.replaceChildren();
    button.setAttribute(
      'aria-label',
      this.pages && hit.pageIndex !== undefined
        ? `Page ${hit.pageIndex + 1}, ${hit.preview}`
        : hit.preview,
    );
    if (hit.chapter !== undefined)
      button.createSpan({ cls: 'abyss-reader-search-page', text: hit.chapter });
    if (this.pages && hit.pageIndex !== undefined)
      button.createSpan({ cls: 'abyss-reader-search-page', text: `Page ${hit.pageIndex + 1}` });
    this.renderPreview(button.createSpan({ cls: 'abyss-reader-search-preview' }), hit);
    return item;
  }

  private renderPreview(preview: HTMLElement, hit: SearchHit): void {
    const owner = ownerWindow(this.root);
    const matches = this.renderableMatches(hit);
    if (matches.length === 0) {
      preview.textContent = hit.preview;
      return;
    }
    let cursor = 0;
    for (const range of matches) {
      preview.append(owner.document.createTextNode(hit.preview.slice(cursor, range.start)));
      const match = owner.createEl('mark');
      match.dataset['searchMatch'] = '';
      match.textContent = hit.preview.slice(range.start, range.end);
      preview.append(match);
      cursor = range.end;
    }
    preview.append(owner.document.createTextNode(hit.preview.slice(cursor)));
  }

  private renderableMatches(hit: SearchHit): Array<{ end: number; start: number }> {
    const normalized = hit.previewMatches
      .map((range) => {
        const start = Math.max(0, Math.min(hit.preview.length, range.start));
        const end = Math.max(start, Math.min(hit.preview.length, range.end));
        return { end, start };
      })
      .filter((range) => range.end > range.start)
      .sort((left, right) =>
        left.start === right.start ? left.end - right.end : left.start - right.start,
      );
    const merged: Array<{ end: number; start: number }> = [];
    for (const range of normalized) {
      const previous = merged[merged.length - 1];
      if (previous !== undefined && range.start < previous.end)
        previous.end = Math.max(previous.end, range.end);
      else merged.push({ ...range });
    }
    return merged;
  }

  private moveSelection(direction: 'next' | 'previous', keepInput = false): void {
    if (this.results.hits.length === 0) return;
    const offset = direction === 'next' ? 1 : -1;
    const current = this.selectedIndex < 0 ? 0 : this.selectedIndex;
    const index = (current + offset + this.results.hits.length) % this.results.hits.length;
    this.select(index, direction, keepInput);
  }

  private select(index: number, kind: SearchNavigationKind, keepInput = false): void {
    const hit = this.results.hits[index];
    if (hit === undefined) return;
    this.visited = true;
    this.selectedIndex = index;
    const target = this.reveal(index);
    if (!keepInput) target?.focus();
    else if (typeof target?.scrollIntoView === 'function')
      target.scrollIntoView({ block: 'nearest' });
    this.callbacks.onNavigate(hit, index, kind);
  }

  private reveal(index: number): HTMLButtonElement | null {
    const hit = this.results.hits[index];
    if (hit === undefined) return null;
    this.virtual.reveal(index, 'auto');
    this.renderRows();
    return this.visibleHits.get(hit.id)?.item.querySelector('button') ?? null;
  }

  private focusedIndex(): number {
    const active = this.root.doc.activeElement;
    if (!this.list.contains(active)) return -1;
    const row = active?.closest<HTMLElement>('[data-result-index]');
    const id = active?.getAttribute('data-search-result');
    return this.hitIndex(id ?? undefined, Number(row?.dataset['resultIndex'] ?? -1));
  }

  private moveFocus(event: KeyboardEvent): void {
    const index = this.focusedIndex();
    if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    const last = this.results.hits.length - 1;
    const destinations: Record<string, number> = {
      ArrowUp: index - 1,
      ArrowDown: index + 1,
      PageUp: index - PAGE_STEP,
      PageDown: index + PAGE_STEP,
      Home: 0,
      End: last,
    };
    const next = destinations[event.key];
    if (next === undefined) return;
    event.preventDefault();
    this.reveal(Math.min(last, Math.max(0, next)))?.focus();
  }

  private createControls(): {
    readonly root: HTMLElement;
    readonly input: HTMLInputElement;
    readonly previous: HTMLButtonElement;
    readonly next: HTMLButtonElement;
  } {
    const { root, input } = createPanelSearch(
      this.root,
      'abyss-reader-search-controls',
      'Search document',
    );
    input.className = 'abyss-reader-search-input';
    input.dataset['searchInput'] = '';
    input.dataset['documentSearch'] = '';
    const classes = ['abyss-reader-search-button'];
    const previous = createIconButton(root, {
      label: 'Previous result',
      icon: 'chevron-up',
      classes,
    });
    previous.dataset['action'] = 'previous-result';
    const next = createIconButton(root, { label: 'Next result', icon: 'chevron-down', classes });
    next.dataset['action'] = 'next-result';
    return { input, next, previous, root };
  }
}
