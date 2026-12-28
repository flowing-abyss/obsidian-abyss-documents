import { EPUB } from 'foliate-js/epub.js';
import { fromRange, joinIndir } from 'foliate-js/epubcfi.js';
import type { FoliateBook } from './book.js';
import { containerPath, type EpubArchive } from './epub-archive.js';

const policy =
  "default-src 'none'; script-src 'none'; img-src blob: data:; font-src blob: data:; style-src 'unsafe-inline' blob:; base-uri 'none'; form-action 'none'";
const forbidden = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'form',
  'foreignobject',
  'animate',
  'set',
  'animatetransform',
  'animatemotion',
  'audio',
  'video',
  'portal',
]);
const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';

function checkXml(source: string): string {
  if (/<!ENTITY\b|<\?xml-stylesheet\b/iu.test(source))
    throw new Error('Unsupported XML declarations.');
  return source;
}

export function safeMarkup(source: string, navigation = false): string {
  // Parse only detached XML. Preserve body text positions, including hidden script text.
  const doc = new DOMParser().parseFromString(checkXml(source), 'application/xml');
  if (doc.querySelector('parsererror') !== null) throw new Error('Invalid EPUB content document.');
  requireRoot(doc);
  const head = doc.querySelector('head');
  if (doc.documentElement.localName === 'html' && head === null)
    throw new Error('Missing document head.');
  for (const el of doc.querySelectorAll('*')) {
    const tag = el.localName.toLowerCase();
    if (removed(el, tag)) {
      replaceWithMarker(el);
      continue;
    }
    cleanAttributes(el, tag, navigation);
  }
  if (head !== null) {
    collectBodyStyles(doc, head);
    const csp = doc.createElementNS(htmlNamespace, 'meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', policy);
    head.prepend(csp);
  }
  return new XMLSerializer().serializeToString(doc.documentElement);
}

function replaceWithMarker(el: Element): void {
  const marker =
    el.namespaceURI === svgNamespace
      ? el.ownerDocument.createElementNS(svgNamespace, 'metadata')
      : el.ownerDocument.createElementNS(htmlNamespace, 'span');
  marker.setAttribute('hidden', '');
  marker.setAttribute('data-book-marker', el.localName);
  marker.textContent = el.textContent;
  el.replaceWith(marker);
}

// Keep CFI steps and quote offsets stable when Foliate rewrites URLs or a
// stylesheet between paragraphs is inlined or missing.
function collectBodyStyles(doc: Document, head: Element): void {
  for (const sheet of doc.querySelectorAll('body link, body style')) {
    replaceWithMarker(sheet);
    head.append(sheet);
  }
  if (doc.querySelector('[data-book-marker]') !== null) {
    const style = doc.createElementNS(htmlNamespace, 'style');
    style.textContent = '[hidden][data-book-marker]{display:none!important}';
    head.append(style);
  }
}

export async function openPublication(archive: EpubArchive): Promise<EPUB> {
  let initializing = true;
  const documents = new Set<string>();
  const book = new EPUB({
    loadText: async (name) => {
      const source = archive.text(archive.has(name) ? name : containerPath(name));
      if (source === null) return null;
      if (documents.has(name)) return safeMarkup(source);
      checkXml(source);
      return /<(?:html|svg)\b/iu.test(source) ? safeMarkup(source, initializing) : source;
    },
    loadBlob: async (name) => {
      const bytes = archive.read(name);
      return bytes !== null ? new Blob([Uint8Array.from(bytes)]) : null;
    },
    getSize: (name) => archive.getSize(name),
  });
  await book.init();
  initializing = false;
  for (const item of book.resources.manifest)
    if (['application/xhtml+xml', 'text/html', 'image/svg+xml'].includes(item.mediaType))
      documents.add(item.href);
  const readable = new Set(
    book.resources.manifest
      .filter((m) => m.mediaType === 'application/xhtml+xml')
      .map((m) => m.href),
  );
  if (book.sections.some((section) => !readable.has(section.id)))
    throw new Error('Unsupported chapter type.');

  const fixed = book.rendition.layout === 'pre-paginated';
  if (book.sections.length === 0 || book.sections.length !== book.resources.spine.length)
    throw new Error('Incomplete EPUB spine.');
  if (
    book.resources.spine.some(
      (x) =>
        x.properties?.includes(
          fixed ? 'rendition:layout-reflowable' : 'rendition:layout-pre-paginated',
        ) === true,
    )
  )
    throw new Error('Mixed EPUB layouts are unsupported.');
  book.transformTarget.addEventListener('load', (event) => {
    const detail = (event as CustomEvent<{ allow: boolean; isScript: boolean }>).detail;
    if (detail.isScript) detail.allow = false;
  });
  return book;
}

