import { browser, expect } from '@wdio/globals';
import { unzipSync } from 'fflate';
import { afterEach, describe, it } from 'mocha';
import { randomUUID } from 'node:crypto';
import type { TFile } from 'obsidian';
import { Key } from 'webdriverio';
import type { DocumentViewport } from '../../src/document-core/document.js';
import { comic, rar, summitZip, unmarked } from './comic-book.js';

const viewport = '.abyss-comic[data-document-viewport]';
const page = (index: number) => `.abyss-comic-page[data-page-index="${index}"][data-ready] canvas`;

async function create(path: string, data: Uint8Array) {
  await browser.executeObsidian(
    async ({ app }, name, bytes) => {
      await app.vault.createBinary(name, Uint8Array.from(bytes).buffer);
    },
    path,
    Array.from(data),
  );
}

async function open(path: string, maxWidth: number | null = null) {
  const type = await browser.executeObsidian(
    async ({ app }, name, limit) => {
      const file = app.vault.getFileByPath(name);
      if (file === null) throw new Error('Missing fixture');
      const leaf = app.workspace.getLeaf(false);
      const width = leaf.view.containerEl.clientWidth;
      if (limit !== null && (width <= 0 || width > limit))
        throw new Error(
          `The copy must start in a leaf no wider than ${limit}px, measured ${width}px`,
        );
      await leaf.openFile(file, { active: true });
      return leaf.view.getViewType();
    },
    path,
    maxWidth,
  );
  expect(type).toBe('abyss-document-view');
}

async function close() {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view'))
      await leaf.setViewState({ type: 'empty' });
  });
}

async function read(path: string) {
  const snapshot = await browser.executeObsidian(async ({ app }, name) => {
    const file = app.vault.getFileByPath(name);
    if (file === null) throw new Error(`Missing ${name}`);
    const bytes = await app.vault.readBinary(file);
    return { bytes: Array.from(new Uint8Array(bytes)), mtime: file.stat.mtime };
  }, path);
  return { bytes: Uint8Array.from(snapshot.bytes), mtime: snapshot.mtime };
}

async function waitForPage(number: number) {
  await expect(browser.$('[data-control=page-field]')).toHaveValue(String(number));
  await browser.$(page(number - 1)).waitForDisplayed();
}

async function moveAndReopen(path: string, zoom: boolean) {
  await browser.$('[data-control=next-page]').click();
  await waitForPage(2);
  return browser.executeObsidian(
    async ({ app }, { name, root, target, magnify }) => {
      const file = app.vault.getFileByPath(name);
      const leaf = app.workspace.getMostRecentLeaf();
      if (file === null || leaf === null) throw new Error('Missing comic');
      // Keep the tab group alive when the source is its only leaf.
      const next = app.workspace.getLeaf('tab');
      app.workspace.setActiveLeaf(leaf);
      if (magnify) {
        const reader = leaf.view as unknown as { controller: { viewport: DocumentViewport } };
        reader.controller.viewport.setScale?.(2.5);
      }
      const view = document.querySelector<HTMLElement>(root);
      const canvas = document.querySelector<HTMLCanvasElement>(target);
      if (view === null || canvas === null) throw new Error('Missing scroll target');
      const bounds = view.getBoundingClientRect();
      const rect = canvas.getBoundingClientRect();
      const left = view.scrollLeft;
      const top = view.scrollTop;
      view.scrollBy({
        left: rect.left - bounds.left + (rect.width * 5) / 8 - view.clientWidth / 2,
        top: rect.top - bounds.top + (rect.height * 2) / 3 - view.clientHeight / 2,
        behavior: 'instant',
      });
      view.dispatchEvent(new Event('scroll'));
      const moved = canvas.getBoundingClientRect();
      const x = moved.left + (moved.width * 5) / 8;
      const y = moved.top + (moved.height * 2) / 3;
      const result = {
        visible: document.elementFromPoint(x, y) === canvas,
        x: x - bounds.left,
        y: y - bounds.top,
        dx: view.scrollLeft - left,
        dy: view.scrollTop - top,
        width: view.clientWidth,
        scan: moved.width,
      };
      // Same turn, before any animation frame or autosave debounce.
      leaf.detach();
      await next.openFile(file, { active: true });
      return result;
    },
    { name: path, root: viewport, target: page(1), magnify: zoom },
  );
}

