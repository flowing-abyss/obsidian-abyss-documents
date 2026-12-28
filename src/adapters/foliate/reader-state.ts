import type { EpubMark, EpubState } from './epub-state.js';

export const maxReaderStateBytes = 16 * 1024 * 1024;
type ReaderData = Pick<EpubState, 'position' | 'marks'>;

function check(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Invalid reader state.');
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

export function decodeReaderState(bytes: Uint8Array): ReaderData {
  check(bytes.length <= maxReaderStateBytes);
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(json);
  validate(parsed);
  // Only rewrite our compact JSON. This catches duplicate keys (including
  // escaped ones) and rounded numbers that JSON.parse silently accepts.
  check(JSON.stringify(parsed) === json);
  return { position: parsed.position, marks: parsed.marks };
}

export function encodeReaderState(position: string | null, marks: readonly EpubMark[]): Uint8Array {
  const state = { version: 1, position, marks };
  validate(state);
  const bytes = new TextEncoder().encode(JSON.stringify(state));
  check(bytes.length <= maxReaderStateBytes);
  return bytes;
}
