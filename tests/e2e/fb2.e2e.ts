import { browser, expect } from '@wdio/globals';
import type { BookRenderer } from 'foliate-js/paginator.js';
import { afterEach, describe, it } from 'mocha';
import { Key } from 'webdriverio';
import { MobiSource } from '../../src/adapters/foliate/mobi-source.js';
import type { DocumentViewport } from '../../src/document-core/document.js';
import {
  captureAnnotationSaveBaseline,
  isVerifiedAnnotationSaveSettled,
  readAnnotationSaveLifecycleSnapshot,
} from './annotation-save-oracle.js';
import { nightWalk, nightWalkFormats, type NightWalkFormat } from './reflow-book.js';

type Reader = {
  controller: { viewport: DocumentViewport; textScale: number };
  searchDocument(): void;
};
type Paginator = BookRenderer & { page: number };

const passage = 'Маяк 🌙 117';

async function openBook(path: string, bytes: Uint8Array) {
  const view = await browser.executeObsidian(
    async ({ app }, name, data) => {
      const file = await app.vault.createBinary(name, Uint8Array.from(data).buffer);
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(file, { active: true });
      return leaf.view.getViewType();
    },
    path,
    Array.from(bytes),
  );
  expect(view).toBe('abyss-document-view');
  await waitForPage(1);
}

async function waitForPage(expected: number) {
  await browser.waitUntil(async () =>
    browser.execute((number) => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
      return renderer?.page === number;
    }, expected),
  );
}

async function openSavedCopy(path: string): Promise<unknown> {
  const embedded = await browser.executeObsidian(async ({ app }, name) => {
    const bytes = await app.vault.adapter.readBinary(name);
    const copy = await app.vault.createBinary(name.replace(/\.(fb2|mobi)$/u, ' copy.$1'), bytes);
    await app.workspace.getLeaf(false).openFile(copy, { active: true });
    if (name.endsWith('.mobi')) return Array.from(new Uint8Array(bytes));
    const xml = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'application/xml');
    const field = xml.querySelector(
      'description > custom-info[info-type="urn:abyss-documents:reader:1"]',
    );
    if (field === null) throw new Error('Missing reader metadata on disk');
    return field.textContent;
  }, path);
  if (Array.isArray(embedded)) return new MobiSource(Uint8Array.from(embedded)).state;
  return JSON.parse(Buffer.from(embedded, 'base64').toString('utf8')) as unknown;
}

async function checkQuietReopen(path: string) {
  const saved = await browser.executeObsidian(async ({ app }, name) => {
    const file = app.vault.getFileByPath(name);
    if (file === null) throw new Error('Missing saved book');
    const before = file.stat.mtime;
    await app.workspace.getLeaf(false).openFile(file, { active: true });
    return before;
  }, path);
  await browser.waitUntil(async () =>
    browser.execute((text) => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
      const doc = renderer?.getContents()[0]?.doc;
      const inner = doc?.defaultView?.frameElement?.getBoundingClientRect();
      const marker = doc?.querySelector('em');
      if (frame === null || inner === undefined || marker?.textContent !== text) return false;
      const rect = marker.getBoundingClientRect();
      return (
        rect.width > 0 &&
        inner.left + rect.left >= 0 &&
        inner.left + rect.right <= frame.clientWidth &&
        inner.top + rect.top >= 0 &&
        inner.top + rect.bottom <= frame.clientHeight
      );
    }, passage),
  );
  await closeBook();
  expect(
    await browser.executeObsidian(
      ({ app }, name) => app.vault.getFileByPath(name)?.stat.mtime,
      path,
    ),
  ).toBe(saved);
}

async function closeBook() {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view'))
      await leaf.setViewState({ type: 'empty' });
  });
}

async function turn(direction: 'right' | 'left') {
  if (!browser.isAndroid) {
    await browser.keys(direction === 'right' ? Key.ArrowRight : Key.ArrowLeft);
    return;
  }
  const { x, y, width, height } = await browser.execute<
    { x: number; y: number; width: number; height: number },
    [{ elementId: string }]
  >('mobile: viewportElementRect', {
    elementId: await browser.$('.abyss-book-frame').elementId,
  });
  await browser.execute('mobile: clickGesture', {
    x: Math.round(x + width * (direction === 'right' ? 0.94 : 0.06)),
    y: Math.round(y + height / 2),
  });
}

