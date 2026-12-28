// The host also disallows blob: stylesheets inside srcdoc. Foliate has
// already resolved the book's asset URLs. Only inline its local CSS blobs.
async function inlineStylesheet(link: Element): Promise<void> {
  const href = link.getAttribute('href');
  if (href?.startsWith('blob:') !== true) {
    link.remove();
    return;
  }
  const response = await window.fetch(href);
  if (response.headers.get('content-type') !== 'text/css') {
    link.remove();
    return;
  }
  const style = link.ownerDocument.createElementNS('http://www.w3.org/1999/xhtml', 'style');
  for (const attr of ['media', 'title', 'id']) {
    const value = link.getAttribute(attr);
    if (value !== null) style.setAttribute(attr, value);
  }
  style.textContent = await response.text();
  link.replaceWith(style);
}

function settled(resource: HTMLIFrameElement): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      resource.removeEventListener('load', done);
      resource.removeEventListener('error', done);
      resolve();
    };
    resource.addEventListener('load', done);
    resource.addEventListener('error', done);
  });
}

// Older Obsidian Android WebViews leave blob:http://localhost/ navigations
// at about:blank. Import the sanitized XHTML into a sandboxed empty document
// there, retaining XML namespaces and the exact node order used by CFI.
export async function loadChapterFrame(frame: HTMLIFrameElement, src: string): Promise<void> {
  if (!src.startsWith('blob:')) throw new Error('Expected a local EPUB chapter.');
  if (!src.startsWith('blob:http://localhost/')) {
    const loaded = settled(frame);
    frame.src = src;
    await loaded;
    return;
  }

  const response = await window.fetch(src);
  const source = await response.text();
  const chapter = new DOMParser().parseFromString(source, 'application/xhtml+xml');
  if (
    chapter.querySelector('parsererror') !== null ||
    chapter.querySelector('html > body') === null
  )
    throw new Error('Invalid EPUB chapter.');
  await Promise.all(
    Array.from(chapter.querySelectorAll('link[rel="stylesheet"]'), inlineStylesheet),
  );
  const loaded = settled(frame);
  frame.srcdoc = '<!doctype html><html></html>';
  await loaded;
  const doc = frame.contentDocument;
  if (doc === null) throw new Error('Chapter frame unavailable.');
  const root = doc.importNode(chapter.documentElement, true);
  doc.replaceChild(root, doc.documentElement);
}
