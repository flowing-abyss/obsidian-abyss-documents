import { inputHints, isComposing } from '@ui-sdk/core';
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
  if (event.type === 'keydown') {
    const key = event as KeyboardEvent;
    if (
      key.key === 'Escape' &&
      !key.defaultPrevented &&
      !isComposing(key) &&
      (key.target as HTMLElement).closest('[role="tabpanel"]') !== null
    )
      return;
  }
  event.stopPropagation();
}

// Some WebViews emit a final input after compositionend. Publish the committed value once.
export function onCommittedInput(
  field: HTMLInputElement | HTMLTextAreaElement,
  commit: () => void,
): () => void {
  let started: string | undefined;
  let ended: string | undefined;
  const start = (): void => {
    started = field.value;
    ended = undefined;
  };
  const input = (event: Event): void => {
    if (started !== undefined || isComposing(event as InputEvent)) return;
    const duplicate = ended === field.value;
    ended = undefined;
    if (!duplicate) commit();
  };
  const end = (): void => {
    ended = field.value;
    const changed = started !== ended;
    started = undefined;
    if (changed) commit();
    // A final input can arrive in a later task. The next input or composition consumes the marker.
  };
  field.addEventListener('input', input);
  field.addEventListener('compositionstart', start);
  field.addEventListener('compositionend', end);
  return () => {
    field.removeEventListener('input', input);
    field.removeEventListener('compositionstart', start);
    field.removeEventListener('compositionend', end);
  };
}

export function bindPanelFilter(input: HTMLInputElement, commit: () => void): () => void {
  const update = onCommittedInput(input, commit);
  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || isComposing(event) || input.value.length === 0) return;
    event.preventDefault();
    input.value = '';
    commit();
    input.focus();
  };
  input.addEventListener('keydown', escape);
  isolateTextEditing(input);
  return () => {
    update();
    input.removeEventListener('keydown', escape);
  };
}
