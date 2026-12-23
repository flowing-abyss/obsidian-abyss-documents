import { moment } from 'obsidian';

export const ANNOTATION_VARIABLES = {
  title: 'Color meaning or annotation type',
  quote: 'Selected text',
  image: 'Embedded PNG of a selected area',
  comment: 'Annotation comment',
  link: 'Link to the annotation',
  color: 'Hex color, including #',
  colorName: 'Color name in your palette',
  meaning: 'Meaning in your palette',
  type: 'Annotation type',
  file: 'Document name without the extension',
  path: 'Document path in the vault',
  page: 'Page number, starting at 1',
  id: 'PDF annotation ID',
  author: 'Annotation author',
  created: 'Creation date and time',
  updated: 'Last edit date and time',
};

type Variable = keyof typeof ANNOTATION_VARIABLES;
type Values = Readonly<Record<Variable, string>>;
const DATE_FORMAT = 'MMM D, YYYY, HH:mm';

function variable(name: string): Variable {
  if (!Object.prototype.hasOwnProperty.call(ANNOTATION_VARIABLES, name))
    throw new Error(`Unknown variable “${name}”.`);
  return name as Variable;
}

function formatDate(value: string, filters: string[]): string {
  let pattern = DATE_FORMAT;
  if (filters[0]?.startsWith('date:') === true) {
    const match = /^date:\s*"([^"]+)"$/u.exec(filters.shift() ?? '');
    if (match?.[1] === undefined) throw new Error('Use date:"YYYY-MM-DD" to format dates.');
    pattern = match[1];
  }
  return value.length === 0 ? '' : moment.utc(value).local().format(pattern);
}

// Quoted literals and date formats can contain both template operators.
function splitExpression(source: string, separator: '|' | '??'): string[] {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '"') quoted = !quoted;
    if (!quoted && source.startsWith(separator, i)) {
      parts.push(source.slice(start, i).trim());
      i += separator.length - 1;
      start = i + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts;
}

