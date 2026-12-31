import { $, $$, browser, expect } from '@wdio/globals';
import { afterEach, describe, it } from 'mocha';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { obsidianPage } from 'wdio-obsidian-service';
import { Key } from 'webdriverio';
import { chooseCardAction } from './annotation-menu.js';
import {
  captureAnnotationSaveBaseline,
  isVerifiedAnnotationSaveSettled,
  readAnnotationSaveLifecycleSnapshot,
  type AnnotationSaveBaseline,
} from './annotation-save-oracle.js';
import { checkChapterSelection, checkFixedPage, checkPublisherFont } from './epub-styles.js';
import { waitForPdfPageReady } from './pdf-ready.js';
import { bookFormats, twoChapters, type BookFormat } from './reflow-book.js';
import { checkVirtualSearch } from './virtual-search.js';

const pluginId = 'abyss-documents';

interface MobileRuntimeMetrics {
  readonly activeAnnotationOperations: {
    readonly serializations: number;
    readonly writes: number;
  };
  readonly counters: {
    readonly annotationSaveFailures: number;
    readonly annotationSaveRecoveries: number;
    readonly annotationSaves: number;
    readonly maxAnnotationCards: number;
    readonly maxAnnotationPanelNodes: number;
    readonly maxConcurrentSerializations: number;
    readonly maxConcurrentWrites: number;
    readonly workerUrlsActive: number;
    readonly workersStarted: number;
  };
}

async function openPdf(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, documentPath) => {
    await app.workspace.openLinkText(documentPath, '', false);
  }, path);
  await $('[data-abyss-document]').waitForDisplayed({ timeout: 20_000 });
}

async function waitForFirstPage(): Promise<void> {
  // On large Android screens PDF.js can paint an extra, unclassed detail
  // canvas. Wait for the active page to finish rendering and settle instead.
  try {
    await waitForPdfPageReady();
  } catch (cause) {
    const state = await browser.executeObsidian(({ app }) => {
      const leaf = app.workspace.getMostRecentLeaf();
      const readers = app.workspace.getLeavesOfType('abyss-document-view');
      return readers.map((reader) => {
        const view = reader.view as unknown as {
          controller?: {
            viewport?: {
              pagesInitialized?: boolean;
              resizeFrame?: number | null;
              viewer?: {
                getPageView(
                  index: number,
                ): { renderingState: number; div: HTMLElement } | undefined;
              };
            };
          };
        };
        const viewport = view.controller?.viewport;
        const page = viewport?.viewer?.getPageView(0);
        const canvas = page?.div.querySelector<HTMLCanvasElement>('canvas:not(.detailView)');
        const root = reader.view.containerEl.querySelector<HTMLElement>('[data-document-viewport]');
        return {
          recent: reader === leaf,
          initialized: viewport?.pagesInitialized,
          resize: viewport?.resizeFrame,
          client: [root?.clientWidth, root?.clientHeight],
          outer: [root?.offsetWidth, root?.offsetHeight],
          rendered: page?.renderingState,
          size: [canvas?.width, canvas?.height],
          connected: canvas?.isConnected,
          page: reader.view.containerEl.querySelector<HTMLInputElement>(
            '[data-control="page-field"]',
          )?.value,
        };
      });
    });
    console.error('Android reader not ready', JSON.stringify(state));
    throw cause;
  }
}

async function closeReaderLeaves(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view')) {
      const controller = (leaf.view as unknown as { controller?: { close(): Promise<void> } })
        .controller;
      await controller?.close();
      await leaf.setViewState({ type: 'empty', state: {} });
    }
  });
}

async function resetWorkingPdf(sourcePath: string, targetPath: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, input) => {
      const source = app.vault.getFileByPath(input.sourcePath);
      if (source === null) throw new Error(`Fixture unavailable: ${input.sourcePath}`);
      const existing = app.vault.getAbstractFileByPath(input.targetPath);
      if (existing !== null) await app.fileManager.trashFile(existing);
      await app.vault.createBinary(input.targetPath, await app.vault.readBinary(source));
    },
    { sourcePath, targetPath },
  );
}

async function runtimeMetrics(): Promise<MobileRuntimeMetrics> {
  return browser.execute(() => {
    const metrics = (window as Window & { __abyssDocumentsPerformance?: MobileRuntimeMetrics })
      .__abyssDocumentsPerformance;
    if (metrics === undefined) throw new Error('Reader instrumentation is unavailable.');
    return metrics;
  });
}

async function waitForAnnotationSave(baseline: AnnotationSaveBaseline): Promise<void> {
  await browser.waitUntil(
    async () =>
      isVerifiedAnnotationSaveSettled(await readAnnotationSaveLifecycleSnapshot(), baseline),
    {
      timeout: 20_000,
      timeoutMsg: 'Android annotation save did not reach a verified settled state.',
    },
  );
}

async function vaultFileSha256(path: string): Promise<string> {
  return browser.executeObsidian(async ({ app }, filePath) => {
    const file = app.vault.getFileByPath(filePath);
    if (file === null) throw new Error(`PDF unavailable: ${filePath}`);
    const bytes = await app.vault.readBinary(file);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }, path);
}

async function nativeCenter(selector: string): Promise<{ x: number; y: number }> {
  const element = $(selector);
  // ChromeDriver's CDP touch injection disables native long-press recognition.
  // UiAutomator2 translates this WebView element to actual Android coordinates.
  const bounds = await browser.execute<
    { x: number; y: number; width: number; height: number },
    [{ elementId: string }]
  >('mobile: viewportElementRect', {
    elementId: await element.elementId,
  });
  return {
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  };
}

async function dismissSidebarFromDocument(): Promise<void> {
  await expect($('[data-region="sidebar"]')).toBeDisplayed();
  const { x } = await nativeCenter('[data-control="overflow"]');
  const { y } = await nativeCenter('[data-document-viewport]');
  await browser.execute('mobile: clickGesture', { x, y });
  await expect($('[data-region="sidebar"]')).not.toBeDisplayed();
}

describe('EPUB gestures on Android', () => {
  afterEach(closeReaderLeaves);

  it('sizes a fixed page from its first local image without viewport metadata', checkFixedPage);

  it('renders a publisher font from a linked stylesheet and a relative import', checkPublisherFont);

  it(
    'keeps both selection handles on a later page outside a centered heading',
    checkChapterSelection,
  );
});

for (const format of bookFormats) {
  describe(`${format} reading gestures on Android`, () => {
    checkReadingGestures(format);
  });
}

