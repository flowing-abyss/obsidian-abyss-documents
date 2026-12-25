import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { assertNoRelativeUrls, assertScopedSelectors, prefixPdfStyles } from './build-styles.mjs';

function mobileDeclarations(mobile, selector) {
  const values = new Map();
  mobile?.walkRules((rule) => {
    if (!rule.selectors.some((candidate) => candidate.replaceAll(/\s+/gu, ' ').trim() === selector))
      return;
    rule.walkDecls((declaration) => values.set(declaration.prop, declaration.value));
  });
  return Object.fromEntries(values);
}

function topLevelDeclarations(root, selector) {
  const values = new Map();
  for (const node of root.nodes) {
    if (node.type !== 'rule' || !node.selectors.includes(selector)) continue;
    node.walkDecls((declaration) => values.set(declaration.prop, declaration.value));
  }
  return Object.fromEntries(values);
}

function matchingTopLevelDisplayRules(root, elements) {
  const rules = [];
  for (const node of root.nodes) {
    if (node.type !== 'rule') continue;
    const display = node.nodes.find((child) => child.type === 'decl' && child.prop === 'display');
    if (!display) continue;
    for (const selector of node.selectors) {
      if (!elements.some((element) => element.matches(selector))) continue;
      rules.push(
        `${selector} { display: ${display.value}${display.important ? ' !important' : ''}; }`,
      );
    }
  }
  return rules.join('\n');
}

