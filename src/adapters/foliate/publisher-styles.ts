const maxStyleLength = 16 * 1024 * 1024;

// Both desktop and mobile inherit Obsidian's ban on blob: stylesheets.
// Foliate has already resolved each stylesheet's font and image URLs.
// Keep those URLs and their lifetime under the publication's control.
export async function inlinePublisherStyles(host: Window, chapter: Document): Promise<void> {
  // Bound repeated imports as well as cycles in the publication's CSS graph.
  const sources = new Map<string, string | null>();
  const rulesFor = chapterParser(host.document);
  let remaining = maxStyleLength;
  let outputRemaining = maxStyleLength;
  let sheets = 0;
  async function load(href: string, parents: string[]): Promise<string | null> {
    if (!href.startsWith('blob:') || parents.includes(href)) return null;
    if (++sheets > 256) throw new Error('Too many EPUB stylesheets.');
    let css = sources.get(href);
    if (css === undefined) {
      css = await readStylesheet(host, href);
      sources.set(href, css);
    }
    if (css === null) return null;
    remaining -= css.length;
    if (remaining < 0) throw new Error('EPUB stylesheets too large.');
    return css;
  }

  // An inherited media query or layer name can be repeated in every child.
  function emit(css: string): string {
    outputRemaining -= css.length;
    if (outputRemaining < 0) throw new Error('EPUB stylesheets too large.');
    return css;
  }

  function insertImport(
    el: Element,
    text: string,
    rules: string[],
    conditions: CSSImportRule[],
  ): Element {
    // An earlier @layer statement must establish the layer order first.
    if (rules.length > 0) el.before(styleElement(el, emit(wrapRules(rules.splice(0), conditions))));
    const child = styleElement(el, text);
    el.before(child);
    return child;
  }

  // Each imported sheet has its own namespace bindings. Insert it before
  // its parent and keep @namespace outside any conditional group rules.
  async function expand(
    el: Element,
    parents: string[],
    conditions: CSSImportRule[],
  ): Promise<void> {
    const css = el.textContent;
    if (conditions.length === 0 && !/@import/iu.test(css)) {
      emit(css);
      return;
    }
    const namespaces: string[] = [];
    const rules: string[] = [];
    for (const rule of rulesFor(css)) {
      if ('href' in rule) {
        const imported = rule as CSSImportRule;
        const text = await load(imported.href, parents);
        if (text === null) continue;
        const child = insertImport(el, text, rules, conditions);
        await expand(child, [...parents, imported.href], importConditions(conditions, imported));
      } else if ('namespaceURI' in rule) namespaces.push(rule.cssText);
      else rules.push(rule.cssText);
    }
    const body = wrapRules(rules, conditions);
    el.replaceChildren(emit([...namespaces, body].join('\n')));
  }

  for (const el of chapter.querySelectorAll('style, link[rel="stylesheet"]')) {
    if (el.localName === 'style') await expand(el, [], []);
    else {
      const href = el.getAttribute('href') ?? '';
      const css = await load(href, []);
      if (css === null) {
        el.remove();
        continue;
      }
      const style = styleElement(el, css);
      if (el.hasAttribute('id')) style.id = el.id;
      el.replaceWith(style);
      await expand(style, [href], []);
    }
  }
}

function importConditions(conditions: CSSImportRule[], rule: CSSImportRule): CSSImportRule[] {
  return rule.layerName != null || rule.supportsText != null || rule.media.mediaText !== ''
    ? [...conditions, rule]
    : conditions;
}

async function readStylesheet(host: Window, href: string): Promise<string | null> {
  try {
    const response = await host.fetch(href);
    if (response.headers.get('content-type') !== 'text/css') return null;
    return await response.text();
  } catch (cause) {
    console.warn('[abyss-documents] Could not load EPUB stylesheet', { href, cause });
    return null;
  }
}

function styleElement(el: Element, css: string): Element {
  const style = el.ownerDocument.createElementNS('http://www.w3.org/1999/xhtml', 'style');
  for (const attr of ['media', 'title']) {
    const value = el.getAttribute(attr);
    if (value !== null) style.setAttribute(attr, value);
  }
  style.textContent = css;
  return style;
}

// Parse imports without activating their styles or requests in the reader.
function chapterParser(doc: Document): (css: string) => CSSRule[] {
  const parsed = new Map<string, CSSRule[]>();
  let detached: Document | undefined;
  return (css) => {
    const cached = parsed.get(css);
    if (cached !== undefined) return cached;
    detached ??= doc.implementation.createHTMLDocument();
    const style = detached.createElement('style');
    style.textContent = css;
    detached.head.append(style);
    const rules = Array.from(style.sheet?.cssRules ?? []);
    style.remove();
    parsed.set(css, rules);
    return rules;
  };
}

function wrapRules(rules: string[], conditions: CSSImportRule[]): string {
  return conditions.reduceRight((css, { media, supportsText, layerName }) => {
    let result = css;
    if (media.mediaText !== '') result = `@media ${media.mediaText} { ${result} }`;
    if (supportsText != null) result = `@supports (${supportsText}) { ${result} }`;
    if (layerName != null) result = `@layer ${layerName} { ${result} }`;
    return result;
  }, rules.join('\n'));
}