function checkReadingGestures(format: BookFormat) {
  afterEach(closeReaderLeaves);

  async function openTouchBook() {
    const bytes = twoChapters(
      format,
      Array.from(
        { length: 140 },
        () => 'Morning sunlight reached the other side of the river.',
      ).join('</p><p>'),
    );
    await browser.executeObsidian(
      async ({ app }, data, extension) => {
        const file = await app.vault.createBinary(
          `Documents/Touch-${String(Date.now())}.${extension}`,
          Uint8Array.from(data).buffer,
        );
        await app.workspace.getLeaf(false).openFile(file, { active: true });
      },
      Array.from(bytes),
      format,
    );
    const page = async () =>
      browser.execute(() => {
        const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const el = host?.contentDocument?.querySelector('foliate-paginator') as
          (Element & { page: number }) | null;
        return el?.page ?? 0;
      });
    await browser.waitUntil(async () => (await page()) === 1);
    return page;
  }
  async function pressTargets() {
    const center = await nativeCenter('.abyss-book-frame');
    return browser.execute((origin) => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = host?.contentDocument?.querySelector('foliate-paginator') as
        (Element & { getContents(): Array<{ doc: Document }> }) | null;
      const doc = renderer?.getContents()[0]?.doc;
      const paragraph = doc?.querySelectorAll('p')[1];
      const inner = doc?.defaultView?.frameElement?.getBoundingClientRect();
      if (host == null || doc === undefined || paragraph === undefined || inner === undefined)
        throw new Error('Missing reading surface');
      const range = doc.createRange();
      range.selectNodeContents(paragraph);
      const rect = range.getClientRects()[0];
      if (rect === undefined) throw new Error('Empty paragraph');
      const offset = (css: number) => Math.round(css * devicePixelRatio);
      const edge = offset(host.clientWidth / 2 - 24);
      return {
        x: origin.x + offset(inner.x + rect.x + 20 - host.clientWidth / 2),
        y: origin.y + offset(inner.y + rect.y + rect.height / 2 - host.clientHeight / 2),
        left: origin.x - edge,
        right: origin.x + edge,
      };
    }, center);
  }
  const input = async (...args: Array<string | number>) =>
    browser.execute('mobile: shell', {
      command: 'input',
      args: ['touchscreen', ...args].map(String),
    });
  it('uses a serif face for unstyled reflowable book text on Android', async () => {
    await openTouchBook();
    const family = await browser.execute(() => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = host?.contentDocument?.querySelector('foliate-paginator') as
        (Element & { getContents(): Array<{ doc: Document }> }) | null;
      const doc = el?.getContents()[0]?.doc;
      const paragraph = doc?.querySelector('p');
      return paragraph == null ? null : doc?.defaultView?.getComputedStyle(paragraph).fontFamily;
    });
    expect(family).toBe('serif');
  });

  it('lets a long press select text and the first edge tap dismiss it without turning', async () => {
    const page = await openTouchBook();
    const { x, y, right, left } = await pressTargets();
    const editor = $('[data-annotation-editor-popover]:not([hidden])');
    await input('swipe', x, y, x, y, 780);
    await editor.waitForDisplayed();
    await input('tap', right, y);
    await editor.waitForDisplayed({ reverse: true });
    expect(await page()).toBe(1);
    await input('tap', right, y);
    await browser.waitUntil(async () => (await page()) === 2);
    await input('tap', left, y);
    await browser.waitUntil(async () => (await page()) === 1);
  });
  it('enters and leaves reading mode by double tap and shows the toolbar on a single tap', async () => {
    await openTouchBook();
    const frame = $('.abyss-book-frame');
    const original = await frame.elementId;
    const gesture = async (double: boolean) =>
      browser.execute(
        double ? 'mobile: doubleClickGesture' : 'mobile: clickGesture',
        await nativeCenter('.abyss-book-frame'),
      );
    const root = $('[data-abyss-document]');
    await gesture(true);
    await expect(root).toHaveAttribute('popover', 'manual');
    await expect($('[data-region="toolbar"]')).not.toBeDisplayed();
    await gesture(false);
    await expect($('[data-region="toolbar"]')).toBeDisplayed();
    await gesture(false);
    await expect($('[data-region="toolbar"]')).not.toBeDisplayed();
    await gesture(true);
    await expect(root).not.toHaveAttribute('popover');
    await expect($('[data-region="toolbar"]')).toBeDisplayed();
    expect(await $('.abyss-book-frame').elementId).toBe(original);
  });

  it('keeps the spread and comment together when the keyboard opens, then restores the page', async () => {
    const page = await openTouchBook();
    const { x, y } = await pressTargets();
    const frame = $('.abyss-book-frame');
    const initial = await frame.getSize('height');
    await input('swipe', x, y, x, y, 780);
    const field = 'textarea[aria-label="Comment"]';
    await $(field).waitForDisplayed();
    await browser.execute('mobile: clickGesture', await nativeCenter(field));
    await browser.waitUntil(
      async () =>
        browser.execute((selector) => {
          const el = document.querySelector(selector);
          return (
            el !== null &&
            document.activeElement === el &&
            parseFloat(getComputedStyle(el).getPropertyValue('--keyboard-height')) > 0 &&
            !document.body.hasClass('keyboard-animating')
          );
        }, field),
      { timeout: 10000 },
    );
    await browser.execute('mobile: shell', { command: 'input', args: ['text', 'check'] });
    const marker = $('.abyss-book-comment-indicator');
    await marker.waitForDisplayed();
    expect(await frame.getSize('height')).toBe(initial);
    expect(await page()).toBe(1);
    expect(
      await browser.execute(() => {
        const indicator = document
          .querySelector('.abyss-book-comment-indicator')
          ?.getBoundingClientRect();
        const sheet = document
          .querySelector('[data-annotation-editor-popover]')
          ?.getBoundingClientRect();
        const host = document.querySelector('[data-region="document"]')?.getBoundingClientRect();
        return (
          indicator != null &&
          sheet != null &&
          host != null &&
          indicator.top >= host.top &&
          indicator.bottom < sheet.top
        );
      }),
    ).toBe(true);
    await browser.execute('mobile: shell', {
      command: 'input',
      args: ['keyevent', 'KEYCODE_BACK'],
    });
    await browser.waitUntil(async () =>
      browser.execute(() => {
        const host = document.querySelector('[data-region="document"]');
        const frame = host?.querySelector('.abyss-book-frame');
        return (
          host != null &&
          frame != null &&
          Math.abs(host.getBoundingClientRect().top - frame.getBoundingClientRect().top) < 1 &&
          !document.body.hasClass('keyboard-animating')
        );
      }),
    );
    expect(await page()).toBe(1);
  });
}

