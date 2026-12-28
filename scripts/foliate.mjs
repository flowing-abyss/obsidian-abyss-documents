import { readFileSync } from 'node:fs';

function replaceOnce(source, marker, replacement) {
  if (source.split(marker).length !== 2)
    throw new Error('Unsupported foliate-js binding: ' + marker);
  return source.replace(marker, () => replacement);
}

export function isolateRenderer(source) {
  const fixed = source.includes('export class FixedLayout');
  const name = fixed ? 'foliate-fxl' : 'foliate-paginator';
  let bound = replaceOnce(source, "'allow-same-origin allow-scripts'", "'allow-same-origin'");
  bound = replaceOnce(bound, 'export class ', 'class ');
  bound = replaceOnce(bound, 'this.#observer.unobserve(this)', 'this.#observer.disconnect()');
  // Delegate loading for both layouts. Keep Foliate's post-load rendering in
  // the async method so errors reach the reader instead of stranding a promise.
  const frame = fixed ? 'iframe' : 'this.#iframe';
  bound = replaceOnce(
    bound,
    'return new Promise(resolve => {\n            ' + frame + ".addEventListener('load', () => {",
    'await loadChapterFrame(' + frame + ', src)',
  );
  bound = replaceOnce(
    bound,
    (fixed ? '})' : 'resolve()') +
      '\n            }, { once: true })\n            ' +
      frame +
      '.src = src\n        })',
    fixed ? '}' : '',
  );
  if (fixed) {
    bound = replaceOnce(
      bound,
      'resolve({\n                    element, iframe,',
      'return {\n                    element, iframe,',
    );
    bound = replaceOnce(
      bound,
      'this.#render(side)\n            return',
      'this.#side = side\n            this.#render(side)\n            this.#reportLocation(reason)\n            return',
    );
  } else {
    // During chapter replacement the iframe exists before its document is ready.
    // Resize and theme events must wait for afterLoad to register its styles.
    for (const start of [
      'render() {\n        ',
      'this.#mediaQueryListener = () => {\n            ',
    ]) {
      bound = replaceOnce(
        bound,
        start + 'if (!this.#view) return',
        start + 'if (!this.#styleMap.has(this.#view?.document)) return',
      );
    }
    // A scheduled style refresh belongs to the document it was requested for.
    bound = replaceOnce(
      bound,
      'const $$styles = this.#styleMap.get(this.#view?.document)',
      'const doc = this.#view?.document\n        const $$styles = this.#styleMap.get(doc)',
    );
    bound = replaceOnce(
      bound,
      'requestAnimationFrame(() =>\n            this.#background.style.background = getBackground(this.#view.document))',
      'requestAnimationFrame(() => { if (this.#view?.document === doc) this.#background.style.background = getBackground(doc) })',
    );
    bound = replaceOnce(
      bound,
      'this.#view?.document?.fonts?.ready?.then(() => this.#view.expand())',
      'doc.fonts?.ready?.then(() => { if (this.#view?.document === doc) this.#view.expand() })',
    );
    // A close/background checkpoint can precede the debounced scroll event.
    // Compare the actual offset so a manual scroll right after goTo isn't discarded.
    bound = replaceOnce(
      bound,
      '    #justAnchored = false\n',
      '    #reportedStart = 0\n    #sampledStart = null\n',
    );
    bound = replaceOnce(
      bound,
      "if (this.#justAnchored) this.#justAnchored = false\n                else this.#afterScroll('scroll')",
      "if (this.#view && this.size && this.start !== this.#reportedStart) this.#afterScroll('scroll')",
    );
    bound = replaceOnce(
      bound,
      'else this.#justAnchored = true',
      'this.#reportedStart = this.start; this.#sampledStart = null',
    );
    bound = replaceOnce(
      bound,
      '    #getVisibleRange() {',
      `    pendingScroll() {
        if (!this.scrolled || !this.#view?.document || !this.size || this.start === this.#reportedStart) return null
        // Hit-test a line on scroll. Walking the entire chapter is only necessary
        // when settling, or if the WebView cannot return a caret.
        if (this.start === this.#sampledStart) return null
        this.#sampledStart = this.start
        this.#reportedStart = null
        const doc = this.#view.document
        const caret = !this.#vertical
            ? doc.caretRangeFromPoint?.(this.#rtl ? doc.documentElement.clientWidth - 1 : 1, this.start + 1)
            : null
        const range = caret ?? this.#getVisibleRange()
        // Keep a resize before the debounce anchored to the new passage too.
        this.#anchor = range
        return { index: this.#index, range }
    }
    #getVisibleRange() {`,
    );
    bound = replaceOnce(bound, 'const w = innerWidth', 'const w = win.innerWidth');
    bound = replaceOnce(bound, 'const h = innerHeight', 'const h = win.innerHeight');
    bound = bound.replaceAll('globalThis.visualViewport', 'win.visualViewport');
    bound = replaceOnce(bound, 'this.#locked = true', 'this.#locked = true; try {');
    bound = replaceOnce(bound, 'this.#locked = false', '} finally { this.#locked = false }');
    bound = replaceOnce(
      bound,
      'async #goTo({ index, anchor, select}) {',
      'async #goTo({ index, anchor, select}) { if (!Number.isInteger(index) || !this.#canGoToIndex(index)) return;',
    );
    bound = replaceOnce(
      bound,
      'getComputedStyle(doc.documentElement).background\n        : bodyStyle.background',
      'getComputedStyle(doc.documentElement).backgroundColor\n        : bodyStyle.backgroundColor',
    );
    bound = replaceOnce(
      bound,
      '#onTouchEnd() {\n        this.#touchScrolled = false',
      '#onTouchEnd() {\n        if (!this.#touchScrolled) return; this.#touchScrolled = false',
    );

    bound = replaceOnce(
      bound,
      'this.#view.destroy()\n        this.#view = null',
      'this.#view?.destroy()\n        this.#view = null',
    );
    bound = replaceOnce(
      bound,
      'console.warn(e)\n                    console.warn(new Error(`Failed to load section ${index}`))\n                    return {}',
      'throw e',
    );
  }
  // The registry belongs to an empty about:blank frame, never to Obsidian.
  return `export function createRenderer(win, loadChapterFrame) {
   const {document,customElements,HTMLElement,ResizeObserver,CSSStyleSheet,CustomEvent,Event,NodeFilter,Range}=win
   const matchMedia=win.matchMedia.bind(win),requestAnimationFrame=win.requestAnimationFrame.bind(win)
   const setTimeout=win.setTimeout.bind(win),clearTimeout=win.clearTimeout.bind(win)
   const getComputedStyle=win.getComputedStyle.bind(win)
   ${bound.replaceAll('// `allow-scripts` is needed for events because of WebKit bug', '')}
   return document.createElement('${name}')
 }`;
}

