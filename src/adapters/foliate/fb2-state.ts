import type { EpubMark, EpubState } from './epub-state.js';

const maxBytes = 16 * 1024 * 1024;
type ReaderData = Pick<EpubState, 'position' | 'marks'>;

function check(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Invalid FB2 reader state.');
  }
}

function object(value: unknown, size: number): asserts value is Record<string, unknown> {
  check(value !== null && typeof value === 'object' && Object.keys(value).length === size);
}

function text(value: unknown): string {
  check(typeof value === 'string' && !/\p{Surrogate}/u.test(value));
  return value;
}

function offset(value: unknown): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function validateMark(value: unknown, ids: Set<string>): asserts value is EpubMark {
  object(value, 10);
  const id = text(value['id']).toLowerCase();
  check(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(id) && !ids.has(id));
  ids.add(id);
  const start = offset(value['start']);
  const end = offset(value['end']);
  check(start < end && end - start === Array.from(text(value['exact'])).length);
  check(text(value['source']).length > 0);
  check(/^#[\da-f]{6}$/iu.test(text(value['color'])));
  check(Number.isFinite(Date.parse(text(value['created']))));
  text(value['comment']);
  text(value['prefix']);
  text(value['suffix']);
}

function validate(value: unknown): asserts value is ReaderData {
  object(value, 3);
  check(value['version'] === 1);
  check(value['position'] === null || text(value['position']).length > 0);
  const marks = value['marks'];
  check(Array.isArray(marks));
  const ids = new Set<string>();
  for (const mark of marks) {
    validateMark(mark, ids);
  }
}

export function readFb2State(record: Element): ReaderData {
  check(record.attributes.length === 1);
  check(record.childNodes.length === 1 && record.firstChild?.nodeType === Node.TEXT_NODE);
  const data = record.textContent;
  check(data.length <= 4 * Math.ceil(maxBytes / 3));
  const binary = atob(data);
  check(binary.length <= maxBytes && btoa(binary) === data);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(json);
  validate(parsed);
  // Only rewrite our compact JSON. This catches duplicate keys (including
  // escaped ones) and rounded numbers that JSON.parse silently accepts.
  check(JSON.stringify(parsed) === json);
  return { position: parsed.position, marks: parsed.marks };
}

export function encodeFb2State(position: string | null, marks: readonly EpubMark[]): string {
  const state = { version: 1, position, marks };
  validate(state);
  const bytes = new TextEncoder().encode(JSON.stringify(state));
  check(bytes.length <= maxBytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
