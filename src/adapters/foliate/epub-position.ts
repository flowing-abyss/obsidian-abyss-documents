import { parseXml } from './epub-archive.js';
import { check } from './epub-zip.js';

// eslint-disable-next-line sonarjs/no-clear-text-protocols -- OCF metadata namespace, never fetched.
const metadata = 'http://www.idpf.org/2013/metadata';
const namespace = 'urn:abyss-documents:reader:1';

function validate(cfi: string): void {
  check(cfi.startsWith('epubcfi(/') && cfi.endsWith(')') && !/\p{Cc}/u.test(cfi));
}

// DOMParser validates structure and resolves namespace prefixes. Find byte-preserving
// splice boundaries in the original UTF-8 text, including quoted '>' in attributes.
function tagEnd(text: string, start: number): number {
  let p = start + 1;
  while (p < text.length) {
    const char = text.charAt(p);
    if (char === '>') {
      return p;
    }
    if (char === '"' || char === "'") {
      p = text.indexOf(char, p + 1);
      check(p >= 0);
    }
    p++;
  }
  throw new Error('Unclosed metadata tag.');
}

function skip(text: string, index: number): number | null {
  const delimiter = text.startsWith('<!--', index) ? '-->' : ']]>';
  const end = text.startsWith('<?', index) ? '?>' : delimiter;
  if (!text.startsWith('<!', index) && !text.startsWith('<?', index)) {
    return null;
  }
  const next = text.indexOf(end, index + 2);
  check(next >= 0);
  return next + end.length;
}

function span(text: string, ordinal: number): [number, number] {
  let current = 0;
  let last = 0;
  for (let p = text.indexOf('<'); p >= 0;) {
    const next = skip(text, p);
    if (next !== null) {
      p = text.indexOf('<', next);
      continue;
    }
    const end = tagEnd(text, p);
    if (text[p + 1] === '/') {
      last = p;
    } else if (current++ === ordinal) {
      const start = end + 1;
      return [start, text.indexOf('<', start)];
    } else if (current === 1 && text[end - 1] === '/') {
      return [end - 1, end + 1];
    }
    p = text.indexOf('<', end + 1);
  }
  return [last, last];
}

export function positionData(input: string | null): {
  value: string | null;
  encode: (cfi: string) => Uint8Array;
} {
  const text = input ?? `<metadata xmlns="${metadata}"></metadata>`;
  const root = parseXml(text);
  check(root.localName === 'metadata' && root.namespaceURI === metadata);
  const elements = Array.from(root.getElementsByTagNameNS('*', '*'));
  const positions = elements.filter(
    (el) =>
      el.localName === 'position' &&
      el.namespaceURI?.startsWith('urn:abyss-documents:reader:') === true,
  );
  check(positions.length <= 1);
  const item = positions[0];
  const value = item?.textContent ?? null;
  if (item !== undefined) {
    check(item.namespaceURI === namespace && item.parentNode === root);
    check(item.childNodes.length === 1 && item.firstChild?.nodeType === 3);
    validate(value ?? '');
  }
  return {
    value,
    encode(cfi) {
      validate(cfi);
      const [start, end] = span(text, item === undefined ? -1 : elements.indexOf(item) + 1);
      const escaped = cfi.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const node = `<a:position xmlns:a="${namespace}">${escaped}</a:position>`;
      let replacement = escaped;
      if (item === undefined) {
        replacement = end === start ? node : `>${node}</${root.tagName}>`;
      }
      const updated = text.slice(0, start) + replacement + text.slice(end);
      check(positionData(updated).value === cfi);
      return new TextEncoder().encode(updated);
    },
  };
}
