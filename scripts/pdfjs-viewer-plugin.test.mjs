import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bindMarkupLayer, bindPdfjsSearch, bindPdfjsViewerSource } from './pdfjs-viewer-plugin.mjs';

describe('bindPdfjsViewerSource', () => {
  it('keeps targeted find on the cached match index without native page scrolling', () => {
    const source = readFileSync(
      new URL(import.meta.resolve('pdfjs-dist/legacy/web/pdf_viewer.mjs')),
      'utf8',
    );
    expect(bindMarkupLayer(source)).toContain('get abyssAnnotations()');
    expect(() => bindMarkupLayer('')).toThrow(/annotation layer/u);
    expect(() => bindMarkupLayer(source.replace('toggleEditingMode(isEditing) {', ''))).toThrow(
      /annotation layer/u,
    );
    const bound = bindPdfjsSearch(source);
    expect(bound).toContain('case "abyss-hit":');
    expect(bound).toContain('this._scrollMatches = this.#state.type === "again"');
    expect(bound).toContain('this._offset.matchIdx = matchIndex');
    expect(() => bindPdfjsSearch(source.replace('  #matchesReady(matches) {', ''))).toThrow(
      /find binding/u,
    );
  });

  it('binds the packaged viewer to the packaged core instead of the Obsidian global', () => {
    const source = 'const { version } = globalThis.pdfjsLib;\nexport { version };\n';

    const bound = bindPdfjsViewerSource(source);

    expect(bound).toContain("import * as __abyssPdfjsLib from '../build/pdf.mjs';");
    expect(bound).toContain('const { version } = __abyssPdfjsLib;');
    expect(bound).not.toContain('globalThis.pdfjsLib');
  });

  it('rejects a changed viewer boundary instead of silently shipping a host collision', () => {
    expect(() => bindPdfjsViewerSource('export const version = "unknown";')).toThrow(
      /exactly one globalThis\.pdfjsLib reference/u,
    );
    expect(() => bindPdfjsViewerSource('globalThis.pdfjsLib; globalThis.pdfjsLib;')).toThrow(
      /exactly one globalThis\.pdfjsLib reference/u,
    );
  });
});