// Keep the head left-aligned and the tail right-aligned. Foliate sees only
// the populated bytes and copies them again only when capacity doubles.
async function extendKf8(mobi, index, raw, prepend) {
  const { numTextRecords } = mobi.headers.palmdoc;
  if (index < 0 || index >= numTextRecords) throw new Error('Invalid KF8 text record');
  const data = await mobi.loadText(index);
  if (data.length === 0) return raw;
  if (data.length > 65536) throw new Error('Oversized KF8 text record');
  const size = raw.length + data.length;
  let { buffer } = raw;
  if (size > buffer.byteLength) {
    const capacity = Math.max(size, buffer.byteLength * 2);
    buffer = new ArrayBuffer(Math.min(capacity, numTextRecords * 65536));
  }
  const next = new Uint8Array(buffer, prepend ? buffer.byteLength - size : 0, size);
  if (buffer !== raw.buffer) next.set(raw, prepend ? data.length : 0);
  next.set(data, prepend ? 0 : raw.length);
  return next;
}

// The pinned decoder trusts counts from the book and assumes every loop
// consumes input. Fail the build if an upgrade changes these sites.
export function guardMobi(source) {
  let bound = source;
  const guard = (marker, invalid) => {
    bound = replaceOnce(
      bound,
      marker,
      `if (${invalid}) throw new Error('Invalid MOBI record')\n        ${marker}`,
    );
  };
  guard('return { value, length }', '!length');
  guard('const numTags =', 'tagx.length > tagxBuffer.byteLength || tagx.length < 12');
  guard('const fdstTable =', 'fdst.numEntries > (fdstBuffer.byteLength - 12) / 8');
  guard(
    'for (let j = 0; j < indx.numRecords; j++)',
    'indx.numRecords > (record.byteLength - indx.idxt - 4) / 2',
  );
  guard('if ((i += codeLength) > bitLength)', '!codeLength');
  guard('output = concatTypedArray(output, result)', 'output.length + result.length > 65536');
  guard('const buffer = record.slice(cdic.length)', 'n > (record.byteLength - cdic.length) / 2');
  const load = 'const data = await this.mobi.loadText(index)\n';
  bound = replaceOnce(
    bound,
    load + '                this.#rawHead = concatTypedArray(this.#rawHead, data)',
    'this.#rawHead = await extendKf8(this.mobi, index, this.#rawHead, false)',
  );
  bound = replaceOnce(
    bound,
    load + '            this.#rawTail = concatTypedArray(data, this.#rawTail)',
    'this.#rawTail = await extendKf8(this.mobi, index, this.#rawTail, true)',
  );
  return `${extendKf8.toString()}\n${bound}`;
}

export function createFoliatePlugin() {
  return {
    name: 'foliate-isolation',
    setup(build) {
      build.onLoad({ filter: /[/\\]foliate-js[/\\]mobi\.js$/ }, ({ path }) => ({
        contents: guardMobi(readFileSync(path, 'utf8')),
        loader: 'js',
      }));
      build.onLoad(
        { filter: /[/\\]foliate-js[/\\](?:fixed-layout|paginator)\.js$/ },
        ({ path }) => ({
          contents: isolateRenderer(readFileSync(path, 'utf8')),
          loader: 'js',
        }),
      );
    },
  };
}
