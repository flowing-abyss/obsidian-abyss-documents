import { readFileSync } from 'node:fs';
import path from 'node:path';
import { adaptHighlightEditor } from './pdfjs-highlight.mjs';
import { adaptImageInversion } from './pdfjs-images.mjs';
import { adaptInk } from './pdfjs-ink.mjs';
import { adaptOcrTransport } from './pdfjs-ocr.mjs';
import { adaptCoreOwner } from './pdfjs-owner-window.mjs';
import { adaptReadingPositionTransport } from './pdfjs-reading-position.mjs';

// PDF.js requires CSS round(), introduced in Chromium 125. Obsidian can run
// current app code on an older installer, so its legacy core also needs this fallback.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/dom_utils.js#L333
export function adaptPdfjsLayerDimensions(source) {
  const expressions = ['Width', 'Height'].map(
    (axis) =>
      `\`round(down, var(--total-scale-factor) * \${page${axis}}px, var(--scale-round-${axis === 'Width' ? 'x' : 'y'}))\``,
  );
  for (const [index, expression] of expressions.entries()) {
    const occurrences = source.split(expression).length - 1;
    if (occurrences !== 1) {
      throw new Error(`Expected one PDF.js layer dimension expression; found ${occurrences}.`);
    }
    const dimension = index === 0 ? 'pageWidth' : 'pageHeight';
    source = source.replace(
      expression,
      `(globalThis.CSS?.supports?.('width', 'round(down, 1px, 1px)') === true ? ${expression} : \`calc(var(--total-scale-factor) * \${${dimension}}px)\`)`,
    );
  }
  return source;
}

// DrawLayer can release its mapping before the read-mode canvas is ready.
// Only the page in transition may take over removal of the SVG node.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/draw_layer.js#L776-L784
function adaptDrawingRemoval(source) {
  const marker = 'this.#mapping.get(id).remove();';
  if (source.split(marker).length !== 2) throw new Error('Expected one PDF.js drawing removal.');
  return source.replace(
    marker,
    `const drawing = this.#mapping.get(id);
    if (!this.#parent.abyssRetainDrawing?.(drawing)) drawing.remove();`,
  );
}

export function adaptPdfjsCoreSource(source) {
  // PDF.js 6.5 reads with getReader() directly. Keep the stream cleanup on
  // both normal completion and malformed text without changing its read loop.
  // https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/api.js#L1780
  const method = source.match(
    /const readableStream = this\.streamTextContent\(params\);\s+const reader = readableStream\.getReader\(\);\s+const textContent = [\s\S]*?return textContent;/gu,
  );
  if (method?.length !== 1) {
    throw new Error('Expected one PDF.js text stream reader.');
  }
  const body = method[0];
  const wrapped = body
    .replace('const textContent =', 'let cancellation; try { const textContent =')
    .replace(
      'return textContent;',
      `return textContent;
      } catch (error) {
        cancellation = reader.cancel();
        throw error;
      } finally {
        reader.releaseLock();
        await cancellation?.catch(() => {});
      }`,
    );
  const core = adaptCoreOwner(adaptPdfjsLayerDimensions(source).replace(body, wrapped));
  const drawing = adaptDrawingRemoval(adaptHighlightEditor(adaptInk(adaptImageInversion(core))));
  return adaptOcrTransport(adaptReadingPositionTransport(drawing));
}

export function createPdfjsCorePlugin() {
  return {
    name: 'pdfjs-browser-compatibility',
    setup(build) {
      build.onLoad(
        { filter: /[/\\]pdfjs-dist[/\\]legacy[/\\]build[/\\]pdf\.mjs$/ },
        ({ path: corePath }) => ({
          contents: adaptPdfjsCoreSource(readFileSync(corePath, 'utf8')),
          loader: 'js',
          resolveDir: path.dirname(corePath),
        }),
      );
    },
  };
}