describe('PDF reader foundation on Android', () => {
  afterEach(async () => {
    await closeReaderLeaves();
  });

  it('uses an overlay sidebar and a pinch-capable PDF viewer', async () => {
    await openPdf('Documents/text-12-pages.pdf');

    await $('[data-control="sidebar"]').click();
    await expect($('[data-region="sidebar"]')).toHaveElementClass('is-mobile');
    await expect($('[data-pinch-capable="true"]')).toExist();
  });

  it('zooms the PDF in and out with two native touch points', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();
    const viewport = '[data-document-viewport]';
    const pageWidth = () =>
      browser.execute(
        () => document.querySelector<HTMLElement>('[data-page-number="1"]')?.offsetWidth ?? 0,
      );
    const { x, y } = await nativeCenter(viewport);
    const side = Math.round(Math.min(x, y) * 0.85);
    const area = {
      left: x - Math.floor(side / 2),
      top: y - Math.floor(side / 2),
      width: side,
      height: side,
      percent: 0.45,
      speed: Math.round(side * 0.7),
    };
    const before = await pageWidth();
    await browser.execute('mobile: pinchOpenGesture', area);
    await browser.waitUntil(async () => (await pageWidth()) > before * 1.1, {
      timeoutMsg: 'Pinch open did not enlarge the PDF',
    });
    const enlarged = await pageWidth();
    await browser.execute('mobile: pinchCloseGesture', area);
    await browser.waitUntil(async () => (await pageWidth()) < enlarged * 0.95, {
      timeoutMsg: 'Pinch close did not shrink the PDF',
    });
    expect(await browser.execute(() => visualViewport?.scale)).toBe(1);
  });

  it('hides and restores the controls with a double tap without remounting the PDF', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();
    const viewport = '[data-document-viewport]';
    const original = await $(viewport).elementId;
    for (const reading of [true, false]) {
      await browser.execute('mobile: doubleClickGesture', await nativeCenter(viewport));
      await browser.waitUntil(
        async () =>
          browser.execute((expected) => {
            const reader = document.querySelector('[data-abyss-document]');
            const toolbar = reader?.querySelector<HTMLElement>('[data-region="toolbar"]');
            return (
              reader?.matches(':popover-open') === expected &&
              (toolbar?.offsetHeight === 0) === expected
            );
          }, reading),
        { timeout: 5000, timeoutMsg: 'Double tap did not toggle reading mode.' },
      );
      expect(await $(viewport).elementId).toBe(original);
    }
  });

  it('keeps the active marker when showing controls over a fullscreen page', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();
    const marker = $('[data-annotation-tool="highlight"]');
    await marker.click();
    await expect(marker).toHaveAttribute('aria-pressed', 'true');
    const viewport = '[data-document-viewport]';
    await browser.execute('mobile: doubleClickGesture', await nativeCenter(viewport));
    await expect($('[data-abyss-document]:popover-open')).toExist();
    const bounds = () =>
      browser.execute(() => {
        const rect = document.querySelector('[data-document-viewport]')?.getBoundingClientRect();
        return rect === undefined ? [] : [rect.x, rect.y, rect.width, rect.height];
      });
    const before = await bounds();
    await browser.execute('mobile: clickGesture', await nativeCenter(viewport));
    await expect(marker).toBeDisplayed();
    await expect(marker).toHaveAttribute('aria-pressed', 'true');
    expect(await bounds()).toEqual(before);
    await browser.execute('mobile: doubleClickGesture', await nativeCenter(viewport));
    await expect($('[data-abyss-document]:popover-open')).not.toExist();
    await expect(marker).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens a raster-heavy PDF without a Node runtime dependency', async () => {
    await openPdf('Documents/raster-heavy-24-pages.pdf');

    await waitForFirstPage();
    const pluginUsesNodeGlobals = await browser.execute(() =>
      Boolean(
        document.querySelector('[data-abyss-document]')?.getAttribute('data-runtime-node-api'),
      ),
    );
    expect(pluginUsesNodeGlobals).toBe(false);
  });

  it('switches from finger ink to pen ink and finger scrolling in reading mode', async () => {
    const path = 'Documents/e2e-pen.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', path);
    await openPdf(path);
    await waitForFirstPage();
    await $('[data-control="overflow"]').click();
    await $('//*[contains(@class, "menu-item-title") and normalize-space(.)="Ink"]').click();
    const ink = $('[data-annotation-tool="ink"]');
    await expect(ink).toHaveAttribute('aria-pressed', 'true');
    await expect($('.menu')).not.toBeDisplayed();
    const viewport = '[data-document-viewport]';
    const center = await nativeCenter(viewport);
    const swipe = async (source: 'stylus' | 'touchscreen', dx: number) => {
      const { x, y } = center;
      await browser.execute('mobile: shell', {
        command: 'input',
        args: [source, 'swipe', x - dx, y + 100, x + dx, y - 150, 360].map(String),
      });
    };
    const draw = async (source: 'stylus' | 'touchscreen', dx: number) => {
      await browser.waitUntil(
        async () =>
          browser.execute((delta) => {
            const viewport = document
              .querySelector('[data-document-viewport]')
              ?.getBoundingClientRect();
            if (viewport === undefined) return false;
            const x = viewport.x + viewport.width / 2 - delta / devicePixelRatio;
            const y = viewport.y + viewport.height / 2 + 100 / devicePixelRatio;
            return (
              document.elementFromPoint(x, y)?.matches('.annotationEditorLayer.inkEditing') === true
            );
          }, dx),
        { timeoutMsg: `Ink layer not ready for ${source}` },
      );
      const baseline = await captureAnnotationSaveBaseline();
      await swipe(source, dx);
      await waitForAnnotationSave(baseline);
    };
    const tapPen = async (double = false) => {
      const { x, y } = await nativeCenter(viewport);
      // The stroke spans x ± 130 native pixels. On a zoomed tablet the
      // centre can hit that annotation instead of the page underneath.
      const blankX = x + Math.min(240, Math.round(x / 2));
      const tap = () =>
        browser.execute('mobile: shell', {
          command: 'cmd',
          args: ['input', 'stylus', 'tap', String(blankX), String(y)],
        });
      await tap();
      if (double) await tap();
    };
    const top = () =>
      browser.execute((selector) => document.querySelector(selector)?.scrollTop, viewport);
    await draw('touchscreen', 130);
    const revision = (await readAnnotationSaveLifecycleSnapshot()).pendingRevision;
    await tapPen(true);
    await expect($('[data-abyss-document]:popover-open')).toExist();
    const before = await top();
    await swipe('touchscreen', 0);
    await browser.waitUntil(async () => (await top()) !== before);
    expect((await readAnnotationSaveLifecycleSnapshot()).pendingRevision).toBe(revision);
    await tapPen();
    await expect(ink).toBeDisplayed();
    await tapPen(true);
    await expect($('[data-abyss-document]:popover-open')).not.toExist();
    await expect(ink).toHaveAttribute('aria-pressed', 'true');
    expect((await readAnnotationSaveLifecycleSnapshot()).pendingRevision).toBe(revision);
    await draw('stylus', -130);
    await $('[data-annotation-tool="select"]').click();
    await expect($('[data-annotation-tool="select"]')).toHaveAttribute('aria-pressed', 'true');
    const selected = await top();
    await swipe('touchscreen', 0);
    await browser.waitUntil(async () => (await top()) !== selected);
    await tapPen(true);
    await expect($('[data-abyss-document]:popover-open')).toExist();
    await tapPen();
    await expect($('[data-annotation-tool="select"]')).toBeDisplayed();
    await tapPen(true);
    await expect($('[data-abyss-document]:popover-open')).not.toExist();
  });

  it('exposes only supported annotation tools and round-trips a native Highlight', async () => {
    const workingPath = 'Documents/android-e2e-highlight.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();

    expect(
      await $$('[data-region="annotation-toolbar"] [data-annotation-tool]').map((button) =>
        button.getAttribute('data-annotation-tool'),
      ),
    ).toEqual(['select', 'highlight', 'ink', 'freetext', 'area']);
    await expect($('[data-annotation-tool="select"]')).toHaveAttribute('aria-pressed', 'true');
    await expect($('[data-annotation-tool="underline"]')).not.toExist();
    await expect($('[data-annotation-tool="text-note"]')).not.toExist();
    const compactToolbar = await browser.execute(() => {
      const toolbar = document.querySelector<HTMLElement>('.abyss-reader-toolbar');
      const highlight = toolbar?.querySelector<HTMLElement>('[data-annotation-tool="highlight"]');
      const overflowButton = toolbar?.querySelector<HTMLElement>('[data-control="overflow"]');
      const navigation = toolbar?.querySelector<HTMLElement>('.abyss-reader-toolbar-navigation');
      const zones = Array.from(
        toolbar?.querySelectorAll<HTMLElement>(':scope > [data-toolbar-zone]') ?? [],
      );
      if (
        toolbar === null ||
        highlight == null ||
        overflowButton == null ||
        navigation == null ||
        zones.length !== 3
      )
        throw new Error('Mobile annotation tool is missing.');
      const mainBounds = highlight.getBoundingClientRect();
      const overflowButtonBounds = overflowButton.getBoundingClientRect();
      const navigationBounds = navigation.getBoundingClientRect();
      return {
        directPageNavigation: ['previous-page', 'page-field', 'next-page'].every(
          (control) =>
            toolbar.querySelector<HTMLElement>(`[data-control="${control}"]`)?.offsetParent !==
            null,
        ),
        overflowButtonHeight: overflowButtonBounds.height,
        overflowButtonWidth: overflowButtonBounds.width,
        mainHeight: mainBounds.height,
        mainWidth: mainBounds.width,
        navigationGap: navigationBounds.left - (zones[0]?.getBoundingClientRect().right ?? 0),
        toolsOnRight: Array.from(toolbar.querySelectorAll<HTMLElement>('[data-annotation-tool]'))
          .filter((tool) => tool.offsetParent !== null)
          .every(
            (tool) =>
              tool.getBoundingClientRect().left >=
              (zones[2]?.getBoundingClientRect().left ?? Infinity),
          ),
        noOverlap:
          mainBounds.right <= overflowButtonBounds.left + 1 &&
          Math.abs(mainBounds.top - overflowButtonBounds.top) < 1,
        overflow: toolbar.scrollWidth > toolbar.clientWidth,
        visibleTools: Array.from(toolbar.querySelectorAll<HTMLElement>('[data-annotation-tool]'))
          .filter((button) => button.offsetParent !== null)
          .map((button) => button.dataset['annotationTool']),
        zones: zones.map((zone) => zone.dataset['toolbarZone']),
      };
    });
    expect(compactToolbar).toMatchObject({
      directPageNavigation: true,
      noOverlap: true,
      overflow: false,
      visibleTools: ['select', 'highlight'],
      zones: ['left', 'center', 'right'],
    });
    expect(compactToolbar.navigationGap).toBeGreaterThanOrEqual(0);
    expect(compactToolbar.navigationGap).toBeLessThanOrEqual(4);
    expect(compactToolbar.toolsOnRight).toBe(true);
    expect(compactToolbar.mainHeight).toBeGreaterThanOrEqual(44);
    expect(compactToolbar.mainWidth).toBeGreaterThanOrEqual(44);
    expect(compactToolbar.overflowButtonHeight).toBeGreaterThanOrEqual(44);
    expect(compactToolbar.overflowButtonWidth).toBeGreaterThanOrEqual(44);

    // Wide tablets keep Fit in the toolbar. Phones put its choices in More.
    const directFit = await $('[data-control="fit"]').isDisplayed();
    if (directFit) {
      await browser.execute('mobile: longClickGesture', {
        ...(await nativeCenter('[data-control="fit"]')),
        duration: 650,
      });
      await expect($('.menu')).toHaveText(expect.stringContaining('Fit page'));
      await $(
        '//*[contains(@class, "menu-item-title") and normalize-space(.)="Fit width"]',
      ).click();
      await expect($('.menu')).not.toBeDisplayed();
    }
    await $('[data-control="overflow"]').click();
    await $('.menu').waitForDisplayed({ timeout: 3_000 });
    const compactTools = await browser.execute(() =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '.menu .menu-item[data-section="abyss-documents-tools"]:not(.is-label) .menu-item-title',
        ),
        (item) => item.textContent.trim(),
      ),
    );
    expect(compactTools).toEqual(['Ink', 'Text', 'Area']);
    const moreMenu = await $('.menu').getText();
    expect(moreMenu).toContain('Layout');
    if (!directFit) expect(moreMenu).toContain('Fit page');
    expect(moreMenu).toContain('Two pages');
    expect(moreMenu).toContain('Appearance');
    expect(moreMenu).toContain('Default');
    expect(moreMenu).toContain('Export annotations');
    expect(moreMenu).not.toContain('OCR');
    expect(moreMenu).not.toContain('Previous page');
    const essentialMoreItems = await browser.execute(() => {
      const menu = document.querySelector<HTMLElement>('.menu');
      if (menu === null) throw new Error('Mobile More menu is missing.');
      const itemState = (item: HTMLElement) => {
        return {
          ariaDisabled: item.getAttribute('aria-disabled') ?? null,
          clickable: item.offsetParent !== null && getComputedStyle(item).pointerEvents !== 'none',
          label: item.querySelector('.menu-item-title')?.textContent.trim() ?? '',
        };
      };
      const actionable = (section: string) =>
        Array.from(
          menu.querySelectorAll<HTMLElement>(
            `.menu-item[data-section="${section}"]:not(.is-label)`,
          ),
          itemState,
        );
      return {
        appearance: actionable('abyss-documents-appearance'),
        images: actionable('abyss-documents-images'),
        actions: actionable('abyss-documents-actions'),
        layout: actionable('abyss-documents-layout'),
      };
    });
    expect(essentialMoreItems.layout.map((item) => item.label)).toEqual([
      'Single page',
      'Two pages',
      'Page by page',
      'Continuous scrolling',
    ]);
    expect(essentialMoreItems.appearance.map((item) => item.label)).toEqual([
      'Default',
      'Follow Obsidian',
      'Light',
      'Sepia',
      'Dark',
      'Custom…',
    ]);
    expect(essentialMoreItems.images.map((item) => item.label)).toEqual(['Invert images']);
    expect(essentialMoreItems.actions.map((item) => item.label)).toEqual([
      'Translation…',
      'Annotation colors…',
      'Annotation format…',
      'Export annotations…',
    ]);
    const essentialItems = [
      ...essentialMoreItems.layout,
      ...essentialMoreItems.appearance,
      ...essentialMoreItems.images,
      ...essentialMoreItems.actions,
    ];
    expect(essentialItems.every((item) => item.ariaDisabled === null && item.clickable)).toBe(true);
    for (const { label } of essentialItems) {
      const item = $(`//*[contains(@class, "menu-item-title") and normalize-space(.)="${label}"]`);
      await item.scrollIntoView({ block: 'center', inline: 'nearest' });
      expect(
        await browser.execute((title) => {
          const target = Array.from(
            document.querySelectorAll<HTMLElement>('.menu .menu-item-title'),
          ).find((element) => element.textContent.trim() === title);
          const bounds = target?.getBoundingClientRect();
          const scrollBounds = target?.closest('.menu-scroll')?.getBoundingClientRect();
          return (
            bounds !== undefined &&
            scrollBounds !== undefined &&
            bounds.top >= Math.max(0, scrollBounds.top) &&
            bounds.bottom <= Math.min(window.innerHeight, scrollBounds.bottom) &&
            bounds.left >= 0 &&
            bounds.right <= window.innerWidth
          );
        }, label),
      ).toBe(true);
    }
    const singlePage = $(
      '//*[contains(@class, "menu-item-title") and normalize-space(.)="Single page"]',
    );
    await singlePage.scrollIntoView({ block: 'center', inline: 'nearest' });
    await singlePage.click();
    await expect($('.menu')).not.toBeDisplayed();
    await $('[data-control="overflow"]').click();
    await $('//*[contains(@class, "menu-item-title") and normalize-space(.)="Default"]').click();
    await expect($('.menu')).not.toBeDisplayed();
    await expect($('[data-abyss-document]')).toHaveAttribute('data-reading-profile', 'default');
    await waitForPdfPageReady();
    const saveBaseline = await captureAnnotationSaveBaseline();

    await $('[data-annotation-tool="highlight"]').click();
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'true');
    await expect($('[data-region="annotation-toolbar"]')).toHaveAttribute(
      'data-annotation-mode',
      'sticky-highlight',
    );
    const selectedText = await browser.execute(() => {
      const text = document.querySelectorAll('[data-page-number="1"] .textLayer span')[1];
      if (text === undefined) throw new Error('Selectable mobile fixture text is unavailable.');
      const selectedText = text.textContent.trim();
      if (selectedText.length === 0) throw new Error('Selectable mobile fixture text is empty.');
      const range = document.createRange();
      text.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          isPrimary: true,
          clientX: 160,
          clientY: 200,
          pointerType: 'touch',
        }),
      );
      range.selectNodeContents(text);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      text.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          clientX: 160,
          clientY: 200,
          button: 0,
          pointerId: 1,
          isPrimary: true,
          pointerType: 'touch',
        }),
      );
      return selectedText;
    });
    await $('.highlightEditor').waitForExist({ timeout: 10_000 });
    await expect($('textarea[aria-label="Comment"]')).toBeDisplayed();
    await $('[data-control="page-field"]').click();
    await waitForAnnotationSave(saveBaseline);

    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await $('.annotationLayer .highlightAnnotation').waitForExist({ timeout: 10_000 });
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await $('.abyss-annotation-card-text').waitForExist({ timeout: 10_000 });
    // The projected card can precede extraction of the saved PDF's color and quad points.
    await expect(
      $('[data-sidebar-panel="annotations"] [data-annotation-color="#ffd400"]'),
    ).toExist();
    const savedHighlight = await browser.executeObsidian(({ app }) => {
      const view = app.workspace.getMostRecentLeaf()?.view as unknown as {
        controller?: { currentAnnotations?: unknown[] };
      };
      return view.controller?.currentAnnotations?.find(
        (annotation) =>
          typeof annotation === 'object' &&
          annotation !== null &&
          (annotation as { type?: unknown }).type === 'highlight',
      );
    });
    expect(savedHighlight).toMatchObject({
      anchor: {
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'quadrilaterals' },
        kind: 'fixed-page',
        pageIndex: 0,
      },
      color: '#ffd400',
      selectedText,
      type: 'highlight',
    });
    const quadrilaterals = (
      savedHighlight as {
        anchor?: {
          geometry?: { quadrilaterals?: Array<Record<string, { x: number; y: number }>> };
        };
      }
    ).anchor?.geometry?.quadrilaterals;
    expect(quadrilaterals?.length).toBeGreaterThan(0);
    const corners = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const;
    expect(
      quadrilaterals?.every((quad) =>
        corners.every(
          (corner) => Number.isFinite(quad[corner]?.x) && Number.isFinite(quad[corner]?.y),
        ),
      ),
    ).toBe(true);
    expect((await runtimeMetrics()).counters).toMatchObject({
      maxConcurrentSerializations: 1,
      maxConcurrentWrites: 1,
    });
  });

  it('scrolls to the last of 700 search results in a bounded window', async () => {
    const type = await browser.executeObsidian(async ({ app }) => {
      await app.workspace.openLinkText('Documents/text-700-pages.pdf', '', false);
      return app.workspace.getMostRecentLeaf()?.getViewState().type;
    });
    expect(type).toBe('abyss-document-view');
    await waitForFirstPage();
    const lastPageLoaded = await browser.executeObsidian(async ({ app }) => {
      const view = app.workspace.getMostRecentLeaf()?.view;
      const { viewer } = (
        view as unknown as {
          controller: {
            viewport: {
              viewer: {
                pagesPromise: Promise<void>;
                getPageView(index: number): { pdfPage: unknown };
              };
            };
          };
        }
      ).controller.viewport;
      await viewer.pagesPromise;
      return viewer.getPageView(699).pdfPage != null;
    });
    expect(lastPageLoaded).toBe(false);
    await checkVirtualSearch(async (selector) => {
      await browser.execute('mobile: clickGesture', await nativeCenter(selector));
    });
    await dismissSidebarFromDocument();
    await expect($('[data-control="page-field"]')).toHaveValue('700');
  });

  it('keeps the ten-thousand-annotation mobile panel bounded', async () => {
    await openPdf('Documents/annotations-10000.pdf');
    await waitForFirstPage();
    await expect($$('[data-page-number="1"] .abyss-pdf-comment-indicator')).toBeElementsArrayOfSize(
      100,
    );
    expect(
      await browser.execute(
        () => document.querySelectorAll('.abyss-pdf-comment-indicator > *').length,
      ),
    ).toBe(0);
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await browser.waitUntil(
      async () =>
        (await $('.abyss-annotation-card-row:first-of-type').getAttribute('aria-setsize')) ===
        '10000',
      {
        timeout: 30_000,
        timeoutMsg: 'Android did not index all ten thousand annotations.',
      },
    );

    await expect($$('.abyss-annotation-card')).toBeElementsArrayOfSize({ lte: 32 });
    const footer = await browser.execute(() => {
      const annotationFooter = document.querySelector<HTMLElement>('[data-annotation-footer]');
      const colors = annotationFooter?.querySelector<HTMLElement>('[data-section="colors"]');
      if (annotationFooter === null || colors == null)
        throw new Error('Mobile color footer is missing.');
      return {
        height: colors.getBoundingClientRect().height,
        labelAbsent: colors.querySelector('[data-annotation-colors-label]') === null,
        onlyColors:
          annotationFooter.childElementCount === 1 &&
          annotationFooter.firstElementChild === colors &&
          annotationFooter.querySelector('[data-section="tags"]') === null,
      };
    });
    expect(footer).toMatchObject({ labelAbsent: true, onlyColors: true });
    expect(footer.height).toBeLessThanOrEqual(44);
    await browser.execute(() => {
      const host = document.querySelector<HTMLElement>('.abyss-annotations-scroll-host');
      if (host === null) throw new Error('Missing annotation scroll host.');
      host.scrollTop = host.scrollHeight;
    });
    await browser.waitUntil(
      async () =>
        browser.execute(async () => {
          await new Promise<number>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const host = document.querySelector('.abyss-annotations-scroll-host');
          const last = host?.querySelector('[aria-posinset="10000"]');
          return (
            host != null &&
            last != null &&
            last.getBoundingClientRect().bottom <= host.getBoundingClientRect().bottom + 1
          );
        }),
      {
        timeout: 5000,
        timeoutMsg: 'Last annotation did not stay visible after measuring the final rows.',
      },
    );
    const last = '[aria-posinset="10000"] .abyss-annotation-card';
    const original = await $(last).elementId;
    await browser.execute('mobile: longClickGesture', {
      ...(await nativeCenter(last)),
      duration: 650,
    });
    await chooseCardAction('comment');
    const comment = '[aria-posinset="10000"] textarea[aria-label="Comment"]';
    await $(comment).waitForDisplayed();
    await browser.waitUntil(
      async () =>
        browser.execute((selector) => {
          const field = document.querySelector(selector);
          return (
            field !== null &&
            document.activeElement === field &&
            parseFloat(getComputedStyle(field).getPropertyValue('--keyboard-height')) > 0 &&
            !document.body.hasClass('keyboard-animating')
          );
        }, comment),
      { timeout: 8000, timeoutMsg: 'The keyboard did not open for the last comment' },
    );
    await browser.waitUntil(
      async () =>
        browser.execute((selector) => {
          const field = document.querySelector(selector);
          const list = field?.closest('[data-annotation-scroll-host]')?.getBoundingClientRect();
          if (field === null || list === undefined || document.activeElement !== field)
            return false;
          const bounds = field.getBoundingClientRect();
          const keyboard = parseFloat(
            getComputedStyle(field).getPropertyValue('--keyboard-height'),
          );
          return (
            keyboard > 0 &&
            bounds.bottom <= window.innerHeight - keyboard + 1 &&
            document.elementFromPoint(
              bounds.left + bounds.width / 2,
              bounds.top + bounds.height / 2,
            ) === field &&
            bounds.top >= list.top - 1 &&
            bounds.bottom <= list.bottom + 1 &&
            !document.body.hasClass('keyboard-animating') &&
            window.scrollY === 0
          );
        }, comment),
      { timeoutMsg: 'Comment on last annotation is obscured' },
    );
    expect(await $(last).elementId).toBe(original);
    const maximumCards = (await runtimeMetrics()).counters.maxAnnotationCards;
    expect(maximumCards).toBeGreaterThan(0);
    expect(maximumCards).toBeLessThanOrEqual(32);
  });

  it('focuses the comment field on a single tap on a saved highlight', async () => {
    await openPdf('Documents/unicode-annotations.pdf');
    await waitForFirstPage();
    const mark = '.annotationLayer .highlightAnnotation';
    await $(mark).waitForDisplayed();
    await browser.execute('mobile: clickGesture', await nativeCenter(mark));
    const field = $('textarea[aria-label="Comment"]');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('Unicode annotation #résumé [[Café note]]');
  });

  it('saves a focused PDF comment on Android Home and keeps editing on return', async () => {
    const path = 'Documents/e2e-home-comment.pdf';
    await resetWorkingPdf('Documents/unicode-annotations.pdf', path);
    await openPdf(path);
    await waitForFirstPage();
    const mark = '.annotationLayer .highlightAnnotation';
    await $(mark).waitForDisplayed();
    await browser.execute('mobile: clickGesture', await nativeCenter(mark));
    const field = $('textarea[aria-label="Comment"]');
    await expect(field).toBeFocused();
    const file = `${obsidianPage.getVaultPath()}/${path}`;
    const type = (value: string) =>
      browser.execute('mobile: shell', { command: 'input', args: ['text', value] });
    let edited = 'Unicode annotation #résumé [[Café note]]';
    for (const text of ['checkpoint', 'continued']) {
      const baseline = await captureAnnotationSaveBaseline();
      await type(text);
      edited += text;
      await expect(field).toHaveValue(edited);
      try {
        await browser.execute('mobile: shell', {
          command: 'input',
          args: ['keyevent', 'KEYCODE_HOME'],
        });
        await browser.waitUntil(
          async () => {
            const pdf = await PDFDocument.load(await browser.pullFile(file));
            const highlight = pdf.getPage(0).node.Annots()?.lookup(0, PDFDict);
            const comment = highlight?.lookup(PDFName.of('Contents'));
            return (
              (comment instanceof PDFString || comment instanceof PDFHexString) &&
              comment.decodeText() === edited
            );
          },
          {
            timeout: 15_000,
            timeoutMsg: 'The backgrounded Android PDF did not contain the committed comment.',
          },
        );
      } finally {
        await browser.execute('mobile: shell', {
          command: 'am',
          args: ['start', '-n', 'md.obsidian/.MainActivity'],
        });
      }

      await waitForAnnotationSave(baseline);
      await expect(field).toBeFocused();
    }
    await type('again');
    await expect(field).toHaveValue(`${edited}again`);
  });

  for (const placement of ['sheet', 'sidebar']) {
    it(`scrolls a long comment independently in the ${placement}`, async () => {
      const path = `Documents/e2e-comment-${placement}.pdf`;
      await resetWorkingPdf('Documents/unicode-annotations.pdf', path);
      await openPdf(path);
      await waitForFirstPage();
      if (placement === 'sidebar') {
        await $('[data-control="sidebar"]').click();
        await $('[data-tab="annotations"]').click();
        await $('.abyss-annotation-card').waitForDisplayed({ timeout: 10_000 });
        await browser.execute('mobile: longClickGesture', {
          ...(await nativeCenter('.abyss-annotation-card')),
          duration: 650,
        });
        await chooseCardAction('comment');
      } else {
        const mark = '.annotationLayer .highlightAnnotation';
        await $(mark).waitForDisplayed();
        await browser.execute('mobile: clickGesture', await nativeCenter(mark));
      }

      const selector = `[data-presentation="${placement}"] textarea[aria-label="Comment"]`;
      await expect($(selector)).toBeFocused();
      await browser.execute((query) => {
        const field = document.querySelector<HTMLTextAreaElement>(query);
        if (field === null) throw new Error('Missing comment');
        field.value = 'Long comment line\n'.repeat(48);
        field.setSelectionRange(0, 0);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }, selector);
      await browser.waitUntil(async () =>
        browser.execute((query) => {
          const field = document.querySelector<HTMLTextAreaElement>(query);
          return (
            field !== null &&
            field.scrollHeight > field.clientHeight &&
            field.scrollTop === 0 &&
            !document.body.hasClass('keyboard-animating')
          );
        }, selector),
      );
      const outerScroll = () =>
        browser.execute(() =>
          Array.from(
            document.querySelectorAll(
              '[data-document-viewport], [data-annotation-scroll-host], [data-annotation-editor-popover]',
            ),
            (element) => element.scrollTop,
          ),
        );
      const { x, y } = await nativeCenter(selector);
      const dy = await browser.execute((query) => {
        const box = document.querySelector(query)?.getBoundingClientRect();
        if (box === undefined) throw new Error('Missing comment box');
        return Math.round((box.height * devicePixelRatio) / 3);
      }, selector);
      const before = await outerScroll();
      await browser.execute('mobile: shell', {
        command: 'input',
        args: ['touchscreen', 'swipe', x, y + dy, x, y - dy, 850].map(String),
      });
      await browser.waitUntil(
        async () =>
          browser.execute(
            (query) => (document.querySelector(query)?.scrollTop ?? 0) > 10,
            selector,
          ),
        { timeoutMsg: 'Swiping the comment did not scroll its text.' },
      );
      expect(await outerScroll()).toEqual(before);
      await expect($(selector)).toBeFocused();
    });
  }

  it('keeps the annotation comment focused and visible after the keyboard opens', async () => {
    await openPdf('Documents/unicode-annotations.pdf');
    await waitForFirstPage();
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await $('.abyss-annotation-card').waitForDisplayed({ timeout: 10000 });
    await browser.execute('mobile: longClickGesture', {
      ...(await nativeCenter('.abyss-annotation-card')),
      duration: 650,
    });
    await chooseCardAction('comment');
    const selector = 'textarea[aria-label="Comment"]';
    await $(selector).waitForDisplayed();
    const row = '.abyss-annotation-card-row[data-editing]';
    const original = await $(row).elementId;
    await expect($('.abyss-annotation-footer')).not.toBeDisplayed();
    const readTargets = () =>
      browser.execute(() => {
        const buttons = Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            '.abyss-annotation-editor-swatch, [data-action="delete-annotation"]',
          ),
        );
        const boxes = buttons.map((button) => button.getBoundingClientRect());
        return {
          count: boxes.length,
          reachable: boxes.every(
            (box, index) =>
              document
                .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
                ?.closest('button') === buttons[index],
          ),
          separated: boxes.every((box, index) =>
            boxes
              .slice(index + 1)
              .every(
                (other) =>
                  box.right <= other.left ||
                  other.right <= box.left ||
                  box.bottom <= other.top ||
                  other.bottom <= box.top,
              ),
          ),
          touchSized: boxes.every((box) => box.width >= 44 && box.height >= 44),
        };
      });
    const checkTargets = async (): Promise<void> => {
      // The WebView can display the textarea while the keyboard is resizing
      // the list. Require the actual hit targets before and after the tap.
      const targets = await browser.waitUntil(
        async () => {
          const sample = await readTargets();
          return sample.reachable && sample.count === 9 ? sample : null;
        },
        { timeout: 5000, timeoutMsg: 'A color or delete button is obscured.' },
      );
      expect(targets).toEqual({ count: 9, reachable: true, separated: true, touchSized: true });
    };
    await checkTargets();
    await browser.execute('mobile: clickGesture', await nativeCenter(selector));
    await browser.waitUntil(
      async () =>
        browser.execute((query) => {
          const field = document.querySelector<HTMLElement>(query);
          const sheet = field?.closest('[data-annotation-editor-popover]');
          if (
            field === null ||
            sheet == null ||
            document.activeElement !== field ||
            document.body.classList.contains('keyboard-animating')
          )
            return false;
          const bounds = field.getBoundingClientRect();
          const available = sheet.getBoundingClientRect();
          const keyboard = parseFloat(
            getComputedStyle(field).getPropertyValue('--keyboard-height'),
          );
          return (
            bounds.height > 0 &&
            bounds.top >= available.top &&
            bounds.bottom <= available.bottom &&
            (!Number.isFinite(keyboard) || bounds.bottom <= window.innerHeight - keyboard) &&
            document.elementFromPoint(
              bounds.left + bounds.width / 2,
              bounds.top + bounds.height / 2,
            ) === field
          );
        }, selector),
      {
        timeout: 8000,
        timeoutMsg: 'The annotation sheet clipped or dismissed its focused comment.',
      },
    );
    await checkTargets();
    expect(await $(row).elementId).toBe(original);
    expect(await browser.execute(() => window.scrollY)).toBe(0);
    await browser.keys(Key.Escape);
    await expect($('[data-annotation-editor-popover]')).not.toBeDisplayed();
  });

  for (const qualification of [
    {
      comment: 'Signed #secure',
      message: 'Signed PDF documents are opened read-only to preserve signatures.',
      path: 'Documents/signed-document.pdf',
    },
    {
      comment: 'Restricted #secure',
      message: 'This PDF does not grant permission to modify its contents.',
      path: 'Documents/permission-restricted.pdf',
    },
  ]) {
    it(`keeps ${qualification.path} read-only and byte-identical`, async () => {
      const before = await vaultFileSha256(qualification.path);
      await openPdf(qualification.path);
      await waitForFirstPage();

      await expect($('[data-region="annotation-toolbar"]')).toHaveAttribute(
        'aria-description',
        qualification.message,
      );
      expect(
        await browser.execute(() => {
          const buttons = Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              '[data-region="annotation-toolbar"] button',
            ),
          );
          const select = buttons.find((button) => button.dataset['annotationTool'] === 'select');
          const editors = buttons.filter((button) => button.dataset['annotationTool'] !== 'select');
          return (
            select?.disabled === false &&
            editors.length > 0 &&
            editors.every((button) => button.disabled)
          );
        }),
      ).toBe(true);
      await $('[data-control="sidebar"]').click();
      await $('[data-tab="annotations"]').click();
      await expect($('[data-sidebar-panel="annotations"]')).toHaveText(
        expect.stringContaining(qualification.comment),
      );
      await browser.execute((comment) => {
        const card = Array.from(
          document.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'),
        ).find((candidate) => candidate.innerText.includes(comment));
        if (card === undefined) throw new Error(`Read-only mobile card is missing: ${comment}`);
        card.dataset['mobileContextTarget'] = '';
      }, qualification.comment);
      const popover = $('[data-annotation-editor-popover]');
      await browser.execute(
        'mobile: clickGesture',
        await nativeCenter('[data-mobile-context-target] [data-annotation-header]'),
      );
      await expect(popover).not.toBeDisplayed();
      await dismissSidebarFromDocument();
      await $('[data-control="sidebar"]').click();
      await $('[data-tab="annotations"]').click();
      await browser.execute('mobile: longClickGesture', {
        ...(await nativeCenter('[data-mobile-context-target]')),
        duration: 650,
      });
      await chooseCardAction('view');
      await popover.waitForDisplayed({ timeout: 5_000 });
      const readOnlyGeometry = await browser.execute(() => {
        const editor = document.querySelector<HTMLElement>('[data-annotation-editor-popover]');
        const card = document.querySelector<HTMLElement>(
          '.abyss-annotation-card[aria-current="true"]',
        );
        const metadata = editor?.querySelector<HTMLElement>(
          '.abyss-annotation-editor-readonly-metadata',
        );
        if (editor === null || card === null || metadata == null)
          throw new Error('Read-only mobile annotation geometry is incomplete.');
        const bounds = editor.getBoundingClientRect();
        return {
          cardHeight: card.getBoundingClientRect().height,
          editableControls: Array.from(
            editor.querySelectorAll<HTMLElement>(
              'textarea[aria-label="Comment"], [data-editor-color], [data-action="delete-annotation"]',
            ),
          ).filter((element) => element.offsetParent !== null).length,
          edgeInset: Math.min(
            bounds.left,
            bounds.top,
            window.innerWidth - bounds.right,
            window.innerHeight - bounds.bottom,
          ),
          label: editor.getAttribute('aria-label'),
          metadataVisible: metadata.hidden === false,
          metadataComment: metadata.querySelector('[data-field="comment"]')?.textContent,
          width: bounds.width,
        };
      });
      expect(readOnlyGeometry).toMatchObject({
        editableControls: 0,
        label: 'Annotation details',
        metadataVisible: true,
        metadataComment: qualification.comment,
      });
      expect(readOnlyGeometry.cardHeight).toBeLessThanOrEqual(152);
      expect(readOnlyGeometry.edgeInset).toBeGreaterThanOrEqual(8);
      expect(readOnlyGeometry.width).toBeLessThanOrEqual(320);
      await browser.keys(Key.Escape);
      await expect(popover).not.toBeDisplayed();
      expect(await vaultFileSha256(qualification.path)).toBe(before);
    });
  }

  it('revokes the PDF worker when the plugin is disabled', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();
    const beforeDisable = (await runtimeMetrics()).counters;
    expect(beforeDisable.workerUrlsActive).toBe(1);
    expect(beforeDisable.workersStarted).toBeGreaterThan(0);

    const obsidian = browser.getObsidianPage();
    try {
      await obsidian.disablePlugin(pluginId);
      expect((await runtimeMetrics()).counters.workerUrlsActive).toBe(0);
      await expect($('[data-abyss-document]')).not.toExist();
    } finally {
      await obsidian.enablePlugin(pluginId);
    }
  });
});