async function landmark() {
  await waitForPage(2);
  return browser.execute(
    (root, target) => {
      const view = document.querySelector<HTMLElement>(root);
      const canvas = document.querySelector<HTMLCanvasElement>(target);
      if (view === null || canvas === null) throw new Error('Missing page two');
      const bounds = view.getBoundingClientRect();
      const rect = canvas.getBoundingClientRect();
      const x = rect.left + (rect.width * 5) / 8;
      const y = rect.top + (rect.height * 2) / 3;
      const color = canvas
        .getContext('2d')
        ?.getImageData((canvas.width * 5) / 8, (canvas.height * 2) / 3, 1, 1);
      return {
        x: x - bounds.left,
        y: y - bounds.top,
        width: view.clientWidth,
        scan: rect.width,
        visible: document.elementFromPoint(x, y) === canvas,
        shade: color?.data[0],
      };
    },
    viewport,
    page(1),
  );
}

async function checkNarrowCopy(path: string, limit: number) {
  // openFile replaces the view. Constrain its stable parent before the first layout.
  const previous = await browser.executeObsidian(({ app }, width) => {
    const leaf = app.workspace.getLeaf(false);
    const pane = leaf.view.containerEl.closest<HTMLElement>('.workspace-leaf');
    if (pane === null) throw new Error('Missing leaf for the copy');
    const value = pane.style.maxWidth;
    const priority = pane.style.getPropertyPriority('max-width');
    pane.style.setProperty('max-width', `${width}px`);
    return { pane, value, priority };
  }, limit);
  try {
    await open(path, limit);
    const narrow = await landmark();
    expect(narrow.width).toBeLessThanOrEqual(limit);
    expect(narrow).toMatchObject({ visible: true, shade: 55 });
    await close();
  } finally {
    await browser.execute(({ pane, value, priority }) => {
      pane.style.setProperty('max-width', value, priority);
    }, previous);
  }
}

function checkSavedArchive(bytes: Uint8Array, zoom: boolean) {
  expect(unzipSync(bytes)).toEqual(unzipSync(comic));
  const offset = Buffer.from(bytes).indexOf('ABYD') - 4;
  expect(offset).toBeGreaterThan(0);
  const marker = Buffer.from(bytes.slice(offset, offset + 32));
  expect(marker.readUInt16LE(0)).toBe(0xa8d0);
  expect(marker[9]).toBe(zoom ? 3 : 0);
  expect(marker.readUInt16LE(10)).toBe(zoom ? 2500 : 0);
  if (zoom) {
    expect(marker.readUInt32LE(12) / 0xffffffff).toBeCloseTo(5 / 8, 3);
    expect(marker.readUInt32LE(16) / 0xffffffff).toBeCloseTo(2 / 3, 3);
  }
  // The field belongs on page two. Even the ZIP and page comments must be unchanged.
  expect(bytes).toEqual(summitZip(marker));
}

