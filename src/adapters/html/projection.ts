// Parse with no browsing context. Only the cleaned nodes cross into the
// sandbox, whose CSP independently limits image, font and CSS fetches.
const remove = [
  'script',
  'noscript',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'portal',
  'fencedframe',
  'base',
  'meta',
  'link',
  'template',
  'foreignObject',
  'animate',
  'animateMotion',
  'animateTransform',
  'set',
  'audio',
  'video',
  'source',
  'track',
  'canvas',
  'noembed',
  'xmp',
  'plaintext',
].join(',');
const unsafe = new Set([
  'action',
  'formaction',
  'form',
  'srcset',
  'imagesrcset',
  'ping',
  'poster',
  'background',
  'srcdoc',
  'manifest',
  'profile',
  'autofocus',
  'autoplay',
  'contenteditable',
  'accesskey',
  'download',
  'target',
  'tabindex',
  'data-book-href',
  'data-abyss-label',
  'popover',
  'popovertarget',
  'commandfor',
  'is',
  'nonce',
]);

function keepReference(tag: string, value: string): boolean {
  if (value.startsWith('#')) return tag === 'use' || tag === 'image';
  return tag === 'image' && /^data:image\//iu.test(value);
}

function keepAttribute(attr: Attr, tag: string): boolean {
  const name = attr.localName.toLowerCase();
  if (name === 'href') return keepReference(tag, attr.value);
  if (name === 'src') return tag === 'img' && /^data:image\//iu.test(attr.value);
  return !name.startsWith('on') && !unsafe.has(name);
}

function cleanElement(element: Element): void {
  const tag = element.localName;
  const href = element.getAttribute('href');
  for (const attr of Array.from(element.attributes)) {
    if (!keepAttribute(attr, tag)) element.removeAttributeNode(attr);
  }
  if (tag === 'a' && href?.startsWith('#') === true) {
    element.setAttribute('data-book-href', href);
    element.setAttribute('role', 'link');
    element.setAttribute('tabindex', '0');
  }
  if (element.matches('button,textarea,select,input')) element.setAttribute('disabled', '');
}

function checkEncoding(doc: Document): void {
  for (const meta of doc.querySelectorAll<HTMLMetaElement>(
    'meta[charset],meta[http-equiv="content-type" i]',
  )) {
    const encoding =
      meta.getAttribute('charset') ?? /charset\s*=\s*["']?([^;"'\s]+)/iu.exec(meta.content)?.[1];
    if (encoding !== undefined && !/^utf-?8$/iu.test(encoding.trim()))
      throw new Error('Only UTF-8 HTML snapshots are supported.');
  }
}

export function projectHtml(html: string): Document {
  const detached = new DOMParser().parseFromString(html, 'text/html');
  checkEncoding(detached);
  for (const node of detached.querySelectorAll(remove)) node.remove();
  for (const form of detached.querySelectorAll('form')) form.replaceWith(...form.childNodes);
  for (const node of detached.querySelectorAll('*')) cleanElement(node);
  for (const style of detached.querySelectorAll('body style')) detached.head.append(style);
  detached.normalize();
  return detached;
}
