import { hiddenBookContent } from './book.js';
import type { MobiSource } from './mobi-source.js';

const xhtml = 'http://www.w3.org/1999/xhtml';
const tags = new Set(
  'a abbr address article aside b bdi bdo blockquote br caption cite code dd del div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li main mark ol p pre q rp rt ruby s samp section small span strong sub sup table tbody td tfoot th thead tr u ul wbr'.split(
    ' ',
  ),
);
const omit = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'template',
  'noscript',
  'audio',
  'video',
  'form',
  'svg',
  'math',
  'head',
  'title',
]);
const style = [
  'img{max-width:100%;height:auto}blockquote{margin:.5em 1em}',
  'p{margin:.45em 0}table{border-collapse:collapse}td,th{padding:.25em}',
  'h1,h2,h3,h4,h5,h6{line-height:1.25;break-after:avoid}',
  '[data-abyss-note]{padding-inline-start:2em}[data-abyss-note]>.abyss-note-back{inset-inline:0 auto;width:2em}',
  '[data-abyss-note]>.abyss-note-back::before{content:"↩"}',
].join('');

function resource(element: Element): number {
  const id = element.getAttribute('recindex');
  if (id !== null) return Number(id) - 1;
  const embed = /^kindle:embed:([0-9a-v]+)(?:\?.*)?$/iu.exec(element.getAttribute('src') ?? '');
  return Number.parseInt(embed?.[1] ?? '', 32) - 1;
}

function reference(element: Element): string | null {
  const offset = element.getAttribute('filepos');
  if (offset !== null && /^\d+$/u.test(offset)) return `filepos:${offset}`;
  const href = element.getAttribute('href')?.toLowerCase() ?? '';
  return /^kindle:pos:fid:[0-9a-v]+:off:[0-9a-v]+$/u.test(href) ? href : null;
}

function imageType(bytes: Uint8Array): string | null {
  const signature = Array.from(bytes.subarray(0, 3)).join(',');
  if (signature === '255,216,255') return 'image/jpeg';
  if (signature === '137,80,78' && bytes[3] === 71) return 'image/png';
  if (signature === '71,73,70') return 'image/gif';
  return null;
}

// Keep only views into the original PalmDB until a section is requested.
// Repeated references in one chapter share a single object URL.
export class ChapterImages {
  private readonly images = new Map<number, { data: Uint8Array; type: string; nodes: Element[] }>();
  private readonly urls = new Map<number, string>();

  add(node: Element, index: number, source: MobiSource): boolean {
    let image = this.images.get(index);
    if (image === undefined) {
      const data = source.resource(index);
      if (data === undefined) return false;
      const type = imageType(data);
      if (type === null) return false;
      image = { data, type, nodes: [] };
      this.images.set(index, image);
    }
    image.nodes.push(node);
    return true;
  }

  load(): void {
    for (const [id, { data, type, nodes }] of this.images) {
      if (this.urls.has(id)) continue;
      const url = URL.createObjectURL(new Blob([Uint8Array.from(data)], { type }));
      this.urls.set(id, url);
      for (const node of nodes) node.setAttribute('src', url);
    }
  }

  unload(): void {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}

export class MobiProjection {
  readonly links = new Map<string, string>();
  constructor(private readonly source: MobiSource) {}
  private link(source: Element, dest: Element): void {
    const href = reference(source);
    if (href === null) return;
    dest.setAttribute('data-book-href', href);
    dest.setAttribute('tabindex', '0');
    const note =
      source.closest('sup') !== null ||
      source.querySelector('sup') !== null ||
      /^\[\d{1,4}\]$/u.test(source.textContent.trim());
    dest.setAttribute('role', note ? 'doc-noteref' : 'link');
    this.links.set(href, source.textContent.trim());
  }
  private copy(source: Element, parent: Element, images: ChapterImages): void {
    const doc = parent.ownerDocument;
    for (const node of source.childNodes) {
      if (node.nodeType === 3 || node.nodeType === 4) {
        parent.append(doc.createTextNode(node.textContent ?? ''));
        continue;
      }
      if (node.nodeType !== 1) continue;
      const child = node as Element;
      const el = this.element(child, doc, images);
      if (el === null) continue;
      parent.append(el);
      this.copy(child, el, images);
    }
  }
  private element(child: Element, doc: Document, images: ChapterImages): Element | null {
    const name = child.localName.toLowerCase();
    if (omit.has(name)) return null;
    const el = doc.createElementNS(xhtml, tags.has(name) ? name : 'span');
    if (name === 'img' && !images.add(el, resource(child), this.source)) return null;
    if (name === 'a') this.link(child, el);
    if (child.matches(hiddenBookContent)) el.setAttribute('hidden', '');
    // KF8 fragment selectors can use any of id, name and aid.
    for (const attr of ['id', 'name', 'aid', 'dir', 'lang', 'alt', 'colspan', 'rowspan', 'align']) {
      const value = child.getAttribute(attr);
      if (value !== null) el.setAttribute(attr, value);
    }
    return el;
  }
  project(source: Document, id: string): { node: Element; images: ChapterImages } {
    const body = source.querySelector('body');
    if (body === null) throw new Error('Invalid MOBI chapter.');
    const doc = source.implementation.createHTMLDocument('');
    const sheet = doc.createElement('style');
    sheet.textContent = style;
    doc.head.append(sheet);
    doc.body.setAttribute('data-book-source', id);
    doc.body.dir = body.getAttribute('dir') ?? source.documentElement.dir;
    const root = doc.createElement('section');
    doc.body.append(root);
    const images = new ChapterImages();
    this.copy(body, root, images);
    return { node: root, images };
  }
}
