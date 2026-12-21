import { Menu } from 'obsidian';
import { vi } from 'vitest';
interface CapturedMenuItem {
  checked: boolean | null;
  click: () => void;
  disabled: boolean;
  icon: string | null;
  section: string | null;
  title: string;
  preview?: Element | null;
}

export function captureMenuItems(): CapturedMenuItem[] {
  const entries: CapturedMenuItem[] = [];
  vi.spyOn(Menu.prototype, 'addItem').mockImplementation(function (
    this: Menu,
    callback: Parameters<Menu['addItem']>[0],
  ) {
    const entry: CapturedMenuItem = {
      checked: null,
      click: () => undefined,
      disabled: false,
      icon: null,
      section: null,
      title: '',
    };
    const item = {
      onClick(handler: () => void) {
        entry.click = handler;
        return item;
      },
      setChecked(checked: boolean | null) {
        entry.checked = checked;
        return item;
      },
      setDisabled(disabled: boolean) {
        entry.disabled = disabled;
        return item;
      },
      setIcon(icon: string | null) {
        entry.icon = icon;
        return item;
      },
      setIsLabel(isLabel: boolean) {
        entry.disabled = isLabel;
        return item;
      },
      setSection(section: string) {
        entry.section = section;
        return item;
      },
      setTitle(title: string | DocumentFragment) {
        if (typeof title !== 'string') entry.preview = title.querySelector('[data-preview]');
        entry.title = typeof title === 'string' ? title : title.textContent;
        return item;
      },
    };
    callback(item as never);
    entries.push(entry);
    return this;
  });
  return entries;
}
