import { isComposing } from '@ui-sdk/core';
import { Component } from 'obsidian';
import type { SearchHit, SearchResultSet } from '../document-core/document.js';
import { createTextButton } from '../ui/text-button.js';
import { createIconButton } from './icon-button.js';
import { ownerWindow } from './owner-dom.js';
import {
  createPanelSearch,
  isolateTextEditing,
  onCommittedInput,
  replaceFieldValue,
} from './text-editing-guard.js';

export type SearchNavigationKind = 'direct' | 'next' | 'previous';

export interface SearchPanelCallbacks {
  readonly onClose: () => void;
  readonly onNavigate: (hit: SearchHit, index: number, kind: SearchNavigationKind) => void;
  readonly onQuery: (query: string) => void;
}

const RESULT_BATCH_SIZE = 50;

export class SearchPanel {
  readonly root: HTMLElement;
  readonly input: HTMLInputElement;

  private readonly listeners = new Component();
  private readonly count: HTMLElement;
  private readonly list: HTMLElement;
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private results: SearchResultSet = { query: '', hits: [], complete: true };
  private windowStart = 0;
  private selectedIndex = -1;
  private visited = false;
  private readonly visibleHits = new Map<number, { hit: SearchHit; item: HTMLLIElement }>();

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
    this.windowStart = 0;
    this.render();
    this.callbacks.onQuery(this.input.value);
  }

  destroy(): void {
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
      this.windowStart = 0;
      this.render();
      this.callbacks.onQuery('');
      this.input.focus();
    } else this.callbacks.onClose();
  }

  setResults(results: SearchResultSet): void {
    if (results.query !== this.results.query) return;
    const selectedId = this.results.hits[this.selectedIndex]?.id;
    this.results = results;
    this.selectedIndex = this.nextSelectedIndex(results, selectedId);
    if (this.selectedIndex < 0 && results.hits.length > 0) this.selectedIndex = 0;
    this.windowStart = this.windowStartFor(-1, results.hits.length);
    this.render();
  }

  private nextSelectedIndex(results: SearchResultSet, selectedId: string | undefined): number {
    if (selectedId !== undefined) return results.hits.findIndex((hit) => hit.id === selectedId);
    return results.hits.length > 0 ? 0 : -1;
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

    const end = Math.min(hitCount, this.windowStart + RESULT_BATCH_SIZE);
    this.renderRows(end);
    this.updatePagingButton('previous', this.windowStart);
    this.updatePagingButton('next', hitCount - end);
    this.previous.disabled = hitCount === 0;
    this.next.disabled = hitCount === 0;
  }

  private renderRows(end: number): void {
    // Preserve mounted buttons and focus when a search appends a batch.
    for (const [index, row] of this.visibleHits) {
      if (index >= this.windowStart && index < end && this.results.hits[index] === row.hit)
        continue;
      row.item.remove();
      this.visibleHits.delete(index);
    }
    let before: Element | null =
      this.list.querySelector('[data-action="show-next-results"]')?.parentElement ?? null;
    for (let index = end - 1; index >= this.windowStart; index -= 1) {
      const row = this.getResultRow(index);
      if (row === null) continue;
      if (row.parentElement === null) this.list.insertBefore(row, before);
      before = row;
    }
  }

  private getResultRow(index: number): HTMLLIElement | null {
    const hit = this.results.hits[index];
    if (hit === undefined) return null;
    const existing = this.visibleHits.get(index);
    if (existing === undefined) {
      const item = this.resultItem(hit, index);
      this.visibleHits.set(index, { hit, item });
      return item;
    }
    const button = existing.item.firstElementChild;
    if (index === this.selectedIndex) button?.setAttribute('aria-current', 'true');
    else button?.removeAttribute('aria-current');
    return existing.item;
  }

  private updatePagingButton(direction: 'next' | 'previous', remaining: number): void {
    const action = `show-${direction}-results`;
    const existing = this.list.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
    if (remaining === 0) {
      existing?.parentElement?.remove();
      return;
    }
    const label = `Show ${direction} ${Math.min(RESULT_BATCH_SIZE, remaining)}`;
    if (existing !== null) existing.textContent = label;
    else if (direction === 'previous')
      this.list.prepend(this.windowButton(action, label, -RESULT_BATCH_SIZE));
    else this.list.append(this.windowButton(action, label, RESULT_BATCH_SIZE));
  }

  private resultItem(hit: SearchHit, index: number): HTMLLIElement {
    const owner = ownerWindow(this.root);
    const item = owner.createEl('li');
    item.className = 'abyss-reader-search-result-item';
    const button = owner.createEl('button');
    button.type = 'button';
    button.className = 'abyss-reader-search-result';
    button.dataset['searchResult'] = hit.id;
    button.setAttribute(
      'aria-label',
      this.pages ? `Page ${hit.pageIndex + 1}, ${hit.preview}` : hit.preview,
    );
    if (index === this.selectedIndex) button.setAttribute('aria-current', 'true');
    const page = ownerWindow(this.root).createSpan();
    page.className = 'abyss-reader-search-page';
    page.textContent = `Page ${hit.pageIndex + 1}`;
    const preview = ownerWindow(this.root).createSpan();
    preview.className = 'abyss-reader-search-preview';
    this.renderPreview(preview, hit);
    if (this.pages) button.append(page);
    button.append(preview);
    button.addEventListener('click', () => {
      this.select(index, 'direct');
    });
    item.append(button);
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
    this.windowStart = this.windowStartFor(index, this.results.hits.length);
    this.render();
    const target = Array.from(this.list.querySelectorAll<HTMLElement>('[data-search-result]')).find(
      (element) => element.dataset['searchResult'] === hit.id,
    );
    if (!keepInput) target?.focus();
    else if (typeof target?.scrollIntoView === 'function')
      target.scrollIntoView({ block: 'nearest' });
    this.callbacks.onNavigate(hit, index, kind);
  }

  private windowStartFor(index: number, hitCount: number): number {
    if (hitCount <= RESULT_BATCH_SIZE) return 0;
    if (index >= 0 && (index < this.windowStart || index >= this.windowStart + RESULT_BATCH_SIZE))
      return Math.floor(index / RESULT_BATCH_SIZE) * RESULT_BATCH_SIZE;
    return Math.min(
      this.windowStart,
      Math.floor((hitCount - 1) / RESULT_BATCH_SIZE) * RESULT_BATCH_SIZE,
    );
  }

  private windowButton(action: string, label: string, offset: number): HTMLLIElement {
    const owner = ownerWindow(this.root);
    const item = owner.createEl('li');
    item.className = 'abyss-reader-search-result-item';
    const button = createTextButton(item, action, label);
    button.className = 'abyss-reader-search-more';
    button.addEventListener('click', () => {
      this.windowStart += offset;
      this.render();
      const page = this.list.querySelectorAll<HTMLButtonElement>('[data-search-result]');
      page[offset > 0 ? 0 : page.length - 1]?.focus();
    });
    item.append(button);
    return item;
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
