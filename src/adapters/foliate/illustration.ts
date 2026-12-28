// The preview lives in the reader frame. No overlays or text nodes enter the publisher's DOM.
export const illustrationStyles = [
  'dialog{position:fixed;inset:0;box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:clamp(12px,3vmin,32px);border:0;outline:none;background:transparent;cursor:zoom-out;overflow:hidden;overscroll-behavior:contain}',
  'dialog::backdrop{background:rgb(12 13 16 / 85%)}',
  'dialog[open]{display:flex;align-items:center;justify-content:center;container-type:size}',
  'dialog img{width:min(100%,calc(100cqh * var(--ratio,1)));height:auto;max-height:100%;object-fit:contain;display:block;user-select:none;background:white}',
].join('');

function localImage(el: Element): string | null {
  const src =
    el.getAttribute('src') ?? el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '';
  return /^(blob:|data:image\/)/iu.test(src) ? src : null;
}

// A standalone preview cannot see the styles moved into the chapter head.
function previewSvg(image: Element): Element {
  const selector = 'metadata[data-book-marker="style"]';
  if (image.querySelector(selector) === null) return image;
  const copy = image.cloneNode(true) as Element;
  for (const marker of copy.querySelectorAll(selector)) {
    const style = image.ownerDocument.createElementNS(image.namespaceURI, 'style');
    style.textContent = marker.textContent;
    marker.replaceWith(style);
  }
  return copy;
}

function source(image: Element): string | null {
  if (image.localName === 'img') return localImage(image);
  const embedded = image.querySelector('image');
  if (embedded !== null) {
    // A linked raster can stand in for a simple cover, never a composite figure.
    const content = image.querySelectorAll(':scope > :not(title,desc,metadata)');
    return content.length === 1 && content[0] === embedded && !embedded.hasAttribute('transform')
      ? localImage(embedded)
      : null;
  }
  // Keep inline SVG in an image context, never insert publication markup into the host.
  const owner = image.ownerDocument.defaultView;
  if (owner === null) return null;
  const svg = new owner.XMLSerializer().serializeToString(previewSvg(image));
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// Leave page turns and the tap to reveal reading controls available on full-page art.
function fillsPage(image: Element, outer: Document): boolean {
  const host = outer.defaultView?.frameElement;
  if (host == null || host.clientHeight === 0) return false;
  const page = image.ownerDocument.defaultView?.frameElement;
  const width = Math.min(page?.clientWidth ?? host.clientWidth, host.clientWidth);
  const height = Math.min(page?.clientHeight ?? host.clientHeight, host.clientHeight);
  const rect = image.getBoundingClientRect();
  return rect.width >= width * 0.8 && rect.height >= height * 0.8;
}

function description(image: Element): string {
  return (
    [
      image.getAttribute('alt'),
      image.getAttribute('aria-label'),
      image.querySelector('title')?.textContent,
    ].find((text) => text != null && text.trim() !== '') ?? 'Illustration'
  );
}

export class Illustrations {
  private dialog: HTMLDialogElement | null = null;
  private readonly images = new WeakMap<Element, { label: string; url: string }>();
  constructor(private readonly onError: (cause: Error) => void) {}
  get isOpen(): boolean {
    return this.dialog?.open === true;
  }

  attach(doc: Document): void {
    const images = doc.querySelectorAll('img,svg');
    if (images.length === 0) return;
    const style = doc.createElement('style');
    style.textContent = ':is(img,svg)[aria-haspopup="dialog"]{cursor:zoom-in}';
    if (doc.documentElement.localName === 'svg') return;
    doc.head.append(style);
    for (const image of images) {
      if (
        image.closest('[data-book-href],button') !== null ||
        image.parentElement?.closest('svg') != null
      )
        continue;
      if (this.images.has(image)) continue;
      const url = source(image);
      if (url === null) continue;
      const label = description(image);
      this.images.set(image, { label, url });
      image.setAttribute('tabindex', '0');
      image.setAttribute('role', 'button');
      image.setAttribute('aria-label', `Enlarge ${label}`);
      image.setAttribute('aria-haspopup', 'dialog');
    }
  }

  open(target: Element | null, outer: Document): boolean {
    const image = target?.closest('[aria-haspopup="dialog"]');
    if (image == null) return false;
    const data = this.images.get(image);
    if (data === undefined || fillsPage(image, outer)) return false;
    const { label, url } = data;
    this.close();
    const dialog = outer.createElement('dialog');
    const preview = outer.createElement('img');
    preview.alt = label;
    dialog.setAttribute('aria-label', preview.alt);
    dialog.addEventListener('click', () => {
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (this.dialog === dialog) this.dialog = null;
    });
    preview.addEventListener('error', () => {
      if (!dialog.open || this.dialog !== dialog) return;
      dialog.close();
      this.onError(new Error('Could not decode the embedded image.'));
    });
    preview.addEventListener('load', () => {
      preview.style.setProperty('--ratio', String(preview.naturalWidth / preview.naturalHeight));
    });
    preview.src = url;
    dialog.append(preview);
    outer.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
    return true;
  }

  close(): void {
    this.dialog?.remove();
    this.dialog = null;
  }
}
