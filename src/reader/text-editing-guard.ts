import { inputHints } from '@ui-sdk/core';
import { ownerWindow } from './owner-dom.js';

const TEXT_EDITING_EVENTS = ['keydown', 'copy', 'cut', 'paste'] as const;

export function applyInputHints(input: HTMLInputElement, kind: 'search' | 'numeric'): void {
  const hints = inputHints(kind, kind === 'numeric' ? { enter: 'go' } : {});
  for (const [name, value] of Object.entries(hints)) input.setAttribute(name.toLowerCase(), value);
}

export function createPanelSearch(
  host: HTMLElement,
  classes: string,
  label: string,
  placeholder = label,
): { root: HTMLElement; input: HTMLInputElement } {
  const owner = ownerWindow(host);
  const root = owner.createDiv();
  root.className = `abyss-reader-panel-searchbar ${classes}`;
  const input = owner.createEl('input');
  configureTextSearchInput(input);
  input.placeholder = placeholder;
  input.setAttribute('aria-label', label);
  root.append(input);
  return { root, input };
}

export function configureTextSearchInput(input: HTMLInputElement): void {
  input.type = 'text';
  input.setAttribute('role', 'searchbox');
  applyInputHints(input, 'search');
  input.spellcheck = false;
}

export function isolateTextEditing(element: HTMLElement): void {
  for (const type of TEXT_EDITING_EVENTS) element.addEventListener(type, stopPropagation);
}

function stopPropagation(event: Event): void {
  event.stopPropagation();
}
