import type { EpubMark, EpubState } from './epub-state.js';
import { decodeReaderState, encodeReaderState, maxReaderStateBytes } from './reader-state.js';

function check(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Invalid FB2 reader state.');
  }
}

export function readFb2State(record: Element): Pick<EpubState, 'position' | 'marks'> {
  check(record.attributes.length === 1);
  check(record.childNodes.length === 1 && record.firstChild?.nodeType === Node.TEXT_NODE);
  const data = record.textContent;
  check(data.length <= 4 * Math.ceil(maxReaderStateBytes / 3));
  const binary = atob(data);
  check(btoa(binary) === data);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return decodeReaderState(bytes);
}

export function encodeFb2State(position: string | null, marks: readonly EpubMark[]): string {
  const bytes = encodeReaderState(position, marks);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
