import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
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

const source = readFileSync(new URL(import.meta.resolve('foliate-js/mobi.js')), 'utf8');

it('guards the pinned MOBI index and decompressor against non-progress and oversized declarations', () => {
  const bound = guardMobi(source);
  expect(bound).toContain('if (!length) throw');
  expect(bound).toContain('if (!codeLength) throw');
  expect(bound).toContain('tagx.length > tagxBuffer.byteLength');
  expect(bound).toContain('fdst.numEntries >');
  expect(bound).toContain('output.length + result.length');
  expect(() => guardMobi(source.replace('const numTags =', 'const tags ='))).toThrow();
});

function kf8(chunks) {
  let copied = 0;
  class Bytes extends Uint8Array {
    set(bytes, offset) {
      copied += bytes.length;
      super.set(bytes, offset);
    }
  }
  // Use the pinned decoder with a 128-byte flow and count copies inside it.
  const bound = guardMobi(source)
    .replaceAll('export ', '')
    .replace('#fullRawLength\n', '#fullRawLength = 128\n');
  // eslint-disable-next-line sonarjs/code-eval -- Run the locally installed, guarded KF8 class in isolation.
  const book = runInNewContext(bound + '\nnew KF8(mobi)', {
    TextDecoder,
    DOMParser,
    XMLSerializer,
    EventTarget,
    Uint8Array: Bytes,
    mobi: {
      headers: { palmdoc: { numTextRecords: chunks.length } },
      loadText: async (index) => new Bytes(chunks[index] ?? [42]),
    },
  });
  return { book, copied: () => copied };
}

it.each([0, 80])('reads KF8 records near byte %i in order with linear copying', async (start) => {
  const text = Uint8Array.from({ length: 128 }, (_, i) => i);
  const chunks = [];
  for (let i = 0; i < text.length; i += 4) {
    chunks.push(text.slice(i, i + 1), new Uint8Array(), text.slice(i + 1, i + 4));
  }
  const { book, copied } = kf8(chunks);
  expect([...(await book.loadRaw(start, start + 48))]).toEqual([...text.slice(start, start + 48)]);
  expect([...(await book.loadRaw(start + 5, start + 19))]).toEqual([
    ...text.slice(start + 5, start + 19),
  ]);
  expect(copied()).toBeLessThan(4 * 48);
});

it.each([0, 127])('rejects KF8 reads at byte %i outside the text records', async (start) => {
  const { book } = kf8([new Uint8Array()]);
  await expect(book.loadRaw(start, start + 1)).rejects.toThrow();
});

it('rejects oversized KF8 text records before growing the buffer', async () => {
  const { book, copied } = kf8([new Uint8Array(65537)]);
  await expect(book.loadRaw(0, 1)).rejects.toThrow();
  expect(copied()).toBe(0);
});

it.each(['#rawHead = concatTypedArray', '#rawTail = concatTypedArray'])(
  'fails the build if the pinned KF8 assignment changes at %s',
  (marker) => {
    expect(() => guardMobi(source.replace(marker, marker + 'Changed'))).toThrow();
  },
);
