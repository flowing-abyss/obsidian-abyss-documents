import type { BookTarget } from 'foliate-js/epub.js';

const xhtml = 'http://www.w3.org/1999/xhtml';
const xlink = 'http://www.w3.org/1999/xlink';
const tags = new Map([
  ['section', 'section'],
  ['p', 'p'],
  ['empty-line', 'br'],
  ['epigraph', 'blockquote'],
  ['annotation', 'aside'],
  ['poem', 'blockquote'],
  ['stanza', 'p'],
  ['v', 'span'],
  ['cite', 'blockquote'],
  ['text-author', 'p'],
  ['date', 'p'],
  ['strong', 'strong'],
  ['emphasis', 'em'],
  ['strikethrough', 's'],
  ['sub', 'sub'],
  ['sup', 'sup'],
  ['code', 'code'],
  ['table', 'table'],
  ['tr', 'tr'],
  ['td', 'td'],
  ['th', 'th'],
]);
const style = [
  'body>img,section>img{display:block;margin:auto;max-width:100%}',
  'h1,h2,h3,h4,h5,h6{text-align:center;line-height:1.25;break-after:avoid}',
  'h1{margin-block:2em}h2{font-size:1.45em;margin-block:1.5em 1em}',
  'h3,h4,h5,h6{font-size:1.15em;margin-block:1.25em .75em}',
  '.line,.verse{display:block}blockquote{margin-inline:1.5em}',
  'p{margin:0}p+p{text-indent:1.25em}.stanza{margin-block:1em;text-indent:0}',
  '.verse{padding-inline-start:1em;text-indent:-1em}.author{text-align:end}',
  'table{border-collapse:collapse}td,th{padding:.25em}',
  '[role="doc-noteref"]{font-size:.75em;vertical-align:super}',
  '[role="doc-footnote"] h2{text-align:start;font-size:1em}',
  // Keep the return control inside the column even when the frame has no outer gutter.
  '[role="doc-footnote"][data-abyss-note]{padding-inline-start:2.5em}',
  '[role="doc-footnote"][data-abyss-note]>.abyss-note-back{inset-inline:0 auto;width:2.25em;height:2em}',
  '[role="doc-footnote"]>.abyss-note-back::before{content:"↩"}',
].join('');

function href(node: Element): string {
  const value = node.getAttributeNS(xlink, 'href');
  return value?.startsWith('#') === true ? value : '';
}

const raster = new Map([
  ['image/png', 'iVBORw0KGgo'],
  ['image/jpeg', '/9j/'],
  ['image/gif', 'R0lGOD'],
  ['image/webp', 'UklGR'],
  ['image/bmp', 'Qk'],
]);

function imageData(binary: Element): { type: string; decoded: string } | null {
  const type = binary.getAttribute('content-type')?.toLowerCase() ?? '';
  const signature = raster.get(type);
  if (signature === undefined) return null;
  const data = binary.textContent.replace(/\s/gu, '');
  if (!data.startsWith(signature)) return null;
  try {
    return { type, decoded: atob(data) };
  } catch {
    return null;
  }
}

function imageSource(binary: Element): string | null {
  const data = imageData(binary);
  if (data === null) return null;
  const { type, decoded } = data;
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type }));
}

function tableSpans(node: Element, cell: Element): void {
  for (const name of ['colspan', 'rowspan']) {
    const count = node.getAttribute(name);
    if (count !== null && /^[1-9]\d{0,2}$/u.test(count)) cell.setAttribute(name, count);
  }
}

const classes = new Map([
  ['v', 'verse'],
  ['stanza', 'stanza'],
  ['date', 'author'],
  ['text-author', 'author'],
]);

function content(node: Element, doc: Document, notes: boolean): Element {
  const name = node.localName;
  const line = name === 'p' && node.parentElement?.localName === 'title';
  const el = doc.createElementNS(xhtml, line ? 'span' : (tags.get(name) ?? 'span'));
  const className = line ? 'line' : classes.get(name);
  if (className !== undefined) el.className = className;
  // A notes section can be a list of individually linked paragraphs.
  if (notes && node.matches('section,p[id]')) el.setAttribute('role', 'doc-footnote');
  if (['td', 'th'].includes(name)) tableSpans(node, el);
  return el;
}