describe('PDF.js style build', () => {
  it('prefixes outer rules without changing native nested selectors', async () => {
    const output = await prefixPdfStyles(`
.messageBar {
  > div {
    &::before { content: ""; }
  }
}
.textLayer {
  &.highlighting { touch-action: none; }
  > :not(.markedContent),
  .markedContent span:not(.markedContent) { z-index: 1; }
}
`);
    const selectors = [];
    postcss
      .parse(output)
      .walkRules((rule) => selectors.push(...rule.selectors.map((selector) => selector.trim())));

    expect(selectors).toEqual([
      '.abyss-documents .messageBar',
      '> div',
      '&::before',
      '.abyss-documents .textLayer',
      '&.highlighting',
      '> :not(.markedContent)',
      '.markedContent span:not(.markedContent)',
    ]);
    expect(() => assertScopedSelectors(output)).not.toThrow();
  });

  it('inlines PDF.js assets and leaves no unresolved relative URLs', async () => {
    const output = await prefixPdfStyles(
      '.messageBar { --icon: url(images/messageBar_info.svg); }',
    );

    expect(output).toContain('url(data:image/svg+xml;base64,');
    expect(() => assertNoRelativeUrls(output)).not.toThrow();
  });

  it('maps :root to the plugin wrapper without damaging selector lists', async () => {
    const output = await prefixPdfStyles(':root, .messageBar { --pdfjs-test: 1; }');
    const [rule] = postcss.parse(output).nodes;

    expect(rule.selectors.map((selector) => selector.trim())).toEqual([
      '.abyss-documents',
      '.abyss-documents .messageBar',
    ]);
    expect(output).not.toContain('.abyss-documents :root');
  });

  it('leaves PDF.js module-global editor metrics to lifecycle-managed runtime styles', async () => {
    const output = await readFile('styles.css', 'utf8');
    const root = postcss.parse(output);
    const declarations = topLevelDeclarations(root, ':root:has(.abyss-documents)');

    expect(declarations).toEqual({});
    expect(output).not.toContain(':root:has(.abyss-documents)');
    expect(() => assertScopedSelectors(output)).not.toThrow();
  });

  it('keeps production messageBar and text-layer nesting intact with no relative assets', async () => {
    const output = await readFile('styles.css', 'utf8');
    const root = postcss.parse(output);
    const selectors = [];
    root.walkRules((rule) => selectors.push(rule.selector));

    expect(selectors).toContain('.abyss-documents .messageBar');
    expect(selectors).toContain('> div');
    expect(selectors).toContain('&::before');
    expect(selectors).toContain('.abyss-documents .textLayer');
    expect(selectors).toContain('&.highlighting');
    expect(selectors).toContain('.abyss-documents');
    expect(selectors).not.toContain('.abyss-documents :root');
    const wrapperVariables = root.nodes.find(
      (node) =>
        node.type === 'rule' &&
        node.selector === '.abyss-documents' &&
        node.nodes.some(
          (child) => child.type === 'decl' && child.prop === '--viewer-container-height',
        ),
    );
    expect(wrapperVariables).toBeDefined();
    expect(() => assertNoRelativeUrls(output)).not.toThrow();
  });

  it('keeps the PDF.js viewer container absolute inside a bounded scrolling document host', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const declarations = (selector) => {
      const values = new Map();
      root.walkRules(selector, (rule) => {
        if (rule.selector !== selector) return;
        rule.walkDecls((declaration) => values.set(declaration.prop, declaration.value));
      });
      return values;
    };

    expect(Object.fromEntries(declarations('.abyss-documents[data-abyss-document]'))).toMatchObject(
      {
        position: 'relative',
        height: '100%',
        overflow: 'clip',
      },
    );
    expect(
      Object.fromEntries(declarations(".abyss-documents [data-region='document']")),
    ).toMatchObject({
      position: 'relative',
      overflow: 'hidden',
    });
    expect(Object.fromEntries(declarations('.abyss-documents .pdfViewerContainer'))).toMatchObject({
      position: 'absolute',
      inset: '0',
      overflow: 'auto',
    });
  });

  it('lets search result buttons grow beyond the host button height to show their preview', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const declarations = new Map();
    root.walkRules('.abyss-documents .abyss-reader-search-result', (rule) => {
      if (rule.selector !== '.abyss-documents .abyss-reader-search-result') return;
      rule.walkDecls((declaration) => declarations.set(declaration.prop, declaration.value));
    });

    expect(Object.fromEntries(declarations)).toMatchObject({
      height: 'auto',
      'white-space': 'normal',
    });
  });

  it('keeps focus within the clipped comment and distinguishes numeric filter counts', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-annotation-editor-comment:focus'),
    ).toMatchObject({ 'outline-offset': '-2px', 'box-shadow': 'none' });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-annotation-color-chip-count'),
    ).toMatchObject({
      'font-variant-numeric': 'tabular-nums',
      background: 'var(--background-modifier-hover)',
    });
  });
  it('matches Markdown search colors in PDF layers and sidebar previews', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const normalColors = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'media' &&
        node.params === '(forced-colors: none)' &&
        node.toString().includes('[data-search-match]'),
    );
    const pdf = '.abyss-documents :is(.textLayer, .xfaLayer) .highlight';
    const preview = '.abyss-documents .abyss-reader-search-preview [data-search-match]';
    const activePreview =
      ".abyss-documents .abyss-reader-search-result[aria-current='true'] [data-search-match]";
    for (const selector of [pdf, `${pdf}.selected`, preview]) {
      expect(mobileDeclarations(normalColors, selector)).toMatchObject({
        'background-color': 'var(--text-highlight-bg, var(--text-selection))',
        'border-radius': '2px',
      });
    }
    for (const selector of [`${pdf}.selected`, activePreview]) {
      expect(mobileDeclarations(normalColors, selector)).toMatchObject({
        'box-shadow': 'inset 0 -2px 0 var(--text-accent)',
      });
    }
    for (const selector of [pdf, preview]) {
      expect(mobileDeclarations(normalColors, selector)).not.toHaveProperty('box-shadow');
    }
  });

  it('uses one native search geometry for every sidebar panel', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const searchbar = topLevelDeclarations(root, '.abyss-documents .abyss-reader-panel-searchbar');
    const input = topLevelDeclarations(
      root,
      ".abyss-documents .abyss-reader-panel-searchbar > [role='searchbox']",
    );

    expect(searchbar).toMatchObject({
      display: 'flex',
      gap: 'var(--size-2-1)',
      padding: 'var(--size-4-2)',
    });
    expect(input).toMatchObject({
      'border-radius': 'var(--input-radius)',
      height: 'var(--input-height)',
    });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-outline-controls'),
    ).not.toHaveProperty('padding');
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-annotation-controls'),
    ).not.toHaveProperty('padding');
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-search-controls'),
    ).not.toHaveProperty('padding');
  });

  it('keeps PDF.js page geometry in content-box so canvas and text layers align', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const declarations = new Map();
    root.walkRules('.abyss-documents .pdfViewer .page', (rule) => {
      if (rule.selector !== '.abyss-documents .pdfViewer .page') return;
      rule.walkDecls((declaration) => declarations.set(declaration.prop, declaration.value));
    });

    expect(Object.fromEntries(declarations)).toMatchObject({
      'box-sizing': 'content-box',
    });
  });

  it('isolates PDF drawing updates while preserving page colors and drag stacking', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const wrapper = '.abyss-documents .pdfViewer .page .canvasWrapper';
    expect(topLevelDeclarations(root, wrapper)).toMatchObject({
      isolation: 'isolate',
      'background-color': 'var(--page-bg-color, transparent)',
    });
    expect(topLevelDeclarations(root, `${wrapper}:has(> .moving)`)).toMatchObject({
      isolation: 'auto',
    });
    expect(
      topLevelDeclarations(root, '.abyss-documents .pdfViewer:active .page .canvasWrapper'),
    ).not.toHaveProperty('isolation');
  });

  it('keeps only the unified contextual editor visible when PDF.js selects an annotation', async () => {
    const markup = `
      <div class="abyss-documents">
        <div class="annotationLayer">
          <button class="annotationCommentButton"></button>
          <a class="highlightAnnotation"></a>
        </div>
        <div class="annotationEditorLayer">
          <div class="highlightEditor selectedEditor">
            <button class="annotationCommentButton selected"></button>
            <div class="editToolbar"></div>
          </div>
        </div>
        <div data-annotation-editor-popover></div>
      </div>
    `;
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const selectorDom = new JSDOM(markup);
    const selectorDocument = selectorDom.window.document;
    const matchingRules = matchingTopLevelDisplayRules(root, [
      ...selectorDocument.querySelectorAll('.annotationCommentButton, .editToolbar'),
      selectorDocument.querySelector('[data-annotation-editor-popover]'),
      selectorDocument.querySelector('.highlightAnnotation'),
    ]);
    selectorDom.window.close();
    const dom = new JSDOM(`
      <style>
      .abyss-documents :is(.annotationLayer, .annotationEditorLayer) .annotationCommentButton {
        display: block;
      }
      .abyss-documents .annotationEditorLayer .selectedEditor .editToolbar {
        display: flex;
      }
      ${matchingRules}
      </style>
      ${markup}
    `);
    const rendered = dom.window.document;
    const nativeControls = [...rendered.querySelectorAll('.annotationCommentButton, .editToolbar')];

    try {
      expect(nativeControls.map((control) => dom.window.getComputedStyle(control).display)).toEqual(
        ['none', 'none', 'none'],
      );
      expect(
        dom.window.getComputedStyle(rendered.querySelector('[data-annotation-editor-popover]'))
          .display,
      ).not.toBe('none');
      expect(
        dom.window.getComputedStyle(rendered.querySelector('.highlightAnnotation')).display,
      ).not.toBe('none');
    } finally {
      dom.window.close();
    }
  });

  it('provides 44px-equivalent touch targets in the responsive reader layout', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const touch = root.nodes.find(
      (node) =>
        node.type === 'atrule' && node.name === 'media' && node.params.includes('pointer: coarse'),
    );
    expect(
      mobileDeclarations(touch, '.abyss-documents .abyss-reader-toolbar-button'),
    ).toMatchObject({
      width: 'var(--abyss-touch)',
      'min-width': 'var(--abyss-touch)',
      'min-height': 'var(--abyss-touch)',
    });
    expect(root.toString()).not.toContain('abyss-reader-sidebar-close');
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-sidebar-header'),
    ).toMatchObject({ flex: '0 0 auto' });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-sidebar-panels'),
    ).toMatchObject({ flex: '1 1 0' });
    expect(
      mobileDeclarations(
        touch,
        ".abyss-documents .abyss-reader-panel-searchbar > [role='searchbox']",
      ),
    ).toMatchObject({
      'min-height': 'var(--abyss-touch)',
    });
    expect(
      mobileDeclarations(touch, '.abyss-documents .abyss-reader-outline-chevron'),
    ).toMatchObject({
      width: 'var(--abyss-touch)',
      'min-width': 'var(--abyss-touch)',
      height: 'var(--abyss-touch)',
      'min-height': 'var(--abyss-touch)',
    });
    expect(touch.toString()).not.toContain('.abyss-reader-outline-chevron.is-interactive::after');
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-annotation-editor-actions'),
    ).toMatchObject({ 'grid-column': '2', 'grid-row': '1' });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-annotation-editor-palette'),
    ).toMatchObject({ 'grid-column': '1', 'flex-wrap': 'wrap' });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-annotation-editor-popover'),
    ).toMatchObject({ 'grid-template-columns': 'minmax(0, 1fr) auto' });
    expect(topLevelDeclarations(root, '.abyss-documents')['--abyss-touch']).toBe(
      'max(var(--input-height), calc(var(--size-4-8) + var(--size-4-3)))',
    );
    expect(mobileDeclarations(touch, ".abyss-documents [data-action='retry']")).toMatchObject({
      'min-height': 'var(--abyss-touch)',
    });
    expect(mobileDeclarations(touch, '.abyss-documents .abyss-annotation-card-edit')).toMatchObject(
      {
        width: 'var(--abyss-touch)',
        'min-width': 'var(--abyss-touch)',
        'min-height': 'var(--abyss-touch)',
      },
    );
    expect(mobileDeclarations(touch, '.abyss-documents .abyss-annotation-card')).toMatchObject({
      'padding-inline-end': 'calc(var(--abyss-touch) + var(--abyss-space))',
    });
    expect(mobileDeclarations(touch, '.abyss-documents .abyss-annotation-card-row')).toMatchObject({
      'min-height': 'var(--abyss-touch)',
    });
  });

  it('keeps desktop outline rows and chevrons at native dense metrics', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-outline-row-shell'),
    ).toMatchObject({ height: '27px' });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-outline-chevron'),
    ).toMatchObject({
      width: '17px',
      'min-width': '17px',
      height: '27px',
      'min-height': '27px',
    });
    expect(
      topLevelDeclarations(root, '.abyss-documents .abyss-reader-outline-chevron .svg-icon'),
    ).toMatchObject({ width: 'var(--icon-xs)', height: 'var(--icon-xs)' });
  });

  it('stretches left-aligned annotation content instead of inheriting centered button layout', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const card = topLevelDeclarations(root, '.abyss-documents .abyss-annotation-card');
    const header = topLevelDeclarations(root, '.abyss-documents .abyss-annotation-card-header');
    const text = topLevelDeclarations(root, '.abyss-documents .abyss-annotation-card-text');

    expect(card).toMatchObject({
      'align-items': 'stretch',
      'justify-content': 'flex-start',
      'text-align': 'start',
    });
    expect(header).toMatchObject({ width: '100%' });
    expect(text).toMatchObject({ width: '100%' });
    expect(header).not.toHaveProperty('padding-inline-end');
    const prompt = topLevelDeclarations(
      root,
      '.abyss-documents .abyss-annotation-card-row [data-add-comment]',
    );
    const quote = topLevelDeclarations(root, '.abyss-documents .abyss-annotation-card-quote');
    expect(prompt.color).not.toBe(quote.color);
    expect(prompt['font-size']).toBe('var(--abyss-caption)');
    expect(await readFile('styles.css', 'utf8')).not.toContain('--abyss-annotation-action-width');
  });

  it('keeps direct navigation and one active split on a narrow reader leaf', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const narrow = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'container' &&
        node.params === 'abyss-reader (inline-size <= 600px)',
    );
    const priority = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'container' &&
        node.params === 'abyss-reader (inline-size <= 760px)',
    );
    const phone = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'container' &&
        node.params === 'abyss-reader (inline-size <= 420px) or (inline-size < 29rem)',
    );
    const coarsePointer = root.nodes.find(
      (node) =>
        node.type === 'atrule' && node.name === 'media' && node.params.includes('pointer: coarse'),
    );

    expect(topLevelDeclarations(root, '.abyss-documents .abyss-reader-toolbar')).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'minmax(max-content, 1fr) max-content minmax(max-content, 1fr)',
      'overflow-x': 'hidden',
    });
    expect(topLevelDeclarations(root, ".abyss-documents [data-toolbar-zone='left']")).toMatchObject(
      { 'justify-content': 'flex-start' },
    );
    expect(
      topLevelDeclarations(root, ".abyss-documents [data-toolbar-zone='center']"),
    ).toMatchObject({ 'justify-content': 'center' });
    expect(
      topLevelDeclarations(root, ".abyss-documents [data-toolbar-zone='right']"),
    ).toMatchObject({ 'justify-content': 'flex-end' });
    expect(topLevelDeclarations(root, '.abyss-documents[data-abyss-document]')).toMatchObject({
      'container-name': 'abyss-reader',
      'container-type': 'inline-size',
    });
    expect(
      mobileDeclarations(priority, '.abyss-documents .abyss-reader-fit-control'),
    ).toMatchObject({ display: 'none' });
    expect(
      mobileDeclarations(priority, '.abyss-documents .abyss-reader-toolbar-zoom'),
    ).toMatchObject({ display: 'none' });
    expect(
      mobileDeclarations(phone, '.abyss-documents .abyss-reader-toolbar-page-total'),
    ).toMatchObject({ display: 'none' });
    expect(mobileDeclarations(narrow, ".abyss-documents [data-control='previous-page']")).toEqual(
      {},
    );
    expect(mobileDeclarations(narrow, ".abyss-documents [data-control='next-page']")).toEqual({});
    expect(mobileDeclarations(narrow, ".abyss-documents [data-control='page-field']")).toEqual({});
    expect(
      topLevelDeclarations(
        root,
        '.abyss-documents .abyss-annotation-tool[data-inactive-tool]:not([hidden])',
      ),
    ).toMatchObject({ display: 'var(--abyss-inactive-tool-display, flex)' });
    expect(mobileDeclarations(narrow, '.abyss-documents .abyss-annotation-toolbar')).toMatchObject({
      '--abyss-inactive-tool-display': 'none',
    });
    expect(
      mobileDeclarations(coarsePointer, '.abyss-documents .abyss-reader-toolbar-button'),
    ).toMatchObject({
      width: 'var(--abyss-touch)',
      'min-width': 'var(--abyss-touch)',
      'min-height': 'var(--abyss-touch)',
    });
    expect(topLevelDeclarations(root, '.abyss-documents .abyss-reader-tool-color')).toMatchObject({
      display: 'none',
    });
    expect(
      topLevelDeclarations(
        root,
        ".abyss-documents .abyss-annotation-tool[aria-pressed='true'] .abyss-reader-tool-color",
      ),
    ).toMatchObject({ display: 'block', height: '3px' });
    expect(
      mobileDeclarations(coarsePointer, '.abyss-documents .abyss-reader-toolbar'),
    ).toMatchObject({ '--abyss-reader-toolbar-control-size': 'var(--abyss-touch)' });
    expect(
      mobileDeclarations(coarsePointer, '.abyss-documents .abyss-annotation-card'),
    ).toMatchObject({
      'min-height': 'var(--abyss-touch)',
    });
    const splitLeaf = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'container' &&
        node.params === 'abyss-reader (inline-size < 290px) or (inline-size < 18rem)',
    );
    expect(
      mobileDeclarations(splitLeaf, ".abyss-documents [data-toolbar-zone='right']"),
    ).toMatchObject({
      'grid-column': '1 / -1',
    });
    const compact = coarsePointer.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'container' &&
        node.params === 'abyss-reader (inline-size <= 600px)',
    );
    expect(mobileDeclarations(compact, '.abyss-documents .abyss-reader-toolbar')).toMatchObject({
      display: 'flex',
      'flex-wrap': 'wrap',
      'padding-block': '0',
    });
    expect(
      mobileDeclarations(compact, ".abyss-documents [data-toolbar-zone='right']"),
    ).toMatchObject({ 'margin-inline-start': 'auto' });
    expect(compact.toString()).not.toContain("[data-annotation-tool='select']");
    expect(
      mobileDeclarations(coarsePointer, '.abyss-documents .abyss-annotation-colors'),
    ).toMatchObject({
      'border-top': '0',
      'min-height': 'var(--abyss-touch)',
      'padding-block': '0',
    });
    expect(
      mobileDeclarations(coarsePointer, '.abyss-documents .abyss-annotation-toolbar'),
    ).toMatchObject({ '--abyss-inactive-tool-display': 'none' });
    expect(
      mobileDeclarations(coarsePointer, '.abyss-documents .abyss-reader-toolbar-zoom-button'),
    ).toEqual({});
  });

  it('docks the desktop sidebar, overlays it only when narrow, and gives touch controls 44px targets', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const narrowReader = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'container' &&
        node.params === 'abyss-reader (inline-size <= 600px)',
    );
    const viewportMobile = root.nodes.find(
      (node) =>
        node.type === 'atrule' && node.name === 'media' && node.params === '(width <= 600px)',
    );
    const touch = root.nodes.find(
      (node) =>
        node.type === 'atrule' && node.name === 'media' && node.params.includes('pointer: coarse'),
    );
    expect(topLevelDeclarations(root, '.abyss-documents .abyss-reader-sidebar')).toMatchObject({
      position: 'relative',
    });
    expect(
      mobileDeclarations(narrowReader, '.abyss-documents .abyss-reader-sidebar'),
    ).toMatchObject({
      'min-width': '0',
      position: 'absolute',
      'inset-inline-start': '0',
      width: 'min(var(--abyss-reader-sidebar-width), 90%)',
    });
    expect(mobileDeclarations(viewportMobile, '.abyss-documents .abyss-reader-sidebar')).toEqual(
      {},
    );
    expect(
      mobileDeclarations(touch, '.abyss-documents .abyss-reader-toolbar-button'),
    ).toMatchObject({
      width: 'var(--abyss-touch)',
      'min-width': 'var(--abyss-touch)',
      'min-height': 'var(--abyss-touch)',
    });
  });

  it('keeps focused text inputs visibly outlined for pointer and programmatic focus', async () => {
    const root = postcss.parse(await readFile('styles.css', 'utf8'));
    const selectors = [];
    root.walkRules((rule) => selectors.push(...rule.selectors));

    expect(selectors).toContain('.abyss-documents .abyss-reader-toolbar-page-field:focus');
    expect(selectors).toContain('.abyss-documents .abyss-reader-search-input:focus');
  });

  it('colors only quote callouts with hex metadata outside the reader', async () => {
    const css = await readFile('styles.css', 'utf8');
    const selector = ".callout[data-callout='quote']:where([data-callout-metadata^='#'])";
    expect(css).toContain(selector);
    expect(css).toContain('attr(data-callout-metadata type(<color>), revert-rule)');
    expect(() => assertScopedSelectors(selector + ' { color:red }')).toThrow(/Unscoped selector/u);
    expect(() => assertScopedSelectors('.callout { --callout-color:red }')).toThrow();
  });

  it('ships scoped settings, stored-width docking, safe-area mobile, and reduced motion', async () => {
    const output = await readFile('styles.css', 'utf8');
    const root = postcss.parse(output);
    const selectors = [];
    root.walkRules((rule) => selectors.push(rule.selector));

    expect(() => assertScopedSelectors('.abyss-documents-example { color: red }')).toThrow(
      'Unscoped selector',
    );
    expect(selectors).toContain('.abyss-documents.abyss-documents-settings');
    expect(selectors).toContain('.abyss-documents .abyss-reader-sidebar.is-mobile');
    expect(topLevelDeclarations(root, '.abyss-documents.view-content')).toMatchObject({
      'padding-block-start': '0',
    });
    expect(
      topLevelDeclarations(root, '.abyss-documents.view-content:is(.is-mobile *)'),
    ).toMatchObject({
      overflow: 'clip',
      padding: '0',
    });
    expect(topLevelDeclarations(root, '.abyss-documents.abyss-reading-overlay')).toMatchObject({
      color: 'inherit',
      'color-scheme': 'inherit',
    });
    expect(
      topLevelDeclarations(root, '.abyss-documents.abyss-reading-overlay.menu.mod-sheet'),
    ).toMatchObject({ width: 'auto', height: 'auto' });
    expect(selectors).toContain(
      '.abyss-documents :where(.abyss-reader-sidebar.is-mobile) .abyss-reader-tab-label',
    );
    expect(output).toContain('width: var(--abyss-reader-sidebar-width)');
    const mobileRoot = topLevelDeclarations(
      root,
      '.abyss-documents[data-abyss-document]:is(.is-phone.is-floating-nav *):not([popover])',
    );
    expect(mobileRoot['padding-block-end']).toContain('var(--navbar-height');
    expect(mobileRoot['padding-block-end']).toContain('var(--keyboard-height');
    expect(output).toContain('env(safe-area-inset-bottom)');
    const reducedMotion = root.nodes.find(
      (node) =>
        node.type === 'atrule' &&
        node.name === 'media' &&
        node.params === '(prefers-reduced-motion: reduce)',
    );
    expect(reducedMotion?.toString()).toContain('scroll-behavior: auto');
    expect(reducedMotion?.toString()).toContain('transition: none');
    expect(() => assertScopedSelectors(output)).not.toThrow();
  });
});
