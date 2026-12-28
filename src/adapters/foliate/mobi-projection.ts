import type { MOBI } from 'foliate-js/mobi.js';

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

export class MobiProjection {
  readonly links = new Map<string, string>();
  private readonly images = new Map<number, string | null>();
  constructor(private readonly parser: MOBI) {}
  private async image(index: number): Promise<string | null> {
    if (!Number.isSafeInteger(index) || index < 0) return null;
    const cached = this.images.get(index);
    if (cached !== undefined) return cached;
    let url = null;
    try {
      const raw = await this.parser.loadResource(index);
      const type = imageType(new Uint8Array(raw));
      if (type !== null) url = URL.createObjectURL(new Blob([raw], { type }));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // A missing illustration must not hide the rest of the chapter.
    }
    this.images.set(index, url);
    return url;
  }
  private link(source: Element, dest: Element): void {
    const href = reference(source);
    if (href === null) return;
    dest.setAttribute('data-book-href', href);
    dest.setAttribute('tabindex', '0');
    const note = source.closest('sup') !== null || /^\[\d{1,4}\]$/u.test(source.textContent.trim());
    dest.setAttribute('role', note ? 'doc-noteref' : 'link');
    this.links.set(href, source.textContent.trim());
  }
  private async copy(source: Element, parent: Element): Promise<void> {
    const doc = parent.ownerDocument;
    for (const node of source.childNodes) {
      if (node.nodeType === 3 || node.nodeType === 4) {
        parent.append(doc.createTextNode(node.textContent ?? ''));
        continue;
      }
      if (node.nodeType !== 1) continue;
      const child = node as Element;
      const el = await this.element(child, doc);
      if (el === null) continue;
      parent.append(el);
      await this.copy(child, el);
    }
  }
  private async element(child: Element, doc: Document): Promise<Element | null> {
    const name = child.localName.toLowerCase();
    if (omit.has(name)) return null;
    const el = doc.createElementNS(xhtml, tags.has(name) ? name : 'span');
    if (name === 'img') {
      const url = await this.image(resource(child));
      if (url === null) return null;
      el.setAttribute('src', url);
    }
    if (name === 'a') this.link(child, el);
    // KF8 fragment selectors can use any of id, name and aid.
    for (const attr of ['id', 'name', 'aid', 'dir', 'lang', 'alt', 'colspan', 'rowspan', 'align']) {
      const value = child.getAttribute(attr);
      if (value !== null) el.setAttribute(attr, value);
    }
    return el;
  }
  async project(source: Document, id: string): Promise<Element> {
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
    await this.copy(body, root);
    return root;
  }
  destroy(): void {
    for (const url of this.images.values()) if (url !== null) URL.revokeObjectURL(url);
    this.images.clear();
  }
}
