import { type EpubArchive } from './epub-archive.js';
import { check } from './epub-zip.js';

export interface EpubMark {
  id: string;
  source: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  color: string;
  comment: string;
  created: string;
}

type Fields = Record<string, unknown>;
const owner = 'urn:abyss-documents:reader';
const context = 'https://www.w3.org/ns/epub-anno.jsonld';
const uuid = 'urn:uuid:';
const validId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

function fields(value: unknown): Fields {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Fields;
}
function text(value: unknown): string {
  check(typeof value === 'string');
  return value;
}
function number(value: unknown): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function checkKey(keys: Set<string> | undefined, token: string, rest: string): void {
  if (/^\s*:/u.test(rest)) {
    const key = text(JSON.parse(token));
    check(keys !== undefined && !keys.has(key));
    keys.add(key);
  }
}

// JSON.parse silently accepts duplicate keys and rounds numbers. Only rewrite
// documents whose original tokens can pass through JSON.stringify unchanged.
function safeJson(input: string): Fields {
  const parsed: unknown = JSON.parse(input);
  const stack: Array<Set<string>> = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d[\d.eE+-]*/gu;
  for (const match of input.matchAll(tokens)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      check(stack.length < 128);
      stack.push(new Set());
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (token.startsWith('"')) {
      const start = match.index + token.length;
      checkKey(stack[stack.length - 1], token, input.slice(start));
    } else {
      const n = Number(token);
      check(JSON.stringify(n) === token && Math.abs(n) <= Number.MAX_SAFE_INTEGER);
    }
  }
  return fields(parsed);
}

function validate(mark: EpubMark): void {
  check(validId.test(mark.id));
  check(number(mark.start) < number(mark.end) && mark.exact.length > 0);
  check(
    mark.source.length > 0 && mark.color.length > 0 && Number.isFinite(Date.parse(mark.created)),
  );
}

function selector(target: Fields): Fields {
  const selectors = target['selector'];
  check(Array.isArray(selectors) && selectors.length === 1);
  const item = fields(selectors[0]);
  check(item['type'] === 'TextPositionSelector' && item['refinedBy'] === undefined);
  return item;
}
function decode(item: Fields, id: string): EpubMark {
  check(item['type'] === 'Annotation' && item['motivation'] === 'highlighting');
  check(id.startsWith(uuid));
  const extra = fields(item[owner]);
  check(extra['version'] === 1);
  const target = fields(item['target']);
  const part = selector(target);
  const body = fields(item['body']);
  check(body['type'] === 'TextualBody' && body['format'] === 'text/plain');
  const mark = {
    id: id.slice(uuid.length),
    source: decodeURIComponent(text(target['source'])),
    start: number(part['start']),
    end: number(part['end']),
    created: text(item['created']),
    color: text(extra['color']),
    prefix: text(extra['prefix']),
    suffix: text(extra['suffix']),
    exact: text(extra['exact']),
    comment: text(body['value']),
  };
  validate(mark);
  return mark;
}

function encode(mark: EpubMark, old?: Fields): Fields {
  const { id, created, source, start, end, comment, color, prefix, suffix, exact } = mark;
  const target = fields(old?.['target'] ?? {});
  const part = old === undefined ? {} : selector(target);
  return {
    ...old,
    id: uuid + id,
    type: 'Annotation',
    created,
    motivation: 'highlighting',
    target: {
      ...target,
      source: encodeURI(source),
      selector: [{ ...part, type: 'TextPositionSelector', start, end }],
    },
    body: {
      ...fields(old?.['body'] ?? {}),
      type: 'TextualBody',
      format: 'text/plain',
      value: comment,
    },
    [owner]: { ...fields(old?.[owner] ?? {}), version: 1, color, prefix, suffix, exact },
  };
}

interface Annotations {
  set: Fields | null;
  items: Fields[];
  marks: EpubMark[];
}

export function annotationData(input: string | null): Annotations {
  if (input === null) {
    return { set: null, items: [], marks: [] };
  }
  const set = safeJson(input);
  check(set['@context'] === context && set['type'] === 'AnnotationSet');
  fields(set['about']);
  if (owner in set) {
    check(fields(set[owner])['version'] === 1);
  }
  const values = set['items'];
  check(Array.isArray(values));
  const items = values.map(fields);
  const ids = new Set([text(set['id']).toLowerCase()]);
  const marks: EpubMark[] = [];
  for (const item of items) {
    const id = text(item['id']);
    check(id.length > 0 && !ids.has(id.toLowerCase()));
    ids.add(id.toLowerCase());
    if (owner in item) {
      marks.push(decode(item, id));
    }
  }
  return { set, items, marks };
}

function newSet(): Fields {
  return {
    '@context': context,
    id: uuid + crypto.randomUUID(),
    type: 'AnnotationSet',
    about: {},
    [owner]: { version: 1 },
  };
}
function emptySet(set: Fields): boolean {
  return (
    owner in set &&
    Object.keys(set).length === 6 &&
    Object.keys(fields(set[owner])).length === 1 &&
    Object.keys(fields(set['about'])).length === 0
  );
}

function same(mark: EpubMark, other: EpubMark): boolean {
  return (Object.keys(mark) as Array<keyof EpubMark>).every((key) => mark[key] === other[key]);
}

function updateItems(
  archive: EpubArchive,
  data: Annotations,
  pending: Map<string, EpubMark>,
): { items: Fields[]; changed: boolean } {
  const old = new Map(data.marks.map((mark) => [uuid + mark.id, mark]));
  const items: Fields[] = [];
  let changed = false;
  for (const item of data.items) {
    const id = text(item['id']);
    const original = old.get(id);
    if (original === undefined) {
      items.push(item);
      continue;
    }
    const replacement = pending.get(id);
    pending.delete(id);
    if (replacement !== undefined && same(original, replacement)) {
      items.push(item);
      continue;
    }
    changed = true;
    if (replacement !== undefined) {
      validate(replacement);
      check(original.source === replacement.source || archive.has(replacement.source));
      items.push(encode(replacement, item));
    }
  }
  return { items, changed };
}

export function mergeAnnotations(
  archive: EpubArchive,
  data: Annotations,
  marks: readonly EpubMark[],
): Uint8Array | null | undefined {
  const pending = new Map(marks.map((mark) => [uuid + mark.id, mark]));
  check(pending.size === marks.length);
  const { items, changed } = updateItems(archive, data, pending);
  if (!changed && pending.size === 0) {
    return undefined;
  }
  const set = data.set ?? newSet();
  const ids = new Set([
    text(set['id']).toLowerCase(),
    ...data.items.map((item) => text(item['id']).toLowerCase()),
  ]);
  for (const [id, mark] of pending) {
    validate(mark);
    check(archive.has(mark.source) && !ids.has(id.toLowerCase()));
    ids.add(id.toLowerCase());
    items.push(encode(mark));
  }
  if (items.length === 0 && emptySet(set)) {
    return null;
  }
  return new TextEncoder().encode(JSON.stringify({ ...set, items }));
}