interface Mode {
  notes: boolean;
  render: boolean;
}

export class Fb2Projection {
  private readonly images = new Map<string, Element | string | null>();
  private closed = false;
  constructor(
    private readonly root: Element,
    private readonly ids: WeakMap<Element, string>,
    private readonly targets: ReadonlyMap<string, BookTarget | null>,
  ) {
    for (const node of root.children) {
      if (
        node.localName === 'binary' &&
        node.namespaceURI === root.namespaceURI &&
        node.id !== ''
      ) {
        const key = `#${node.id}`;
        this.images.set(key, this.images.has(key) ? null : node);
      }
    }
  }

  hasImage(node: Element): boolean {
    const data = this.images.get(href(node));
    return data != null && (typeof data === 'string' || imageData(data) !== null);
  }

  imageUrl(node: Element): string | null {
    const key = href(node);
    const data = this.images.get(key);
    if (data == null || typeof data === 'string') return data ?? null;
    const url = imageSource(data);
    this.images.set(key, url);
    return url;
  }

  private image(node: Element, doc: Document, render: boolean): Element {
    // Search and mark verification only need the text and element order.
    const data = render ? this.imageUrl(node) : this.images.get(href(node));
    if (data == null) return doc.createElementNS(xhtml, 'span');
    const el = doc.createElementNS(xhtml, 'img');
    if (render && typeof data === 'string') el.setAttribute('src', data);
    el.setAttribute('alt', node.getAttribute('alt') ?? '');
    return el;
  }

  private link(node: Element, doc: Document, notes: boolean): Element {
    const address = href(node);
    if (this.targets.get(address) == null) return doc.createElementNS(xhtml, 'span');
    const el = doc.createElementNS(xhtml, 'a');
    el.setAttribute('data-book-href', address);
    el.setAttribute('tabindex', '0');
    let role = notes ? 'doc-backlink' : 'link';
    if (node.getAttribute('type') === 'note') role = 'doc-noteref';
    el.setAttribute('role', role);
    return el;
  }

  private element(node: Element, doc: Document, depth: number, { notes, render }: Mode): Element {
    if (node.namespaceURI !== this.root.namespaceURI) return doc.createElementNS(xhtml, 'span');
    const name = node.localName;
    if (name === 'image') return this.image(node, doc, render);
    if (name === 'a') return this.link(node, doc, notes);
    if (name === 'title' || name === 'subtitle') {
      const level = name === 'title' ? depth : depth + 1;
      const title = doc.createElementNS(xhtml, `h${Math.min(level, 6)}`);
      if (level > 6) title.setAttribute('aria-level', String(level));
      return title;
    }
    return content(node, doc, notes);
  }

  private project(node: Element, parent: Element, depth: number, mode: Mode): void {
    const doc = parent.ownerDocument;
    const level = node.localName === 'section' ? depth + 1 : depth;
    const el = this.element(node, doc, level, mode);
    const id = this.ids.get(node);
    if (id !== undefined) el.id = id;
    parent.append(el);
    for (const child of node.childNodes) {
      if (child.nodeType === 1) this.project(child as Element, el, level, mode);
      else if (child.nodeType === 3 || child.nodeType === 4) el.append(child.textContent ?? '');
    }
  }

  document(node: Element, id: string, mode: Mode): Document {
    if (this.closed) throw new Error('FB2 book closed.');
    const doc = this.root.ownerDocument.implementation.createDocument(xhtml, 'html');
    const head = doc.createElementNS(xhtml, 'head');
    const css = doc.createElementNS(xhtml, 'style');
    css.textContent = style;
    head.append(css);
    const body = doc.createElementNS(xhtml, 'body');
    body.setAttribute('data-book-source', id);
    doc.documentElement.append(head, body);
    this.project(node, body, 1, mode);
    if (body.textContent !== node.textContent)
      throw new Error('FB2 chapter text could not be preserved.');
    return doc;
  }

  destroy(): void {
    this.closed = true;
    for (const data of this.images.values()) {
      if (typeof data === 'string') URL.revokeObjectURL(data);
    }
    this.images.clear();
  }
}
