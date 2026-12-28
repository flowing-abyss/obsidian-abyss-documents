function settled(resource: Element): Promise<void> {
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
  const loaded = settled(frame);
  frame.srcdoc = '<!doctype html><html></html>';
  await loaded;
  const doc = frame.contentDocument;
  if (doc === null) throw new Error('Chapter frame unavailable.');
  const root = doc.importNode(chapter.documentElement, true);
  const styles = Array.from(root.querySelectorAll('link[rel="stylesheet"][href]'), settled);
  doc.replaceChild(root, doc.documentElement);
  await Promise.all(styles);
}
