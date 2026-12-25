import { setIcon, setTooltip, type IconName } from 'obsidian';

export interface IconButtonOptions {
  readonly classes?: readonly string[];
  readonly control?: string;
  readonly icon: IconName;
  readonly label: string;
}

export function createIconButton(
  parent: HTMLElement,
  options: IconButtonOptions,
): HTMLButtonElement {
  const button = parent.createEl('button', {
    cls: ['clickable-icon', 'abyss-reader-icon-button', ...(options.classes ?? [])],
    attr: {
      'aria-label': options.label,
      ...(options.control === undefined ? {} : { 'data-control': options.control }),
      ...(parent.closest('.abyss-reader-toolbar,.abyss-annotation-toolbar') === null
        ? {}
        : { 'data-toolbar-control': '' }),
    },
    type: 'button',
  });
  setIcon(button, options.icon);
  if (['ellipsis', 'ellipsis-vertical', 'grip-vertical', 'x'].includes(options.icon))
    button.dataset['noTooltip'] = '';
  else setTooltip(button, options.label, { delay: 250 });
  return button;
}

export function updateIconButtonLabel(button: HTMLButtonElement, label: string): void {
  button.setAttribute('aria-label', label);
  const key = button.dataset['toolShortcut'];
  if (!button.hasAttribute('data-no-tooltip'))
    setTooltip(button, key === undefined ? label : `${label} (${key})`, { delay: 250 });
}
