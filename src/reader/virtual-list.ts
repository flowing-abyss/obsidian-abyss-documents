import { createVirtualizer, type VirtualItem, type Virtualizer } from '@ui-sdk/core';
import { Component } from 'obsidian';
import { ownerWindow } from './owner-dom.js';

interface VirtualListOptions {
  count(this: void): number;
  key(this: void, index: number): string;
  estimate: number;
  pinned(): number;
  onChange(): void;
}

const OVERSCAN = 4;

export function virtualRow<T>(rows: readonly T[], index: number): T {
  const row = rows[index];
  if (row === undefined) throw new RangeError(`Missing virtual row ${index}`);
  return row;
}

export class VirtualList extends Component {
  private readonly virtual: Virtualizer;
  private readonly bindings = new Map<HTMLElement, { index: number; stop(): void }>();
  private readonly spacers = new Map<string, HTMLElement>();
  private mounted = new Map<HTMLElement, number>();
  private frame: number | null = null;
  private updating = false;
  private estimate: number;
  private calibrated = false;

  constructor(
    private readonly host: HTMLElement,
    private readonly list: HTMLElement,
    private readonly options: VirtualListOptions,
  ) {
    super();
    this.estimate = options.estimate;
    this.virtual = createVirtualizer({
      count: options.count,
      key: options.key,
      estimate: () => this.estimate,
      overscan: OVERSCAN,
      keep: () => {
        const index = options.pinned();
        return index < 0 || index >= options.count() ? [] : [index];
      },
    });
    this.load();
    this.register(this.virtual.connect(host));
    this.register(
      this.virtual.subscribe(() => {
        if (!this.updating) options.onChange();
      }),
    );
    if (typeof host.doc.defaultView?.ResizeObserver !== 'function')
      this.registerDomEvent(ownerWindow(host), 'resize', () => {
        this.refresh();
        options.onChange();
      });
    this.register(() => {
      if (this.frame !== null) ownerWindow(host).cancelAnimationFrame(this.frame);
      this.releaseMeasurements();
      this.mounted.clear();
    });
  }

  refresh(reset = false): void {
    this.update(() => {
      if (reset) {
        this.releaseMeasurements();
        this.estimate = this.options.estimate;
        this.calibrated = false;
        this.host.scrollTop = 0;
        this.virtual.reset();
      } else this.virtual.refresh();
    });
  }

  reveal(index: number, align: 'start' | 'auto' = 'start'): void {
    this.update(() => {
      if (this.host.scrollHeight > 0 && typeof this.host.scrollTo === 'function')
        this.virtual.scrollToIndex(index, { align });
      else {
        if (align === 'auto' && this.items().some((item) => item.index === index)) return;
        this.host.scrollTop = index * this.estimate;
        this.virtual.refresh();
      }
    });
  }

  private update(action: () => void): void {
    this.updating = true;
    try {
      action();
    } finally {
      this.updating = false;
    }
  }

  items(): readonly VirtualItem[] {
    return this.virtual.items();
  }

  render(items: readonly VirtualItem[], row: (index: number) => HTMLElement): void {
    const desired: HTMLElement[] = [];
    const mounted = new Map<HTMLElement, number>();
    let cursor = 0;
    for (const item of items) {
      if (item.start - cursor > 0.5)
        desired.push(this.spacer(cursor === 0 ? 'top' : 'gap', item.start - cursor));
      const element = row(item.index);
      desired.push(element);
      mounted.set(element, item.index);
      cursor = item.start + item.size;
    }
    const remaining = this.virtual.size() - cursor;
    if (remaining > 0) desired.push(this.spacer('bottom', remaining));
    this.mounted = mounted;
    this.releaseMeasurements(mounted);
    this.reconcile(desired);
    this.scheduleMeasurement();
  }

  private spacer(edge: string, size: number): HTMLElement {
    let spacer = this.spacers.get(edge);
    if (spacer === undefined) {
      spacer = ownerWindow(this.list).createEl(this.list.tagName === 'UL' ? 'li' : 'div');
      spacer.className = 'abyss-reader-virtual-spacer';
      spacer.dataset['virtualSpacer'] = edge;
      spacer.setAttribute('aria-hidden', 'true');
      this.spacers.set(edge, spacer);
    }
    const height = `${size}px`;
    if (spacer.style.height !== height) spacer.style.height = height;
    return spacer;
  }

  private reconcile(desired: readonly HTMLElement[]): void {
    const retained = new Set<Element>(desired);
    for (const child of Array.from(this.list.children)) {
      if (!retained.has(child)) child.remove();
    }
    let cursor = this.list.firstElementChild;
    const active = this.list.doc.activeElement;
    for (const node of desired) {
      // Moving a focused subtree with insertBefore blurs its editor. Move its siblings instead.
      if (cursor === node || node.contains(active)) cursor = node.nextElementSibling;
      else this.list.insertBefore(node, cursor);
    }
  }

  private releaseMeasurements(retained?: ReadonlyMap<HTMLElement, number>): void {
    for (const [element, binding] of this.bindings) {
      if (retained?.get(element) === binding.index) continue;
      binding.stop();
      this.bindings.delete(element);
    }
  }

  scheduleMeasurement(): void {
    if (this.frame !== null || this.mounted.size === 0) return;
    this.frame = ownerWindow(this.host).requestAnimationFrame(() => {
      this.frame = null;
      const before = this.virtual.items();
      this.update(() => {
        const size = this.virtual.size();
        const atEnd =
          this.host.scrollTop > 0 && this.host.scrollTop + this.host.clientHeight >= size - 1;
        this.measure();
        // A jump to the bottom can reveal rows taller than their estimates.
        if (atEnd && this.virtual.size() > size)
          this.virtual.scrollToIndex(this.options.count() - 1, { align: 'end' });
      });
      if (before !== this.virtual.items()) this.options.onChange();
    });
  }

  private measure(): void {
    if (!this.calibrated && this.host.scrollTop === 0) {
      const heights = Array.from(
        this.mounted.keys(),
        (el) => el.getBoundingClientRect().height,
      ).filter((height) => height > 0);
      if (heights.length > 0) {
        this.calibrated = true;
        this.estimate = heights.reduce((sum, h) => sum + h, 0) / heights.length;
        this.virtual.refresh();
      }
    }
    if (typeof this.host.doc.defaultView?.ResizeObserver !== 'function') this.releaseMeasurements();
    for (const [el, index] of this.mounted) {
      if (this.bindings.has(el)) continue;
      this.bindings.set(el, { index, stop: this.virtual.measure(index, el) });
    }
  }
}
