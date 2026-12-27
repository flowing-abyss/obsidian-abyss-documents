import type { BookTarget } from 'foliate-js/epub.js';

const links = '[data-book-href]';
// eslint-disable-next-line sonarjs/no-clear-text-protocols -- EPUB namespace identifier, never fetched.
const epubNamespace = 'http://www.idpf.org/2007/ops';

function semantics(element: Element, ...tokens: string[]): Element | null {
  for (let parent: Element | null = element; parent !== null; parent = parent.parentElement) {
    const types = parent.getAttributeNS(epubNamespace, 'type')?.split(/\s+/u) ?? [];
    const role = parent.getAttribute('role');
    if (tokens.some((token) => types.includes(token) || role === `doc-${token}`)) return parent;
  }
  return null;
}

export const noteStyles = [
  '[data-abyss-note]{position:relative}',
  '[data-abyss-note]::marker{color:#8871dc}',
  '.abyss-note-back{position:absolute;inset-block-start:0;inset-inline-end:100%;width:3em;height:1.75em;cursor:pointer;background:transparent;color:#8871dc;border:0;padding:0;font:inherit}',
  '.abyss-note-back[data-inside]{inset-inline-end:auto;inset-inline-start:0;width:2em}',
  '.abyss-note-back[data-arrow]::before{content:"↩"}',
  '[data-abyss-label]{color:#8871dc;cursor:pointer}',
  '.abyss-note-back:is(:hover,:focus-visible){background:#8871dc26;border-radius:.2em}',
].join('');

function flash(element: Element): void {
  if (typeof element.animate !== 'function') return;
  element.animate(
    [
      { backgroundColor: '#e7b73942' },
      { backgroundColor: '#e7b73942', offset: 0.4 },
      { backgroundColor: 'transparent' },
    ],
    { duration: 2300 },
  );
}

function referenceTarget(link: Element, index: number): BookTarget {
  // A note may have several identical references. Only keep its ordinal across chapter reloads.
  const ordinal = Array.from(link.ownerDocument.querySelectorAll(links)).indexOf(link);
  return {
    index,
    anchor: (doc) => {
      const source = doc.querySelectorAll<HTMLElement>(links)[ordinal];
      if (source === undefined) throw new Error('Missing footnote reference.');
      source.focus({ preventScroll: true });
      flash(source);
      return source;
    },
  };
}

const clearReturn = new WeakMap<Document, () => void>();

function inlineLabel(block: Element, label: string): Element | null {
  const first = block.querySelector('sup,span,strong,b');
  if (first?.closest(links) !== null) return null;
  const text = first.textContent.trim();
  return text === label && block.textContent.trimStart().startsWith(text) ? first : null;
}

function addReturn(block: Element, label: string, back: () => void): void {
  const doc = block.ownerDocument;
  clearReturn.get(doc)?.();
  const inline = inlineLabel(block, label);
  const button = doc.createElementNS('http://www.w3.org/1999/xhtml', 'button');
  button.setAttribute('type', 'button');
  button.className = 'abyss-note-back';
  button.title = `Back to reference ${label}`.trim();
  button.setAttribute('aria-label', button.title);
  const activate = (event: Event): void => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    back();
  };
  button.addEventListener('click', activate);
  const inside =
    block.localName === 'li' &&
    doc.defaultView?.getComputedStyle(block).listStylePosition === 'inside';
  if (inside || (inline === null && block.textContent.trimStart().startsWith(label)))
    button.setAttribute('data-inside', '');
  else if (block.localName !== 'li') button.setAttribute('data-arrow', '');
  inline?.setAttribute('data-abyss-label', '');
  inline?.addEventListener('click', activate);
  clearReturn.set(doc, () => {
    inline?.removeEventListener('click', activate);
    inline?.removeAttribute('data-abyss-label');
    button.remove();
    block.removeAttribute('data-abyss-note');
  });
  // An empty overlay leaves the publisher's marker, text offsets and existing child indices intact.
  block.setAttribute('data-abyss-note', '');
  block.append(button);
  flash(block);
}

function noteBlock(point: Element | Range | number | null, isReference: boolean): Element | null {
  if (point == null || typeof point === 'number' || !('closest' in point)) return null;
  const note = semantics(point, 'footnote', 'endnote', 'rearnote');
  if (note !== null) return note;
  if (!isReference) return null;
  return point.closest('li') ?? point.closest('p,aside') ?? point;
}

export function followReference(
  target: BookTarget,
  link: Element,
  index: number,
  go: (to: BookTarget) => void,
): BookTarget {
  const { anchor } = target;
  if (typeof anchor !== 'function' || semantics(link, 'backlink') !== null) return target;
  const label = link.textContent.trim();
  const isReference =
    semantics(link, 'noteref') !== null ||
    link.closest('sup') !== null ||
    /^[[(]?\d{1,4}[\]).]?$/u.test(label);
  const from = referenceTarget(link, index);
  return {
    index: target.index,
    anchor: (doc): Range | Element | number | null => {
      const point = anchor(doc);
      const block = noteBlock(point, isReference);
      if (block !== null)
        addReturn(block, label, () => {
          go(from);
        });
      return block ?? point;
    },
  };
}
