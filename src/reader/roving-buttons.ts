import { createRovingFocus, definePrimitive, isComposing, spatialMove } from '@ui-sdk/core';
import { Component } from 'obsidian';

type Control = HTMLButtonElement | HTMLInputElement;
type Layout = 'tabs' | 'toolbar' | 'palette' | 'filters';

function canFocus(element: Control, layout: Layout): boolean {
  if (element.disabled) return false;
  if (layout !== 'toolbar') return true;
  if (element.closest('[hidden]') !== null) return false;
  const toolbar = element.closest<HTMLElement>('[role="toolbar"]');
  return (toolbar?.offsetWidth ?? 0) === 0 || element.getClientRects().length > 0;
}

interface GroupOptions {
  controls: ReadonlyMap<string, Control>;
  layout: Layout;
  measured: boolean;
}

const createGroup = definePrimitive({
  name: 'reader-buttons',
  options: { controls: 'value', layout: 'string', measured: 'boolean' },
  state: (_options: GroupOptions) => ({ focused: null as string | null }),
  api: (context) => {
    const { controls, layout, measured } = context.options();
    const roving = createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      orientation: () => (layout === 'toolbar' || layout === 'filters' ? 'horizontal' : 'both'),
      loop: () => true,
      ...(measured ? { move: spatialMove() } : {}),
      focusable: ({ key }) => {
        const control = controls.get(key);
        return control !== undefined && canFocus(control, layout);
      },
    });
    return {
      roving,
      focus() {
        const root = context.element('root');
        const target = root?.querySelector<Control>('[tabindex="0"]:enabled');
        if (
          root?.isConnected !== true ||
          root.closest('[hidden],[inert],[aria-hidden="true"]') !== null ||
          target == null ||
          !canFocus(target, layout)
        )
          throw new Error('Reader control unavailable');
        target.focus({ preventScroll: true });
        if (root.ownerDocument.activeElement !== target)
          throw new Error('Cannot focus reader control');
      },
    };
  },
  agent: { actions: ['focus'] },
  slots: (slot) => ({
    root: slot({}),
    item: slot<{ value: string }>({ props: { value: 'string' } }),
  }),
});
function skipKey(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    isComposing(event) ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  );
}

let nextGroupId = 0;

export class RovingButtons<Key extends string> extends Component {
  private readonly group: ReturnType<typeof createGroup>;

  constructor(
    host: HTMLElement,
    buttons: ReadonlyMap<Key, Control>,
    layout: Layout,
    onMove?: (key: Key) => void,
  ) {
    super();
    this.load();
    const group = createGroup({
      id: `abyss-buttons-${++nextGroupId}`,
      controls: buttons,
      layout,
      measured:
        (layout === 'palette' || layout === 'toolbar') &&
        Boolean(host.closest('.abyss-documents')?.clientWidth),
    });
    this.group = group;
    const root = group.part('root');
    root.el = host;
    this.register(() => {
      root.el = undefined;
    });
    const roving = group.api.roving;
    const keys = new Map<string, Key>();
    const parts = Array.from(buttons, ([value, button]) => {
      const part = group.part('item', { value });
      keys.set(part.key, value);
      this.register(roving.bind(button, part));
      this.registerDomEvent(button, 'keydown', (event) => {
        if (skipKey(event)) return;
        if (
          'defaultValue' in button &&
          (button.value !== button.defaultValue ||
            (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight'))
        )
          return;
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

  refresh(): void {
    this.group.api.roving.check();
  }

  select(key: Key): void {
    this.group.api.roving.remember(key);
  }

  override onunload(): void {
    this.group.destroy();
  }
}
