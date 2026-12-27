import { Platform, setIcon } from 'obsidian';
export interface IndicatorPosition {
  readonly page: HTMLElement;
  readonly x: number;
  readonly y: number;
}

export function drawCommentIndicator(
  { page, x, y }: IndicatorPosition,
  className: string,
  previous?: HTMLElement,
): HTMLElement {
  const icon = previous ?? page.ownerDocument.createElement('span');
  if (previous === undefined) {
    icon.className = className;
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', 'Has comment');
    icon.setAttribute('data-no-tooltip', '');
    // On dense pages a nested SVG per comment adds thousands of DOM nodes.
    // Mobile uses a single CSS speech bubble with the same accessible label.
    if (!Platform.isMobile) setIcon(icon, 'message-square-text');
  }
  icon.style.setProperty('--abyss-comment-x', `${100 * x}%`);
  icon.style.setProperty('--abyss-comment-y', `${100 * y}%`);
  if (icon.parentElement !== page) page.append(icon);
  return icon;
}