async function openFromExplorer(path: string) {
  await browser.executeObsidian(async ({ app }, name) => {
    const file = app.vault.getFileByPath(name);
    const [leaf] = app.workspace.getLeavesOfType('file-explorer');
    if (leaf === undefined || file === null) throw new Error('Missing file explorer or fixture');
    await app.workspace.revealLeaf(leaf);
    app.workspace.leftSplit.expand();
    const explorer = leaf.view as unknown as { revealInFolder(file: TFile): Promise<void> };
    await explorer.revealInFolder(file);
  }, path);
  // The mobile drawer can have its own document outside the active WebView.
  await browser.waitUntil(
    async () =>
      browser.executeObsidian(({ app }, name) => {
        const [leaf] = app.workspace.getLeavesOfType('file-explorer');
        const title = leaf?.view.containerEl.querySelector<HTMLElement>(
          `.nav-file-title[data-path="${name}"]`,
        );
        if (title == null || app.workspace.leftSplit.collapsed) return false;
        title.scrollIntoView({ block: 'center' });
        const { x, y, width, height } = title.getBoundingClientRect();
        const hit = title.ownerDocument.elementFromPoint(x + width / 2, y + height / 2);
        if (width <= 0 || height <= 0 || !title.contains(hit)) return false;
        title.click();
        return true;
      }, path),
    { timeoutMsg: 'The comic was not clickable in the file explorer' },
  );
  await waitForPage(1);
}

async function menuChoice(title: string) {
  const item = browser.$(
    `//*[contains(@class, "menu-item-title") and normalize-space(.)="${title}"]`,
  );
  await item.scrollIntoView({ block: 'center', inline: 'nearest' });
  await item.click();
  // Android removes the menu sheet during dismissal, invalidating its WebDriver handle.
  await browser.waitUntil(
    async () => browser.execute(() => document.querySelector('.menu') === null),
    { timeoutMsg: `The menu did not close after choosing ${title}` },
  );
}

async function layout(title: string) {
  await browser.$('[data-control=overflow]').click();
  const menu = browser.$('.menu');
  await menu.waitForDisplayed();
  const labels = await menu.getText();
  expect(labels).toContain('Two pages');
  expect(labels).not.toMatch(
    /Search|Translation|OCR|Annotation|Ink|Palette|Appearance|Invert|Customize/iu,
  );
  await menuChoice(title);
}

async function physicalTurn(left: boolean) {
  if (browser.isAndroid) {
    const rect = await browser.execute<
      { x: number; y: number; width: number; height: number },
      [{ elementId: string }]
    >('mobile: viewportElementRect', { elementId: await browser.$(viewport).elementId });
    await browser.execute('mobile: clickGesture', {
      x: Math.round(rect.x + rect.width * (left ? 0.06 : 0.94)),
      y: Math.round(rect.y + rect.height / 2),
    });
  } else {
    await browser.execute(
      (selector) => document.querySelector<HTMLElement>(selector)?.focus(),
      viewport,
    );
    await browser.keys(left ? Key.ArrowLeft : Key.ArrowRight);
  }
}

async function checkOutline() {
  await browser.executeObsidian(({ app, obsidian }) => {
    const menu = new obsidian.Menu().setUseNativeMenu(false);
    app.workspace.getMostRecentLeaf()?.view.onPaneMenu(menu, 'more-options');
    menu.showAtPosition({ x: 80, y: 80 }, document);
  });
  const menu = await browser.$('.menu').getText();
  expect(menu).toContain('Save reading position');
  expect(menu).not.toMatch(/Search book|notes|annotation|OCR|translation/iu);
  await menuChoice('Show outline');
  await browser.$('[data-tab="previews"]').waitForDisplayed();
  await expect(
    browser.$$('[data-region=sidebar] [role=tablist] [role=tab]'),
  ).toBeElementsArrayOfSize(2);
  await expect(browser.$('[data-tab="previews"]')).toHaveAttribute('aria-label', 'Pages');
  await expect(browser.$('[data-tab="outline"]')).toHaveAttribute('aria-label', 'Outline');
  expect(await browser.$$('[data-tab="annotations"]')).toHaveLength(0);
  expect(await browser.$$('[data-tab="search"]')).toHaveLength(0);
  expect(await browser.$$('[data-region="annotation-toolbar"]')).toHaveLength(0);
  await expect(browser.$('[data-tab="outline"]')).toHaveAttribute('aria-selected', 'true');
  await expect(browser.$$('[data-outline-label]')).toBeElementsArrayOfSize(2);
  await browser.$('[data-outline-search]').setValue('Summ');
  await expect(browser.$$('[data-outline-label]')).toBeElementsArrayOfSize(1);
  const summit = browser.$('[data-outline-label]');
  await expect(summit).toHaveText('Summit');
  await summit.click();
  if (await browser.$('[data-region=sidebar]').isDisplayed())
    await browser.$('[data-control=sidebar]').click();
  await waitForPage(2);
}

