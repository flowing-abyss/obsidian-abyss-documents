import { inlinePublisherStyles } from './publisher-styles.js';

function settled(resource: HTMLIFrameElement | HTMLImageElement): Promise<void> {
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

// Import sanitized XHTML into an empty sandbox on every platform. This keeps
// the XML namespaces and CFI node order without navigating to a blob URL.
export async function loadChapterFrame(
  frame: HTMLIFrameElement,
  src: string,
  fixed = false,
): Promise<void> {
  if (!src.startsWith('blob:')) throw new Error('Expected a local EPUB chapter.');
  // The reader frame itself cannot fetch resources under its restrictive CSP.
  const reader = frame.ownerDocument.defaultView;
  if (reader === null) throw new Error('Reader window unavailable.');
  const host = reader.parent;
  const response = await host.fetch(src);
  const source = await response.text();
  const chapter = new reader.DOMParser().parseFromString(source, 'application/xhtml+xml');
  if (
    chapter.querySelector('parsererror') !== null ||
    chapter.querySelector('html > body') === null
  )
    throw new Error('Invalid EPUB chapter.');
  await inlinePublisherStyles(host, chapter);
  const loaded = settled(frame);
  frame.srcdoc = '<!doctype html><html></html>';
  await loaded;
  const doc = frame.contentDocument;
  if (doc === null) throw new Error('Chapter frame unavailable.');
  const root = doc.importNode(chapter.documentElement, true);
  doc.replaceChild(root, doc.documentElement);
  if (fixed) await waitForPageImage(doc);
}

// Without viewport metadata Foliate measures the first image only once.
async function waitForPageImage(doc: Document): Promise<void> {
  if (doc.querySelector('meta[name="viewport"]') !== null) return;
  const image = doc.querySelector('img');
  if (image === null || image.complete) return;
  image.loading = 'eager';
  await settled(image);
}