export function point(book: FoliateBook, index: number, visible?: Range): string {
  if (book.point !== undefined) return book.point(index, visible);
  const base = book.sections[index]?.cfi;
  if (base === undefined) throw new Error('Unknown chapter.');
  if (visible === undefined) return base;
  const range = visible.cloneRange();
  range.collapse(true);
  return joinIndir(base, fromRange(range));
}

export function offsets(range: Range): {
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
} {
  const doc = range.startContainer.ownerDocument;
  if (doc === null) throw new Error('Missing document.');
  const before = doc.createRange();
  before.selectNodeContents(doc.body);
  before.setEnd(range.startContainer, range.startOffset);
  const start = Array.from(before.toString()).length;
  const exact = range.toString();
  const end = start + Array.from(exact).length;
  const raw = Array.from(doc.body.textContent);
  return {
    start,
    end,
    exact,
    prefix: raw.slice(Math.max(0, start - 24), start).join(''),
    suffix: raw.slice(end, end + 24).join(''),
  };
}

export function textRange(doc: Document, start: number, end: number): Range {
  const walker = doc.createTreeWalker(doc.body, 4 | 8);
  const range = doc.createRange();
  let seen = 0;
  let started = false;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const chars = Array.from(node.textContent ?? '');
    const next = seen + chars.length;
    if (!started && start < next) {
      range.setStart(node, chars.slice(0, start - seen).join('').length);
      started = true;
    }
    if (started && end <= next) {
      range.setEnd(node, chars.slice(0, end - seen).join('').length);
      return range;
    }
    seen = next;
  }
  throw new RangeError('Selection is outside the chapter.');
}

function internalLink(el: Element, a: Attr): void {
  el.setAttribute('data-book-href', a.value);
  el.removeAttributeNode(a);
  el.setAttribute('tabindex', '0');
  const role = el.getAttribute('role');
  if (role !== 'doc-noteref' && role !== 'doc-backlink') el.setAttribute('role', 'link');
}

function cleanAttributes(el: Element, tag: string, navigation: boolean): void {
  for (const a of Array.from(el.attributes)) {
    const key = a.localName.toLowerCase();
    if (
      key.startsWith('on') ||
      [
        'contenteditable',
        'srcset',
        'ping',
        'action',
        'target',
        'download',
        'base',
        'srcdoc',
        'background',
      ].includes(key)
    ) {
      el.removeAttributeNode(a);
    } else if (['href', 'src', 'poster', 'data'].includes(key)) {
      const link = a.value.replace(/[\s\p{Cc}]/gu, '');
      if (/^(?:[a-z][\w+.-]*:|[/\\]{2})/iu.test(link)) el.removeAttributeNode(a);
      else if (tag === 'a' && !navigation) {
        internalLink(el, a);
      }
    }
  }
}

function removed(el: Element, tag: string): boolean {
  return (
    forbidden.has(tag) ||
    (tag === 'meta' && el.hasAttribute('http-equiv')) ||
    (tag === 'link' && el.getAttribute('rel') !== 'stylesheet')
  );
}

function requireRoot(doc: Document): void {
  const root = doc.documentElement;
  if (root.localName === 'svg') return;
  if (
    root.localName !== 'html' ||
    root.namespaceURI !== htmlNamespace ||
    root.firstElementChild?.localName !== 'head' ||
    root.lastElementChild?.localName !== 'body'
  )
    throw new Error('Missing document head or body.');
}
