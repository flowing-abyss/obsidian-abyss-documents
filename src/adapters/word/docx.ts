import { extract, indexZip, type Entry } from '../foliate/epub-zip.js';

const namespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  // eslint-disable-next-line sonarjs/no-clear-text-protocols -- Strict OOXML namespace, never fetched.
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const omitted = new Set([
  'del',
  'moveFrom',
  'instrText',
  'delText',
  'drawing',
  'pict',
  'object',
  'fldData',
  'rPr',
  'pPr',
]);

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error('Unsupported or invalid Word document.');
}

function documentPart(entry: Entry, name: string): Element {
  check(entry.size <= 12 * 1024 * 1024);
  const bytes = extract(entry);
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  check(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/iu.test(xml));
  const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
  check(root.localName === name && namespaces.has(root.namespaceURI ?? ''));
  return root;
}

function visible(el: Element, ns: string): boolean {
  if (el.namespaceURI !== ns || omitted.has(el.localName)) return false;
  if (el.localName === 'footnote' || el.localName === 'endnote')
    return (el.getAttributeNS(ns, 'type') ?? 'normal') === 'normal';
  if (el.localName !== 'r') return true;
  return !Array.from(el.getElementsByTagNameNS(ns, 'vanish')).some(
    (prop) => !['false', '0', 'off'].includes(prop.getAttributeNS(ns, 'val') ?? 'true'),
  );
}

function leafText(el: Element): string {
  if (el.localName === 't') return el.textContent;
  return el.localName === 'tab' ? '\t' : '\n';
}

function separator(name: string, out: string[]): void {
  if (name === 'p') out.push('\n');
  if (name === 'tc' || name === 'tr') {
    if (out[out.length - 1] === (name === 'tc' ? '\n' : '\t')) out.pop();
    out.push(name === 'tc' ? '\t' : '\n');
  }
}

function collect(el: Element, out: string[], depth: number): void {
  check(depth < 80);
  const name = el.localName;
  if (name === 't' || name === 'tab' || name === 'br' || name === 'cr') {
    out.push(leafText(el));
    return;
  }
  const ns = el.namespaceURI ?? '';
  for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (visible(child, ns)) collect(child, out, depth + 1);
  }
  separator(name, out);
}

export function readDocx(bytes: Uint8Array): string {
  check(bytes.length <= 64 * 1024 * 1024);
  const { entries } = indexZip(bytes, 'docx');
  check(entries.has('word/document.xml'));
  const out: string[] = [];
  for (const name of ['document', 'footnotes', 'endnotes']) {
    const entry = entries.get(`word/${name}.xml`);
    if (entry !== undefined) collect(documentPart(entry, name), out, 0);
  }
  const text = out.join('').trimEnd();
  check(text.length > 0);
  return text;
}
