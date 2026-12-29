import { invertedEffects } from '@codemirror/commands';
import {
  EditorState,
  StateEffect,
  StateField,
  type Extension,
  type Text,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';

// One code unit per line break lets history share unchanged slices, even in long books.
const crlf = 'B';
const restore = StateEffect.define<string>();

function preferredEnding(breaks: string): string {
  const counts = new Map<string, number>();
  for (const code of breaks) counts.set(code, (counts.get(code) ?? 0) + 1);
  let best = '\n',
    max = 0;
  for (const [code, n] of counts) {
    if (n > max) {
      best = code;
      max = n;
    }
  }
  return best;
}

function applyBreaks(breaks: string, tr: Transaction, preferred: string): string {
  let restored: string | undefined;
  for (const effect of tr.effects) if (effect.is(restore)) restored = effect.value;
  if (restored !== undefined) return restored;
  const doc = tr.startState.doc;
  let start = 0,
    result = '';
  tr.changes.iterChanges((...[from, to, , , insert]) => {
    if (from === to && insert.lines === 1) return;
    const left = doc.lineAt(from).number - 1;
    const right = doc.lineAt(to).number - 1;
    if (left === right && insert.lines === 1) return;
    result += breaks.slice(start, left) + preferred.repeat(insert.lines - 1);
    start = right;
  });
  return result + breaks.slice(start);
}

function splitsPair(doc: Text, pos: number): boolean {
  return pos > 0 && /[\ud800-\udbff]/u.test(doc.sliceString(pos - 1, pos));
}

function filterChange(tr: Transaction): TransactionSpec | readonly TransactionSpec[] {
  if (!tr.docChanged) return tr;
  if (tr.startState.readOnly) return [];
  const edit = { valid: true, changed: false };
  const doc = tr.startState.doc;
  tr.changes.iterChanges((...[from, to, , , insert]) => {
    if (
      splitsPair(doc, from) ||
      splitsPair(doc, to) ||
      /(?![\t\n\r\f])[\p{Cc}\p{Cs}]/u.test(insert.toString())
    )
      edit.valid = false;
    if (insert.length !== to - from || !doc.slice(from, to).eq(insert)) edit.changed = true;
  });
  if (!edit.valid) return [];
  return edit.changed ? tr : { selection: tr.newSelection };
}

export function lineEndings(text: string): {
  extension: Extension;
  snapshot: (state: EditorState) => () => string;
} {
  const initial = (text.match(/\r\n?|\n/gu) ?? []).map((b) => (b === '\r\n' ? crlf : b)).join('');
  const preferred = preferredEnding(initial);
  const field = StateField.define<string>({
    create: () => initial,
    update: (value, tr) => (tr.docChanged ? applyBreaks(value, tr, preferred) : value),
  });
  return {
    extension: [
      field,
      EditorState.transactionFilter.of(filterChange),
      invertedEffects.of((tr) => (tr.docChanged ? [restore.of(tr.startState.field(field))] : [])),
    ],
    snapshot(state: EditorState) {
      const doc = state.doc;
      const breaks = state.field(field);
      return () => {
        let i = 0;
        return doc.toString().replace(/\n/gu, (_match: string, offset: number, text: string) => {
          const code = breaks.charAt(i++);
          // A bare CR next to a bare LF would reopen as one line break.
          if (code === '\n' && breaks.charAt(i - 2) === '\r' && text[offset - 1] === '\n')
            return '\r\n';
          return code === crlf ? '\r\n' : code;
        });
      };
    },
  };
}
