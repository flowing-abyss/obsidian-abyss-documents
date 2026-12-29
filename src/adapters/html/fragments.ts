import type { EpubMark } from '../foliate/epub-state.js';

type Span = { start: number; end: number; ids: string; color: string };
type Fragment = Span & { from: number; to: number };
type Probe = { offset: number; at: number };
type Publication = { html: string; doc: Document; project: (html: string) => Document };

function check(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Cannot safely map the HTML highlight to the original text.');
  }
}

// Only exact, text-only wrappers are candidates. Ownership still requires a
// complete regeneration and a native DOM comparison against the marked input.
export function stripFragments(html: string): string {
  const clean = html.replace(
    /<mark data-abyss-id="[\da-fA-F -]+" style="background-color:#[\da-fA-F]{6};color:inherit">((?:[^<]|<(?![a-zA-Z!/?]))+)<\/mark>/gu,
    '$1',
  );
  check(!/data-abyss-id[\t\n\f\r ]*=/iu.test(clean));
  return clean;
}

function spans(chars: string[], marks: readonly EpubMark[]): Span[] {
  const changes = marks.flatMap((m, i) => {
    const prefix = Array.from(m.prefix).length;
    const suffix = Array.from(m.suffix).length;
    check(m.source === 'body');
    check(prefix === Math.min(24, m.start) && suffix === Math.min(24, chars.length - m.end));
    check(chars.slice(m.start - prefix, m.end + suffix).join('') === m.prefix + m.exact + m.suffix);
    return [
      { at: m.start, i, add: true },
      { at: m.end, i, add: false },
    ];
  });
  const result: Span[] = [];
  const active = new Set<number>();
  let start = 0;
  let budget = 0;
  for (const { at, i, add } of changes.sort((a, b) => a.at - b.at)) {
    if (at > start && active.size > 0) {
      budget += active.size;
      check(budget <= 1_000_000);
      const current = [...active].sort((a, b) => a - b).map((index) => marks[index] as EpubMark);
      const ids = current.map((m) => m.id).join(' ');
      const last = current[current.length - 1] as EpubMark;
      result.push({ start, end: at, ids, color: last.color });
    }
    if (add) {
      active.add(i);
    } else {
      active.delete(i);
    }
    start = at;
  }
  return result;
}

// The parser may discard a leading newline in pre or leading whitespace
// before body. Only include the part that survived in the parsed text.
function includeWhitespace(html: string, probe: Probe, chars: string[]): Probe {
  let { offset, at } = probe;
  while (offset > 0 && at > 0) {
    const c = html.charAt(at - 1);
    if (!/[\t\n\f\r ]/u.test(c) || chars[offset - 1] !== (c === '\r' ? '\n' : c)) {
      break;
    }
    at -= c === '\n' && html.charAt(at - 2) === '\r' ? 2 : 1;
    offset--;
  }
  return { offset, at };
}

// Inject only into a disposable parse. Even tokens in attributes, scripts
// or malformed markup are harmless guesses until checked against both DOMs.
function probes({ html, project }: Publication, chars: string[]): Probe[] {
  const token = crypto.randomUUID();
  const marked = html.replace(
    /(?:^|>)[\t\n\f\r ]*(?=[^\t\n\f\r ])(?!<[a-zA-Z!/?])/gu,
    (before: string, index: number) => `${before}${token}${index + before.length}:`,
  );
  const body = project(marked).body.textContent;
  const pattern = new RegExp(`${token}(\\d+):`, 'gu');
  const result: Probe[] = [];
  let previous = 0;
  let offset = 0;
  for (const match of body.matchAll(pattern)) {
    offset += Array.from(body.slice(previous, match.index)).length;
    result.push(includeWhitespace(html, { offset, at: Number(match[1]) }, chars));
    previous = match.index + match[0].length;
  }
  check(body.replace(pattern, '') === chars.join(''));
  return result;
}

// Native HTML parsing accounts for named and numeric references, including
// two-code-point expansions. There is no byte boundary inside one reference.
function boundaries(raw: string, doc: Document): number[] {
  const result = [0];
  const range = doc.createRange();
  range.selectNodeContents(doc.createElement('textarea'));
  const tokens = /&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][\da-zA-Z]{0,31});?|\r\n|./gsu;
  for (const match of raw.matchAll(tokens)) {
    const part = match[0];
    const end = match.index + part.length;
    if (part.startsWith('&') && part.length > 1) {
      // eslint-disable-next-line no-unsanitized/method -- Only a character reference token, never markup.
      const decoded = range.createContextualFragment(part).textContent;
      const length = Array.from(decoded).length;
      const extra = Array.from({ length: length - 1 }, (_, i) =>
        decoded === part ? match.index + 1 + i : -1,
      );
      result.push(...extra);
    }
    result.push(end);
  }
  return result;
}