async function chapterLink(selector: string, text: string, click = true) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (target, expected, activate) => {
          const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
          const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
          const doc = renderer?.getContents()[0]?.doc;
          const link = doc?.querySelector<HTMLElement>(target);
          if (link == null || doc?.body.innerText.includes(expected) !== true) return false;
          if (target === '.abyss-note-back') {
            const inner = doc.defaultView?.frameElement?.getBoundingClientRect();
            const rect = link.getBoundingClientRect();
            const x = rect.x + rect.width / 2;
            const y = rect.y + rect.height / 2;
            if (
              inner === undefined ||
              frame == null ||
              rect.left + inner.left < 0 ||
              rect.right + inner.left > frame.clientWidth ||
              rect.top + inner.top < 0 ||
              rect.bottom + inner.top > frame.clientHeight ||
              doc.elementFromPoint(x, y) !== link
            )
              return false;
          }
          if (activate) link.click();
          return true;
        },
        selector,
        text,
        click,
      ),
    { timeoutMsg: `Missing ${selector} beside ${text}` },
  );
}

async function waitForHighlight(prefix: string, quote: string) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (key, expected) => {
          const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
          const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
          const highlights = renderer?.getContents()[0]?.doc.defaultView?.CSS.highlights;
          return Array.from(highlights ?? []).some(
            ([name, ranges]) =>
              name.startsWith(key) &&
              Array.from(ranges).some((range) => (range as Range).toString() === expected),
          );
        },
        prefix,
        quote,
      ),
    { timeoutMsg: `Missing ${prefix} highlight on “${quote}”` },
  );
}

for (const format of nightWalkFormats) {
  describe(`Reading an offline ${format.toUpperCase()} book`, () => {
    checkReading(format);
  });
}

