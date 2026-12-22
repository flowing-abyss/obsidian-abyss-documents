import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptViewerOwner } from './pdfjs-owner-window.mjs';

const PDFJS_VIEWER_SPECIFIER = 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
const PDFJS_GLOBAL_REFERENCE = 'globalThis.pdfjsLib';

export function bindPdfjsViewerSource(source) {
  const references = source.split(PDFJS_GLOBAL_REFERENCE).length - 1;
  if (references !== 1) {
    throw new Error(
      `Expected exactly one globalThis.pdfjsLib reference in ${PDFJS_VIEWER_SPECIFIER}; found ${references}.`,
    );
  }
  return (
    "import * as __abyssPdfjsLib from '../build/pdf.mjs';\n" +
    source.replace(PDFJS_GLOBAL_REFERENCE, '__abyssPdfjsLib')
  );
}

// PDF.js 6.5.438 has no direct find-by-index command. Reuse its match cache,
// selection and highlight events, leaving the single scroll to the adapter.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/web/pdf_find_controller.js
export function bindPdfjsSearch(source) {
  function replace(before, after) {
    if (source.split(before).length !== 2)
      throw new Error(`PDF.js find binding changed at ${before}`);
    source = source.replace(before, after);
  }
  replace(
    '    this.#state = state;\n    if (type !== "highlightallchange")',
    '    if (type === "abyss-hit" || type === "") this._scrollMatches = false;\n$&',
  );
  replace('      case "highlightallchange":\n        return false;', '      case "abyss-hit":\n$&');
  replace(
    '    if (this._resumePageIdx) {\n      return;',
    `    if (this.#state.type === "abyss-hit") {
      this._resumePageIdx = null;
      this._offset.pageIdx = this.#state.pageIndex;
      this._offset.matchIdx = null;
      this._offset.wrapped = false;
      this.#nextPageMatch();
      return;
    }
$&`,
  );
  replace(
    '  #matchesReady(matches) {',
    `$&
    if (this.#state.type === "abyss-hit") {
      const { matchIndex } = this.#state;
      if (matches[matchIndex] === undefined) {
        this.#updateUIState(FindState.NOT_FOUND);
      } else {
        this._offset.matchIdx = matchIndex;
        this.#updateMatch(true);
      }
      return true;
    }`,
  );
  replace(
    '      this._scrollMatches = true;',
    '      this._scrollMatches = this.#state.type === "again";',
  );
  return source;
}

// PDF.js resets the page between the canvas and editor paints. Keep our page
// overlays only for this transition, so zoom and eviction still remove them.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/web/pdf_page_view.js
export function bindMarkupLayer(source) {
  function replace(before, after) {
    if (source.split(before).length !== 2)
      throw new Error(`PDF.js annotation layer binding changed at ${before}`);
    source = source.replace(before, after);
  }
  replace('#annotations = null;', '$&\n  get abyssAnnotations() { return this.#annotations; }');
  replace(
    '    preserveDetailViewState = false\n  } = {}) {\n    const keepPdfBugGroups',
    '    keepAbyssOverlays = false,\n$&',
  );
  replace(
    `  toggleEditingMode(isEditing) {
    this.#isEditing = isEditing;
    if (!this.hasEditableAnnotations()) {
      return;
    }
    this.reset({`,
    '$&\n      keepAbyssOverlays: true,',
  );
  replace(
    '      if (keepPdfBugGroups && node.classList.contains("pdfBugGroupsLayer")) {',
    '      if (keepAbyssOverlays && node.matches?.(".abyss-pdf-comment-indicator, .abyss-pdf-markup")) continue;\n$&',
  );
  return source;
}

export function createPdfjsViewerPlugin() {
  return {
    name: 'bind-pdfjs-viewer-core',
    setup(build) {
      build.onResolve({ filter: /^pdfjs-dist\/legacy\/web\/pdf_viewer\.mjs$/ }, () => ({
        namespace: 'bound-pdfjs-viewer',
        path: fileURLToPath(import.meta.resolve(PDFJS_VIEWER_SPECIFIER)),
      }));
      build.onLoad({ filter: /.*/, namespace: 'bound-pdfjs-viewer' }, ({ path: viewerPath }) => ({
        contents: adaptViewerOwner(
          bindMarkupLayer(bindPdfjsSearch(bindPdfjsViewerSource(readFileSync(viewerPath, 'utf8')))),
        ),
        loader: 'js',
        resolveDir: path.dirname(viewerPath),
      }));
    },
  };
}