function sliceRun(run: Span, { offset, at }: Probe, stop: number, map: number[]): Fragment {
  const start = Math.max(offset, run.start);
  const end = Math.min(stop, run.end);
  const from = map[start - offset] as number;
  const to = map[end - offset] as number;
  check(from >= 0 && to > from);
  return { ...run, start, end, from: at + from, to: at + to };
}

function sourceEnd(html: string, at: number, next: Probe | undefined): number {
  const limit = next !== undefined && next.at > at ? next.at : html.length;
  // In HTML data, '<' is text unless followed by a tag or declaration opener.
  const tag = html.slice(at, limit).search(/<[a-zA-Z!/?]/u);
  return tag === -1 ? limit : at + tag;
}

interface SourceRun {
  probe: Probe;
  stop: number;
  map: number[];
}

function intersect(
  runs: Span[],
  start: number,
  { probe, stop, map }: SourceRun,
  result: Fragment[],
): number {
  let next = start;
  while (next < runs.length) {
    const run = runs[next] as Span;
    if (run.start >= stop) {
      break;
    }
    if (run.end > probe.offset) {
      result.push(sliceRun(run, probe, stop, map));
    }
    if (run.end > stop) {
      break;
    }
    next++;
  }
  return next;
}

// The clean detached document is immutable and shared across verified saves.
const locationsByDocument = new WeakMap<Document, Probe[]>();

function fragments(publication: Publication, chars: string[], runs: Span[]): Fragment[] {
  const locations = locationsByDocument.get(publication.doc) ?? probes(publication, chars);
  locationsByDocument.set(publication.doc, locations);
  const result: Fragment[] = [];
  let next = 0;
  for (const [index, probe] of locations.entries()) {
    const following = locations[index + 1];
    const limit = following?.offset ?? chars.length;
    const first = runs[next];
    if (first === undefined || first.start >= limit) {
      continue;
    }
    const raw = publication.html.slice(probe.at, sourceEnd(publication.html, probe.at, following));
    const map = boundaries(raw, publication.doc);
    const stop = Math.min(limit, probe.offset + map.length - 1);
    next = intersect(runs, next, { probe, stop, map }, result);
  }
  return result;
}

function verifyCoverage(chars: string[], runs: Span[], parts: Fragment[], expected: number): void {
  const covered = new Set<string>();
  let i = 0;
  let size = 0;
  for (const run of runs) {
    let cursor = run.start;
    while (i < parts.length) {
      const part = parts[i] as Fragment;
      if (part.start >= run.end) {
        break;
      }
      check(chars.slice(cursor, part.start).join('').trim() === '');
      cursor = part.end;
      size += part.ids.length + 100;
      check(size <= 64 * 1024 * 1024);
      for (const id of part.ids.split(' ')) {
        covered.add(id);
      }
      i++;
    }
    check(chars.slice(cursor, run.end).join('').trim() === '');
  }
  check(covered.size === expected);
}

function checkWrapper(el: Element, part: Fragment | undefined, start: number, end: number): void {
  check(el.localName === 'mark' && el.namespaceURI === 'http://www.w3.org/1999/xhtml');
  check(el.childNodes.length === 1 && el.closest('svg,math,noscript,select,template') === null);
  check(part?.start === start && part.end === end && el.getAttribute('data-abyss-id') === part.ids);
}

function verifyDom(doc: Document, parts: Fragment[], clean: Document): void {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let index = 0;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const start = offset;
    offset += Array.from(node.textContent ?? '').length;
    const el = node.parentElement;
    if (el?.hasAttribute('data-abyss-id') === true) {
      checkWrapper(el, parts[index++], start, offset);
    }
  }
  const wrappers = doc.querySelectorAll('[data-abyss-id]');
  check(index === parts.length && wrappers.length === index);
  for (const el of Array.from(wrappers)) {
    el.replaceWith(...Array.from(el.childNodes));
  }
  doc.normalize();
  check(doc.isEqualNode(clean));
}

export function renderFragments(
  publication: Publication,
  marks: readonly EpubMark[],
): { html: string; verify: (doc: Document) => void } {
  const chars = Array.from(publication.doc.body.textContent);
  const runs = spans(chars, marks);
  const parts = fragments(publication, chars, runs);
  verifyCoverage(chars, runs, parts, marks.length);
  let previous = 0;
  const chunks: string[] = [];
  for (const part of [...parts].sort((a, b) => a.from - b.from)) {
    check(previous <= part.from);
    chunks.push(
      publication.html.slice(previous, part.from),
      `<mark data-abyss-id="${part.ids}" style="background-color:${part.color};color:inherit">`,
      publication.html.slice(part.from, part.to),
      '</mark>',
    );
    previous = part.to;
  }
  const html = chunks.join('') + publication.html.slice(previous);
  check(stripFragments(html) === publication.html);
  return {
    html,
    verify: (doc) => {
      verifyDom(doc, parts, publication.doc);
    },
  };
}