function checkReading(format: NightWalkFormat) {
  const book = nightWalk(format, passage);
  afterEach(closeBook);

  it('turns pages, follows the outline, returns from a footnote and searches another chapter', async () => {
    await openBook(`Documents/Bridge.${format}`, book);
    await turn('right');
    await waitForPage(2);
    await turn('left');
    await waitForPage(1);
    await browser.$('[data-control=sidebar]').click();
    await browser.$('[data-tab=outline]').click();
    const heading = browser.$('[data-outline-id="toc-1"] [data-outline-label]');
    await expect(heading).toHaveText('The bridge');
    await heading.click();
    await chapterLink('[role=doc-noteref]', 'Crossing the river', false);
    await browser.execute(() => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      frame?.style.setProperty('max-width', '390px', 'important');
    });
    const progress = await browser.$('[data-control=progress]').getText();
    await chapterLink('[role=doc-noteref]', 'Crossing the river');
    await chapterLink('.abyss-note-back', 'The bridge was built in spring.', false);
    await expect(browser.$('[data-control=progress]')).toHaveText(progress);
    await chapterLink('.abyss-note-back', 'The bridge was built in spring.');
    await chapterLink('[role=doc-noteref]', 'Crossing the river', false);
    await browser.executeObsidian(({ app }) => {
      const reader = app.workspace.getMostRecentLeaf()?.view as unknown as Reader;
      reader.searchDocument();
    });
    const input = browser.$('input[placeholder="Search document"]');
    await input.waitForDisplayed();
    await input.setValue('Lantern');
    await expect(browser.$('.abyss-reader-search-page')).toHaveText('The river');
    await browser.$('[data-search-result]').click();
    await waitForHighlight('book-search', 'Lantern');
  });

  it('saves a pen selection and paints the same words in a fresh copy', async () => {
    const path = `Documents/Lantern.${format}`;
    await openBook(path, book);
    const baseline = await captureAnnotationSaveBaseline();
    await browser.execute(() => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
      const doc = renderer?.getContents()[0]?.doc;
      const win = doc?.defaultView;
      const words = doc?.querySelector('strong');
      if (win == null || words == null) throw new Error('Missing pen target');
      const rect = words.getBoundingClientRect();
      const stroke = (type: string, clientX: number) => {
        words.dispatchEvent(
          new win.PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY: rect.top + rect.height / 2,
            pointerId: 7,
            pointerType: 'pen',
            isPrimary: true,
            button: 0,
          }),
        );
      };
      stroke('pointerdown', rect.left + 1);
      stroke('pointermove', rect.right - 1);
      stroke('pointerup', rect.right - 1);
    });
    const editor = browser.$('[data-annotation-editor-popover]:not([hidden])');
    await editor.waitForDisplayed();
    await editor.$('[data-editor-color="#5fb236"]').click();
    // The shared editor defers autosave while a comment is still editable.
    await expect(editor.$('[data-action="delete-annotation"]')).toBeDisplayed();
    await browser.keys(Key.Escape);
    await editor.waitForDisplayed({ reverse: true });
    await browser.waitUntil(
      async () =>
        isVerifiedAnnotationSaveSettled(await readAnnotationSaveLifecycleSnapshot(), baseline),
      { timeout: 10000 },
    );
    await closeBook();
    expect(await openSavedCopy(path)).toMatchObject({
      marks: [{ exact: 'Lantern light', color: '#5fb236' }],
    });
    await waitForHighlight('abyss-', 'Lantern light');
  });

  it('resumes the same line in a narrow, paginated copy after scrolling and closing immediately', async () => {
    const path = `Documents/Walk.${format}`;
    await openBook(path, book);
    const originalScale = await browser.executeObsidian(({ app }) => {
      const reader = app.workspace.getMostRecentLeaf()?.view as unknown as Reader;
      // Emulate a different system typeface in the source WebView only.
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
      const doc = renderer?.getContents()[0]?.doc;
      if (doc === undefined) throw new Error('Missing source chapter');
      doc.body.style.fontFamily = 'monospace';
      const scale = reader.controller.textScale;
      reader.controller.viewport.setScale?.(1);
      reader.controller.viewport.setLayout?.({ pages: 'single', scrolling: 'continuous' });
      return scale;
    });
    try {
      await checkSavedPassage(path);
    } finally {
      // Reflow scale is shared by every book opened in this vault.
      await browser.executeObsidian(({ app }, scale) => {
        const view = app.workspace.getMostRecentLeaf()?.view;
        if (view?.getViewType() === 'abyss-document-view')
          (view as unknown as Reader).controller.viewport.setScale?.(scale);
      }, originalScale);
    }
  });

  async function checkSavedPassage(path: string) {
    await browser.waitUntil(async () =>
      browser.execute(() => {
        const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
        return renderer?.scrolled === true && renderer.viewSize > 4200;
      }),
    );
    const before = await browser.executeObsidian(async ({ app }, text) => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
      const doc = renderer?.getContents()[0]?.doc;
      const win = doc?.defaultView;
      const marker = doc?.querySelector('em');
      const root = win?.frameElement?.getRootNode() as ShadowRoot;
      const scroller = root.querySelector<HTMLElement>('#container');
      if (frame === null || win == null || marker?.textContent !== text || scroller === null)
        throw new Error('Missing scroll target');
      const family = win.getComputedStyle(marker).fontFamily;
      const fontSize = parseFloat(win.getComputedStyle(marker).fontSize);
      const width = frame.clientWidth;
      const top = marker.getBoundingClientRect().top;
      scroller.scrollTop = top + 1;
      if (Math.abs(scroller.scrollTop - top) > 2)
        throw new Error('Could not scroll to the passage');
      // Close on the first visible frame, before the paginator settles.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await app.workspace.getMostRecentLeaf()?.setViewState({ type: 'empty' });
      return { family, fontSize, width };
    }, passage);

    expect(before.family).toContain('monospace');
    await checkQuietReopen(path);
    expect(await openSavedCopy(path)).toMatchObject({
      position:
        format === 'mobi'
          ? expect.stringMatching(/^mobi:1:f0:[1-9]\d*:[a-f0-9]{8}$/u)
          : expect.stringContaining(passage),
    });
    await browser.executeObsidian(({ app }, width) => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      frame?.style.setProperty('width', `${String(Math.min(width - 48, 350))}px`, 'important');
      const reader = app.workspace.getMostRecentLeaf()?.view as unknown as Reader;
      reader.controller.viewport.setScale?.(1.4);
    }, before.width);
    let checks: Record<string, boolean> = {};
    await browser.waitUntil(
      async () => {
        checks = await browser.execute(
          ({ width, fontSize, family }, text): Record<string, boolean> => {
            const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
            const renderer = frame?.contentDocument?.querySelector<Paginator>('foliate-paginator');
            const doc = renderer?.getContents()[0]?.doc;
            const win = doc?.defaultView;
            const inner = win?.frameElement?.getBoundingClientRect();
            const marker = doc?.querySelector('em');
            if (
              frame === null ||
              win == null ||
              inner === undefined ||
              marker?.textContent !== text
            )
              return { passageFound: false };
            const rect = marker.getBoundingClientRect();
            const style = win.getComputedStyle(marker);
            return {
              paginated: renderer?.scrolled === false,
              narrower: frame.clientWidth < width,
              changedFamily: style.fontFamily !== family,
              largerFont: parseFloat(style.fontSize) > fontSize,
              leftVisible: inner.left + rect.left >= 0,
              rightVisible: inner.left + rect.right <= frame.clientWidth,
              topVisible: inner.top + rect.top >= 0,
              bottomVisible: inner.top + rect.bottom <= frame.clientHeight,
            };
          },
          before,
          passage,
        );
        return Object.values(checks).every(Boolean);
      },
      {
        timeoutMsg: () =>
          `The unique ${format} passage must be visible after reflow. ${JSON.stringify(checks)}`,
      },
    );
  }
}
