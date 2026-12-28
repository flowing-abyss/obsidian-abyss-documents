import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { isolateRenderer } from './foliate.mjs';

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
