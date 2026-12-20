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

type TextField = HTMLInputElement | HTMLTextAreaElement;
type Composition = { phase: 'editing' | 'committed'; value: string };
const compositions = new WeakMap<TextField, Composition>();

/** Programmatic changes begin a new edit, even when the next paste repeats the previous value. */
export function replaceFieldValue(field: TextField, value: string): void {
  compositions.delete(field);
  field.value = value;
}

export function composingText(field: TextField): boolean {
  return compositions.get(field)?.phase === 'editing';
}

// Some WebViews emit a final input after compositionend, even in a later task.
export function onCommittedInput(field: TextField, commit: () => void): () => void {
  const start = (): void => {
    compositions.set(field, { phase: 'editing', value: field.value });
  };
  const input = (event: Event): void => {
    if (composingText(field) || isComposing(event as InputEvent)) return;
    const duplicate = compositions.get(field)?.value === field.value;
    compositions.delete(field);
    if (!duplicate) commit();
  };
  const end = (): void => {
    const changed = compositions.get(field)?.value !== field.value;
    compositions.set(field, { phase: 'committed', value: field.value });
    if (changed) commit();
  };
  field.addEventListener('input', input);
  field.addEventListener('compositionstart', start);
  field.addEventListener('compositionend', end);
  return () => {
    compositions.delete(field);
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
    replaceFieldValue(input, '');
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
