import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { adaptPdfjsCoreSource } from './pdfjs-core-plugin.mjs';
import { adaptViewerOwner } from './pdfjs-owner-window.mjs';

const core = readFileSync(new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs')), 'utf8');
const viewer = readFileSync(
  new URL(import.meta.resolve('pdfjs-dist/legacy/web/pdf_viewer.mjs')),
  'utf8',
);

describe('PDF.js in an Obsidian pop-out with the main window hidden', () => {
  it('creates the canvas and watches scroll in the page document', () => {
    const page = adaptViewerOwner(viewer);
    expect(page).toContain('this.div.ownerDocument.createElement("canvas")');
    expect(page).toContain('scrollWindow.requestAnimationFrame(onRAF)');
    expect(page).toContain('scrollWindow.cancelAnimationFrame(rAF)');
  });

  it('uses the PDF container for annotation input and the selected node for caret restoration', () => {
    const source = adaptPdfjsCoreSource(core);
    const editor = source.slice(
      source.indexOf('class AnnotationEditorUIManager {'),
      source.indexOf('class AltText {'),
    );
    expect(editor).toContain('this.#container.ownerDocument.getSelection()');
    expect(editor).toContain('this.#container.ownerDocument.addEventListener("selectionchange"');
    expect(editor).toContain(
      'this.#container.ownerDocument.defaultView.addEventListener("keydown"',
    );
    expect(editor).not.toContain('window.addEventListener(');
    expect(source).toContain('this.#anchorNode.ownerDocument.getSelection()');
  });

  it('rejects changed scheduler and selection boundaries during PDF.js upgrades', () => {
    expect(() =>
      adaptViewerOwner(viewer.replace('window.requestAnimationFrame(onRAF)', 'next()')),
    ).toThrow(/owner window/u);
    expect(() =>
      adaptPdfjsCoreSource(core.replace('window.cancelAnimationFrame(this.#rAF)', 'cancel()')),
    ).toThrow(/owner window/u);
    expect(() => adaptPdfjsCoreSource(core.replace('document.getSelection()', 'null'))).toThrow(
      /owner window/u,
    );
  });
});
