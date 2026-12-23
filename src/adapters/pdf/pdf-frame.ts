// PDF.js clips multiline hit targets and replaces them on editor mode changes.
// A page pseudo-element survives the layer rebuild, including removal of extra children.
export function clearFrame(root: HTMLElement): void {
  const page = root.querySelector<HTMLElement>('[data-framed]');
  if (page != null) {
    page.removeAttribute('data-framed');
    for (const edge of ['left', 'top', 'width', 'height'])
      page.style.removeProperty(`--abyss-frame-${edge}`);
  }
  root.querySelectorAll('[data-abyss-annotation-selected]').forEach((node) => {
    node.removeAttribute('data-abyss-annotation-selected');
  });
  root.querySelector('.abyss-annotation-frame')?.remove();
}

export function frameAnnotation(root: HTMLElement, node: Element): void {
  clearFrame(root);
  node.setAttribute('data-abyss-annotation-selected', 'true');
  const page = node.closest<HTMLElement>('[data-page-number]');
  if (page === null) return;
  // During creation PDF.js hides the editor layer while returning to read mode.
  // The text editor already has its page-relative box, even with no layout.
  const box = node.matches('.highlightEditor:not(.free)') ? pageBox(node as HTMLElement) : null;
  if (box !== null) {
    page.dataset['framed'] = '';
    page.setCssProps({
      '--abyss-frame-left': box[0],
      '--abyss-frame-top': box[1],
      '--abyss-frame-width': box[2],
      '--abyss-frame-height': box[3],
    });
    return;
  }
  const mark = node.getBoundingClientRect();
  const bounds = page.getBoundingClientRect();
  const width = bounds.width - 2 * page.clientLeft;
  const height = bounds.height - 2 * page.clientTop;
  if (width <= 0 || height <= 0 || mark.width <= 0 || mark.height <= 0) return;
  page.dataset['framed'] = '';
  page.setCssProps({
    '--abyss-frame-left': `${(100 * (mark.left - bounds.left - page.clientLeft)) / width}%`,
    '--abyss-frame-top': `${(100 * (mark.top - bounds.top - page.clientTop)) / height}%`,
    '--abyss-frame-width': `${(100 * mark.width) / width}%`,
    '--abyss-frame-height': `${(100 * mark.height) / height}%`,
  });
}

// The first ResizeObserver callback may arrive while PDF.js hides both
// annotation layers. The page itself still has its final size and position.
export function annotationClientRect(node: HTMLElement): DOMRect | null {
  const rect = node.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) return DOMRect.fromRect(rect);
  const layer = node.closest<HTMLElement>('.annotationEditorLayer, .annotationLayer');
  if (layer?.hidden !== true) return null;
  const page = layer.closest<HTMLElement>('[data-page-number]');
  const box = pageBox(node);
  if (page === null || box === null) return null;
  const bounds = page.getBoundingClientRect();
  const width = bounds.width - 2 * page.clientLeft;
  const height = bounds.height - 2 * page.clientTop;
  if (width <= 0 || height <= 0) return null;
  return new DOMRect(
    bounds.left + page.clientLeft + (parseFloat(box[0]) * width) / 100,
    bounds.top + page.clientTop + (parseFloat(box[1]) * height) / 100,
    (parseFloat(box[2]) * width) / 100,
    (parseFloat(box[3]) * height) / 100,
  );
}

function pageBox(node: HTMLElement): [string, string, string, string] | null {
  const { left, top, width, height } = node.style;
  if (
    ![left, top, width, height].every((value) => value.endsWith('%')) ||
    parseFloat(width) <= 0 ||
    parseFloat(height) <= 0
  )
    return null;
  const rotation = node
    .closest('.annotationEditorLayer, .annotationLayer')
    ?.getAttribute('data-main-rotation');
  const right = `${100 - parseFloat(left) - parseFloat(width)}%`;
  const bottom = `${100 - parseFloat(top) - parseFloat(height)}%`;
  switch (rotation ?? '0') {
    case '90':
      return [bottom, left, height, width];
    case '180':
      return [right, bottom, width, height];
    case '270':
      return [top, right, height, width];
    default:
      return [left, top, width, height];
  }
}