describe('Comic books', () => {
  afterEach(close);

  for (const zoom of [false, true]) {
    it(`resumes the visible landmark after immediate close at ${zoom ? '250%' : 'fit width'} and in a narrower copy`, async () => {
      const path = `Documents/Peak ${zoom ? 'zoom' : 'fit'}.cbz`;
      await create(path, comic);
      await open(path);
      await waitForPage(1);
      const before = await moveAndReopen(path, zoom);
      expect(before.visible).toBe(true);
      expect(before.dy).toBeGreaterThan(100);
      if (zoom) expect(before.dx).toBeGreaterThan(100);
      const after = await landmark();
      expect(after).toMatchObject({
        width: before.width,
        scan: before.scan,
        visible: true,
        shade: 55,
      });
      expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(3);
      expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(3);

      const saved = await read(path);
      checkSavedArchive(saved.bytes, zoom);
      await close();
      expect(await read(path)).toEqual(saved);

      const copy = path.replace('.cbz', ' copy.cbz');
      await create(copy, saved.bytes);
      const baseline = await read(copy);
      await checkNarrowCopy(copy, Math.floor(before.width * 0.75));
      expect(await read(copy)).toEqual(baseline);
    });
  }

  it('shows previews without tabs for a ZIP without bookmarks, bounds previews and keeps a ZIP in CBR read-only', async () => {
    const path = 'Documents/Long trail.cbr';
    await create(path, unmarked);
    await open(path);
    await browser.waitUntil(
      // The Android native toast exposes textContent but no innerText.
      async () =>
        browser.execute(() =>
          Array.from(document.querySelectorAll('.notice')).some((notice) =>
            notice.textContent.includes('Rename it to .cbz'),
          ),
        ),
      { timeoutMsg: 'The ZIP-in-CBR rename hint did not appear' },
    );
    await waitForPage(1);
    await browser.$('[data-control=sidebar]').click();
    await browser.$('.abyss-page-previews').waitForDisplayed();
    await expect(browser.$('.abyss-page-previews')).toHaveAttribute('aria-label', 'Pages');
    expect(
      await browser.$$(
        '[data-region=sidebar] :is(.abyss-reader-sidebar-header,[role=tablist],[role=tab],[role=tabpanel])',
      ),
    ).toHaveLength(0);
    const preview = browser.$('.abyss-page-previews [data-page-index="1"][data-ready]');
    await preview.waitForDisplayed();
    const counts = await browser.execute(() => ({
      previews: document.querySelectorAll('.abyss-preview-canvas').length,
      pages: document.querySelectorAll('.abyss-comic-page').length,
      height: document.querySelector<HTMLCanvasElement>(
        '.abyss-page-previews [data-page-index="1"] canvas',
      )?.height,
    }));
    expect(counts.pages).toBeLessThanOrEqual(8);
    expect(counts.previews).toBeLessThan(63);
    expect(counts.height).toBeGreaterThan(0);
    expect(counts.height).toBeLessThanOrEqual(448);
    await preview.click();
    await waitForPage(2);
    await close();
    expect((await read(path)).bytes).toEqual(unmarked);
  });

  it('opens from Explorer, filters bookmarks and mirrors physical page turns and spreads for RTL', async () => {
    const path = 'Documents/Traverse.cbz';
    await create(path, comic);
    await openFromExplorer(path);
    await checkOutline();
    const field = browser.$('[data-control=page-field]');
    await field.setValue('1');
    await browser.keys(Key.Enter);
    await waitForPage(1);
    await layout('Page by page');
    await physicalTurn(true);
    await waitForPage(2);
    await physicalTurn(false);
    await waitForPage(1);
    await layout('Two pages');
    await browser.$(page(1)).waitForDisplayed();
    const first = await browser.$(page(0)).getLocation('x');
    const second = await browser.$(page(1)).getLocation('x');
    expect(first).toBeGreaterThan(second);
    await browser.$('[data-control=next-page]').click();
    await waitForPage(3);
    const size = await browser.$(page(2)).getSize();
    expect(size.width).toBeGreaterThan(size.height);
    await layout('Single page');
    await layout('Continuous scrolling');
  });

  for (const trash of [false, true]) {
    it(`converts a local RAR4 after confirmation and ${trash ? 'moves the misnamed original to local trash on request' : 'keeps the original by default'}`, async () => {
      const stem = `Ridge-${randomUUID().slice(0, 8)}`;
      const original = stem + (trash ? '.cbz' : '.cbr');
      const path = `Documents/${original}`;
      const destination = `Documents/${stem}${trash ? ' (converted)' : ''}.cbz`;
      await create(path, rar);
      await open(path);
      const offer = browser.$('[data-reader-import]');
      await expect(offer.$('h3')).toHaveText('Convert to CBZ');
      await expect(offer.$('[data-action=convert]')).toHaveAttribute(
        'title',
        expect.stringContaining(destination),
      );
      expect(await offer.getText()).not.toContain('Documents/');
      const choice = offer.$('select[aria-label="Original file"]');
      await expect(choice).toHaveValue('keep');
      await expect(offer.$('[data-action=cancel]')).not.toBeDisplayed();
      if (trash) {
        await choice.selectByVisibleText('Replace original');
        await expect(choice).toHaveValue('replace');
        await expect(offer).toHaveText(expect.stringContaining(original));
        await expect(offer).toHaveText(expect.stringContaining('local trash'));
      } else {
        await close();
        await offer.waitForExist({ reverse: true });
        expect((await read(path)).bytes).toEqual(rar);
        await open(path);
        const busy = await browser.execute(() => {
          const panel = document.querySelector('[data-reader-import]');
          panel?.querySelector<HTMLButtonElement>('[data-action=convert]')?.click();
          const progress = panel?.querySelector('progress');
          const cancel = panel?.querySelector<HTMLButtonElement>('[data-action=cancel]');
          const visible =
            progress != null &&
            cancel != null &&
            progress.offsetWidth > 0 &&
            cancel.offsetWidth > 0 &&
            !progress.hasAttribute('value');
          cancel?.click();
          return visible;
        });
        expect(busy).toBe(true);
        await expect(browser.$('[data-reader-import] [role=status]')).toHaveText(
          expect.stringContaining('cancelled'),
        );
        expect((await read(path)).bytes).toEqual(rar);
      }
      expect(
        await browser.executeObsidian(
          ({ app }, name) => app.vault.getFileByPath(name) === null,
          destination,
        ),
      ).toBe(true);
      await browser.$('[data-reader-import] [data-action=convert]').click();
      await waitForPage(1);
      expect(await browser.executeObsidian(({ app }) => app.workspace.getActiveFile()?.path)).toBe(
        destination,
      );
      expect(unzipSync((await read(destination)).bytes)).toEqual(unzipSync(comic));
      if (trash) {
        await browser.waitUntil(async () =>
          browser.executeObsidian(({ app }, name) => app.vault.getFileByPath(name) === null, path),
        );
        const trashed = await browser.executeObsidian(
          async ({ app }, name) =>
            Array.from(new Uint8Array(await app.vault.adapter.readBinary(`.trash/${name}`))),
          original,
        );
        expect(Uint8Array.from(trashed)).toEqual(rar);
      } else {
        expect((await read(path)).bytes).toEqual(rar);
      }
    });
  }
});
