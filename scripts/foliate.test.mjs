import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { guardMobi, isolateRenderer } from './foliate.mjs';

it.each(['paginator', 'fixed-layout'])('isolates %s and fails on a changed sandbox', (name) => {
  const original = readFileSync(new URL(import.meta.resolve('foliate-js/' + name + '.js')), 'utf8');
  const bound = isolateRenderer(original);
  expect(bound).not.toContain('allow-scripts');
  expect(bound).toContain('await loadChapterFrame(');
  expect(bound).not.toContain('iframe.src = src');
  expect(bound).toContain('export function createRenderer');
  expect(() => isolateRenderer(bound)).toThrow();
});

it('releases the turn lock on errors and copies only a plain background color', () => {
  const source = readFileSync(new URL(import.meta.resolve('foliate-js/paginator.js')), 'utf8');
  const bound = isolateRenderer(source);
  expect(bound).toContain('finally { this.#locked = false }');
  expect(bound).toContain('win.innerWidth');
  expect(bound).not.toContain('globalThis.visualViewport');
  expect(bound).not.toContain(': bodyStyle.background\n');
});

it('only renders loaded chapters and ignores deferred style updates after navigation', () => {
  const source = readFileSync(new URL(import.meta.resolve('foliate-js/paginator.js')), 'utf8');
  const bound = isolateRenderer(source);
  expect(bound).toContain('if (!this.#styleMap.has(this.#view?.document)) return');
  expect(bound).toContain('if (this.#view?.document === doc) this.#background.style.background');
  expect(bound).toContain('if (this.#view?.document === doc) this.#view.expand()');
});

it('guards the pinned MOBI index and decompressor against non-progress and oversized declarations', () => {
  const source = readFileSync(new URL(import.meta.resolve('foliate-js/mobi.js')), 'utf8');
  const bound = guardMobi(source);
  expect(bound).toContain('if (!length) throw');
  expect(bound).toContain('if (!codeLength) throw');
  expect(bound).toContain('tagx.length > tagxBuffer.byteLength');
  expect(bound).toContain('fdst.numEntries >');
  expect(bound).toContain('output.length + result.length');
  expect(() => guardMobi(source.replace('const numTags =', 'const tags ='))).toThrow();
});
