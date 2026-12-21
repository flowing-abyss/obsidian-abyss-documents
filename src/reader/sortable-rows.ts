import { createReorder, definePrimitive, type ReorderDraft } from '@ui-sdk/core';
import { Component } from 'obsidian';

interface SortableRow {
  readonly element: HTMLElement;
  readonly handle: HTMLButtonElement;
  readonly name: HTMLInputElement;
}

interface Options {
  items: readonly SortableRow[];
}
const createOrder = definePrimitive({
  name: 'reader-order',
  options: { items: 'value' },
  state: ({ items }: Options) => ({
    value: items.map((_, i) => String(i)),
    moving: null as ReorderDraft | null,
  }),
  api: (context) =>
    createReorder(context, {
      slot: 'row',
      key: 'value',
      draft: 'moving',
      preview: true,
      createAutoScroll: { edge: 40, speed: 10 },
      label: (key) => context.options().items[Number(key)]?.name.value,
      set: (value) => {
        context.store.set({ value });
        return true;
      },
    }),
  slots: (slot) => ({
    root: slot({}),
    row: slot<{ value: string }>({ props: { value: 'string' } }),
  }),
});

let nextListId = 0;
export class SortableRows extends Component {
  constructor(
    host: HTMLElement,
    items: readonly SortableRow[],
    commit: (indices: number[]) => void,
  ) {
    super();
    this.load();
    const list = createOrder({ id: `abyss-order-${++nextListId}`, items });
    const root = list.part('root');
    root.el = host;
    this.register(() => {
      root.el = undefined;
      list.destroy();
    });
    const reorder = list.api;
    for (const [index, { element, handle }] of items.entries()) {
      const part = list.part('row', { value: String(index) });
      this.register(reorder.bind(element, part));
      this.registerDomEvent(handle, 'keydown', (event) => {
        if (reorder.keydown(event, part.key)) event.stopPropagation();
      });
      this.registerDomEvent(handle, 'pointerdown', (event) => {
        reorder.pointerdown(event, part.key);
      });
    }
    this.register(
      list.subscribe(() => {
        const state = list.get();
        const order = reorder.order(state).map(Number);
        for (const [index, row] of items.entries()) {
          const moving = reorder.moving(state, String(index));
          row.handle.setAttribute('aria-pressed', String(moving));
          row.element.toggleAttribute('data-moving', moving);
          row.element.toggleAttribute('data-dragging', reorder.dragging(state, String(index)));
        }
        placeRows(host, items, order);
        if (state.moving === null) commit(order);
      }),
    );
  }
}

// Move siblings around the grabbed row so focus and pointer capture survive.
function placeRows(
  host: HTMLElement,
  items: readonly SortableRow[],
  order: readonly number[],
): void {
  const ordered = order.flatMap((index) => items[index]?.element ?? []);
  const current = ordered.find(
    (el) => el.hasAttribute('data-moving') || el.contains(host.doc.activeElement),
  );
  const pivot = current ?? ordered[0];
  if (pivot === undefined) return;
  let next = pivot;
  for (const row of ordered.slice(0, ordered.indexOf(pivot)).reverse()) {
    if (next.previousElementSibling !== row) next.before(row);
    next = row;
  }
  next = pivot;
  for (const row of ordered.slice(ordered.indexOf(pivot) + 1)) {
    if (next.nextElementSibling !== row) next.after(row);
    next = row;
  }
}
