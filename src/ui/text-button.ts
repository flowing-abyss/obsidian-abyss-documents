/** Native action for notices, error states, pagination and modal decisions. */
export function createTextButton(
  host: HTMLElement,
  action: string,
  label: string,
): HTMLButtonElement {
  const button = host.doc.createElement('button');
  button.type = 'button';
  button.dataset['action'] = action;
  button.textContent = label;
  return button;
}
