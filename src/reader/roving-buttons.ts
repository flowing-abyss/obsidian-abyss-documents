import { createRovingFocus, definePrimitive } from '@ui-sdk/core';
import { Component } from 'obsidian';

const buttonFocus = definePrimitive({
  name: 'reader-buttons',
  options: {},
  state: () => ({ focused: null as string | null }),
  api: (context) => ({
    roving: createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      orientation: () => 'both',
      loop: () => true,
    }),
  }),
  slots: (slot) => ({ item: slot<{ value: string }>({ props: { value: 'string' } }) }),
});

let nextGroupId = 0;

export class RovingButtons<Key extends string> extends Component {
  private readonly group = buttonFocus({ id: `abyss-buttons-${++nextGroupId}` });

  constructor(buttons: ReadonlyMap<Key, HTMLButtonElement>, onMove?: (key: Key) => void) {
    super();
    this.load();
    const group = this.group;
    const roving = group.api.roving;
    const keys = new Map<string, Key>();
    const parts = Array.from(buttons, ([value, button]) => {
      const part = group.part('item', { value });
      keys.set(part.key, value);
      this.register(roving.bind(button, part));
      this.registerDomEvent(button, 'keydown', (event) => {
        if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey) return;
        const moved = roving.keydown(event, button);
        if (moved === undefined) return;
        const target = keys.get(moved.key);
        if (target !== undefined) onMove?.(target);
      });
      return { part, button };
    });
    const sync = (): void => {
      for (const { part, button } of parts)
        button.tabIndex = Number(roving.tabIndex(group.get(), part));
    };
    this.register(group.subscribe(sync));
    roving.check();
    sync();
  }

  select(key: Key): void {
    this.group.api.roving.remember(key);
  }

  override onunload(): void {
    this.group.destroy();
  }
}