// PDF.js reports the end of each printed line, even in the middle of a sentence.
// Only reflow prose. Keep explicit Markdown breaks and block boundaries intact.
function isProse(line: string): boolean {
  if (/^(?:\t| {4})/u.test(line)) return false;
  const text = line.trim();
  if (text === '' || /^(?:>|\[\^[^\]]+\]:)/u.test(text)) return false;
  if (/^[—–]\s+[\p{Lu}«“]/u.test(text)) return false;
  if (text.replace(/\[\[[^[\]]*\]\]/gu, '').includes('|')) return false;
  if (/^(?:#{1,6}|[-+*•]|\d{1,9}[.)])(?:\s|$)/u.test(text)) return false;
  return !/^(?:-{3,}|={3,}|\*{3,}|_{3,})$/u.test(text);
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function wordSeparator(left: string, right: string): string {
  if (/[\p{L}\p{N}][-‐‑]$/u.test(left) || /[([{«]$/u.test(left) || /^[,.:;!?)\]}»]/u.test(right))
    return '';
  return CJK.test(left.slice(-1)) && CJK.test(right.charAt(0)) ? '' : ' ';
}

function appendLine(output: string[], line: string, fenced: boolean): void {
  if (output.length > 0) output.push('\n');
  output.push(!fenced && line.trim() === '' ? '' : line);
}

function appendContinuation(output: string[], line: string): void {
  const previous = (output.pop() ?? '').trimEnd();
  const next = line.trimStart();
  if (previous.endsWith('\u00ad')) output.push(previous.slice(0, -1), next);
  else output.push(previous, wordSeparator(previous, next), next);
}

function nextFence(fence: string, line: string): string {
  const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
  if (marker === undefined) return fence;
  if (fence === '') return marker;
  return marker.startsWith(fence) && line.trim() === marker ? '' : fence;
}

export function unwrapLines(text: string): string {
  if (!/[\r\n]/u.test(text)) return text;
  const output: string[] = [];
  let fence = '';
  let wrap = false;
  for (const raw of text.split(/\r\n?|\n/u)) {
    const before = fence;
    fence = nextFence(fence, raw);
    const fenced = before !== '' || fence !== '';
    const prose = !fenced && isProse(raw);
    if (wrap && prose) appendContinuation(output, raw);
    else appendLine(output, raw, fenced);
    wrap = prose && !/(?: {2}|\\)$/u.test(raw);
  }
  return output.join('');
}

function filterText(value: string, filter: string): string {
  if (filter === 'unwrap') return unwrapLines(value);
  if (filter !== 'blockquote') throw new Error(`Unknown filter “${filter}”.`);
  return value.length === 0 ? '' : `> ${continueQuote(value, '> ')}`;
}

function formatValue(expression: string, values?: Values): string {
  if (/^"[^"]*"$/u.test(expression)) return expression.slice(1, -1);
  const [name = '', ...filters] = splitExpression(expression, '|');
  const key = variable(name);
  let value = values?.[key] ?? '';
  if (key === 'created' || key === 'updated') value = formatDate(value, filters);
  return filters.reduce(filterText, value);
}

function quotePrefix(text: string): string {
  return /^[ \t]*>[> \t]*/u.exec(text)?.[0] ?? '';
}

function continueQuote(text: string, prefix: string): string {
  const lines = text.split(/\r\n?|\n/u);
  return lines
    .map((line, i) => {
      if (i === 0) return line;
      return line.length === 0 ? prefix.trimEnd() : prefix + line;
    })
    .join('\n');
}

interface Condition {
  readonly parent: boolean;
  readonly matched: boolean;
  alternate: boolean;
}

class TemplateRenderer {
  private readonly conditions: Condition[] = [];
  private active = true;
  constructor(private readonly values?: Values) {}

  private branch(tag: string): void {
    if (tag.startsWith('if ')) {
      const key = variable(tag.slice(3).trim());
      const matched = Boolean(this.values?.[key].trim());
      this.conditions.push({ parent: this.active, matched, alternate: false });
      this.active = this.active && matched;
      return;
    }
    const last = this.conditions[this.conditions.length - 1];
    if (last === undefined) throw new Error(`Unexpected “${tag}”.`);
    if (tag === 'endif') {
      this.active = last.parent;
      this.conditions.pop();
      return;
    }
    if (tag !== 'else' || last.alternate) throw new Error('Expected else or endif.');
    last.alternate = true;
    this.active = last.parent && !last.matched;
  }

  private expand(expression: string, prefix: string): string {
    const choices = splitExpression(expression, '??').map((term) => formatValue(term, this.values));
    return continueQuote(choices.find((value) => value.trim().length > 0) ?? '', prefix);
  }

  private fragment(part: string, prefix: string): string {
    if (part.startsWith('{%') && part.endsWith('%}')) {
      this.branch(part.slice(2, -2).trim());
      return '';
    }
    if (part.startsWith('{{') && part.endsWith('}}')) {
      const value = this.expand(part.slice(2, -2), prefix);
      return this.active ? value : '';
    }
    if (part.includes('{{') || part.includes('{%')) throw new Error('Unclosed template tag.');
    return this.active ? part : '';
  }

  private line(source: string): string | null {
    // Parse only the template. User text may itself contain tags or newlines.
    const fragments = source.split(/(\{\{[^{}]*\}\}|\{%[^{}]*%\})/u);
    let output = '';
    let prefix: string | undefined;
    for (const part of fragments) {
      // Ignore conditional tags, and never infer nesting from expanded user text.
      if (prefix === undefined && this.active && part.startsWith('{{'))
        prefix = quotePrefix(output);
      output += this.fragment(part, prefix ?? '');
    }
    // Standalone control tags must not introduce blank lines into a callout.
    if (output.trim().length === 0 && (fragments.length > 1 || !this.active)) return null;
    return output;
  }

  render(template: string): string {
    const lines = template.split(/\r\n?|\n/u).map((line) => this.line(line));
    if (this.conditions.length > 0) throw new Error('Missing {% endif %}.');
    return lines.filter((line) => line !== null).join('\n');
  }
}

export function annotationTemplateError(template: string): string | null {
  if (template.trim().length === 0) return 'Enter an annotation template.';
  try {
    new TemplateRenderer().render(template);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

export function formatAnnotation(template: string, values: Values): string {
  return new TemplateRenderer(values).render(template);
}
