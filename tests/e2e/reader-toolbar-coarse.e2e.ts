import { $, browser, expect } from '@wdio/globals';
import { afterEach, beforeEach, describe, it } from 'mocha';

const pluginId = 'abyss-documents';

async function closeReaders(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view')) {
      const controller = (leaf.view as unknown as { controller?: { close(): Promise<void> } })
        .controller;
      await controller?.close();
    }
    app.workspace.detachLeavesOfType('abyss-document-view');
    const metrics = (
      window as Window & {
        __abyssDocumentsPerformance?: {
          activeAnnotationOperations: { serializations: number; writes: number };
        };
      }
    ).__abyssDocumentsPerformance;
    if (
      app.workspace.getLeavesOfType('abyss-document-view').length !== 0 ||
      metrics?.activeAnnotationOperations.serializations !== 0 ||
      metrics.activeAnnotationOperations.writes !== 0
    )
      throw new Error('Reader teardown did not settle.');
  });
}

async function openPdf(): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, input) => {
      if (!app.plugins.enabledPlugins.has(input.pluginId)) {
        throw new Error(`Plugin ${input.pluginId} is not enabled.`);
      }
      await app.workspace.openLinkText('Documents/text-12-pages.pdf', '', false);
    },
    { pluginId },
  );
  await $('[data-abyss-document]').waitForDisplayed({ timeout: 15_000 });
  await $('[data-annotation-tool="highlight"]').waitForExist({ timeout: 15_000 });
}

async function targetCenter(selector: string): Promise<{ x: number; y: number }> {
  return browser.waitUntil(
    () =>
      browser.execute((targetSelector) => {
        const target = document.querySelector<HTMLElement>(targetSelector);
        if (target === null) return null;
        const bounds = target.getBoundingClientRect();
        const x = Math.round(bounds.left + bounds.width / 2);
        const y = Math.round(bounds.top + bounds.height / 2);
        return target.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      }, selector),
    { timeout: 3_000, timeoutMsg: `Pointer target center not hittable: ${selector}` },
  );
}

async function startMenuMutationMonitor(): Promise<void> {
  await browser.execute(() => {
    const taskWindow = window as Window & {
      __abyssTask6MenuMonitor?: { additions: number; observer: MutationObserver };
    };
    taskWindow.__abyssTask6MenuMonitor?.observer.disconnect();
    const monitor = {
      additions: 0,
      observer: new MutationObserver((records) => {
        for (const record of records) {
          for (const added of Array.from(record.addedNodes)) {
            if (!(added instanceof Element)) continue;
            if (added.matches('.menu')) monitor.additions += 1;
            monitor.additions += added.querySelectorAll('.menu').length;
          }
        }
      }),
    };
    monitor.observer.observe(document.body, { childList: true, subtree: true });
    taskWindow.__abyssTask6MenuMonitor = monitor;
  });
}

async function stopMenuMutationMonitor(): Promise<number> {
  return browser.execute(() => {
    const taskWindow = window as Window & {
      __abyssTask6MenuMonitor?: { additions: number; observer: MutationObserver };
    };
    const monitor = taskWindow.__abyssTask6MenuMonitor;
    if (monitor === undefined) return 0;
    monitor.observer.disconnect();
    delete taskWindow.__abyssTask6MenuMonitor;
    return monitor.additions;
  });
}

async function countMenusOpenedBy(action: () => Promise<void>): Promise<number> {
  await startMenuMutationMonitor();
  let monitorStopped = false;
  try {
    await action();
    await browser.pause(50);
    const additions = await stopMenuMutationMonitor();
    monitorStopped = true;
    return additions;
  } finally {
    await browser.releaseActions();
    if (!monitorStopped) await stopMenuMutationMonitor();
  }
}

async function touchMenu(control: string): Promise<void> {
  const selector = `[data-control="${control}"]`;
  await $(selector).waitForExist({ timeout: 15_000 });
  const point = await targetCenter(selector);
  const openings = await countMenusOpenedBy(async () => {
    await browser.performActions([
      {
        type: 'pointer',
        id: `task-6-${control}-touch`,
        parameters: { pointerType: 'touch' },
        actions: [
          { type: 'pointerMove', duration: 0, origin: 'viewport', ...point },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
  });
  expect(openings).toBe(1);
  await $('.menu').waitForDisplayed({ timeout: 3_000 });
}

async function clickOutsideMenu(): Promise<void> {
  const point = await browser.execute(() => {
    const backdrop = document.querySelector('.suggestion-bg');
    if (backdrop === null) throw new Error('The native menu backdrop is unavailable.');
    for (const { left, right, top, bottom } of Array.from(backdrop.getClientRects())) {
      for (const xRatio of [0.5, 0.25, 0.75]) {
        for (const yRatio of [0.5, 0.25, 0.75]) {
          const point = {
            x: Math.round(left + (right - left) * xRatio),
            y: Math.round(top + (bottom - top) * yRatio),
          };
          if (document.elementFromPoint(point.x, point.y) === backdrop) return point;
        }
      }
    }
    throw new Error('The native menu backdrop has no hittable interior point.');
  });
  try {
    await browser.performActions([
      {
        type: 'pointer',
        id: 'coarse-menu-outside-click',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', duration: 0, origin: 'viewport', ...point },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
  } finally {
    await browser.releaseActions();
  }
}

async function clickToolbarControl(control: string): Promise<void> {
  const selector = `[data-control="${control}"]`;
  try {
    await $(selector).click();
  } catch (cause) {
    throw Object.assign(new Error(`Coarse toolbar click ${selector} failed: ${String(cause)}`), {
      cause,
    });
  }
}

async function longPressQuick(moveY = 0): Promise<number> {
  const point = await targetCenter('[data-annotation-tool="highlight"]');
  return countMenusOpenedBy(async () => {
    await browser.performActions([
      {
        type: 'pointer',
        id: 'task-6-quick-long-press-touch',
        parameters: { pointerType: 'touch' },
        actions: [
          { type: 'pointerMove', duration: 0, origin: 'viewport', ...point },
          { type: 'pointerDown', button: 0 },
          // Horizontal pans can drag the Obsidian drawer across the next touch target.
          ...(moveY === 0
            ? []
            : [
                {
                  type: 'pointerMove' as const,
                  duration: 0,
                  origin: 'viewport',
                  x: point.x,
                  y: point.y + moveY,
                },
              ]),
          { type: 'pause', duration: 650 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
  });
}

describe('reader toolbar under a 390px coarse pointer', () => {
  beforeEach(async () => {
    await closeReaders();
    await openPdf();
  });
  afterEach(closeReaders);

  it('keeps touch targets distinct across narrow leaves and enlarged text', async () => {
    const failures = await browser.execute(() => {
      const reader = document.querySelector<HTMLElement>('[data-abyss-document]');
      const toolbar = reader?.querySelector<HTMLElement>('.abyss-reader-toolbar');
      if (reader === null || toolbar == null) throw new Error('Reader toolbar unavailable.');
      const root = document.documentElement;
      const fontSize = root.style.fontSize;
      const initialWidth = reader.style.width;
      const total = toolbar.querySelector<HTMLElement>('[data-control="page-total"]');
      const field = toolbar.querySelector<HTMLElement>('[data-control="page-field"]');
      if (total === null || field === null) throw new Error('Missing page counter');
      const initialTotal = total.textContent;
      const digits = field.style.getPropertyValue('--abyss-page-digits');
      const issues: string[] = [];
      try {
        total.textContent = '/ 1234';
        field.style.setProperty('--abyss-page-digits', '4');
        for (const size of [16, 18, 20]) {
          root.style.fontSize = `${size}px`;
          for (const width of [
            225, 240, 241, 242, 265, 320, 368, 375, 376, 390, 420, 423, 470, 512, 580,
          ]) {
            reader.style.width = `${width}px`;
            const area = toolbar.getBoundingClientRect();
            const boxes = Array.from(toolbar.querySelectorAll('button,input'), (el) =>
              el.getBoundingClientRect(),
            ).filter((box) => box.width > 0);
            const fits = boxes.every(
              (box, index) =>
                box.width >= 44 &&
                box.height >= 44 &&
                box.left >= area.left &&
                box.right <= area.right &&
                boxes
                  .slice(index + 1)
                  .every(
                    (other) =>
                      box.right <= other.left ||
                      other.right <= box.left ||
                      box.bottom <= other.top ||
                      other.bottom <= box.top,
                  ),
            );
            if (
              Math.abs(area.width - width) > 1 ||
              !fits ||
              boxes.length < 7 ||
              toolbar.scrollWidth > toolbar.clientWidth
            )
              issues.push(
                [width, size, boxes.length, toolbar.scrollWidth, toolbar.clientWidth].join('/'),
              );
          }
        }
      } finally {
        total.textContent = initialTotal;
        field.style.setProperty('--abyss-page-digits', digits);
        reader.style.width = initialWidth;
        root.style.fontSize = fontSize;
      }
      return issues;
    });
    expect(failures).toEqual([]);
  });

  it('keeps visible controls contained, touch-sized, and operable without duplicate clicks', async () => {
    const geometry = await browser.execute(() => {
      const toolbar = document.querySelector<HTMLElement>('.abyss-reader-toolbar');
      if (toolbar === null) throw new Error('Reader toolbar unavailable.');
      const navigation = toolbar.querySelector<HTMLElement>('.abyss-reader-toolbar-navigation');
      const zones = Array.from(
        toolbar.querySelectorAll<HTMLElement>(':scope > [data-toolbar-zone]'),
      );
      if (navigation === null || zones.length !== 3)
        throw new Error('Three-zone toolbar geometry unavailable.');
      const visible = Array.from(toolbar.querySelectorAll<HTMLElement>('button, input'))
        .filter((element) => element.offsetParent !== null)
        .map((element) => element.getBoundingClientRect());
      const main = toolbar.querySelector('[data-annotation-tool="highlight"]');
      if (main === null) throw new Error('Quick highlight unavailable.');
      const mainBounds = main.getBoundingClientRect();
      const toolbarBounds = toolbar.getBoundingClientRect();
      const toolbarStyle = getComputedStyle(toolbar);
      const toolbarContentLeft = toolbarBounds.left + Number.parseFloat(toolbarStyle.paddingLeft);
      const toolbarContentRight =
        toolbarBounds.right - Number.parseFloat(toolbarStyle.paddingRight);
      const navigationBounds = navigation.getBoundingClientRect();
      const requiredWidth =
        zones.reduce((width, zone) => width + zone.getBoundingClientRect().width, 0) +
        (zones.length - 1) * Number.parseFloat(toolbarStyle.columnGap);
      const fitsOneRow = requiredWidth <= toolbarContentRight - toolbarContentLeft;
      const directNavigation = ['previous-page', 'page-field', 'next-page'].map((control) => {
        const element = toolbar.querySelector<HTMLElement>(`[data-control="${control}"]`);
        if (element === null) throw new Error(`Direct navigation control unavailable: ${control}`);
        const bounds = element.getBoundingClientRect();
        return {
          control,
          height: bounds.height,
          visible: element.offsetParent !== null,
          width: bounds.width,
        };
      });
      return {
        coarse: matchMedia('(pointer: coarse)').matches,
        allTouchSized: visible.every((bounds) => bounds.width >= 44 && bounds.height >= 44),
        fitsOneRow,
        singleRow: visible.every((bounds) => Math.abs(bounds.top - navigationBounds.top) < 1),
        directNavigation,
        innerWidth: window.innerWidth,
        navigationGap: navigationBounds.left - (zones[0]?.getBoundingClientRect().right ?? 0),
        toolsOnRight: Array.from(toolbar.querySelectorAll<HTMLElement>('[data-annotation-tool]'))
          .filter((tool) => tool.offsetParent !== null)
          .every(
            (tool) =>
              tool.getBoundingClientRect().left >=
              (zones[2]?.getBoundingClientRect().left ?? Infinity),
          ),
        noOverlap: visible.every((a, index) =>
          visible
            .slice(index + 1)
            .every(
              (b) =>
                a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
            ),
        ),
        overflow: toolbar.scrollWidth - toolbar.clientWidth,
        menu: main.getAttribute('aria-haspopup'),
        size: [mainBounds.width, mainBounds.height],
        zones: zones.map((zone) => zone.dataset['toolbarZone']),
      };
    });
    expect(geometry.coarse).toBe(true);
    expect(geometry.innerWidth).toBe(390);
    expect(geometry.overflow).toBeLessThanOrEqual(0);
    expect(geometry.navigationGap).toBeGreaterThanOrEqual(0);
    expect(geometry.navigationGap).toBeLessThanOrEqual(4);
    expect(geometry.toolsOnRight).toBe(true);
    expect(geometry.allTouchSized).toBe(true);
    expect(geometry.singleRow).toBe(geometry.fitsOneRow);
    expect(geometry.noOverlap).toBe(true);
    expect(geometry.menu).toBe('menu');
    expect(geometry.size).toEqual([44, 44]);
    expect(geometry.zones).toEqual(['left', 'center', 'right']);
    expect(
      geometry.directNavigation.map(({ control, height, visible, width }) => ({
        control,
        touchSized: height >= 44 && width >= 44,
        visible,
      })),
    ).toEqual([
      { control: 'previous-page', touchSized: true, visible: true },
      { control: 'page-field', touchSized: true, visible: true },
      { control: 'next-page', touchSized: true, visible: true },
    ]);

    expect(await longPressQuick()).toBe(1);
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-expanded', 'true');
    await clickOutsideMenu();
    await expect($('.menu')).not.toBeDisplayed();
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'false');

    expect(await longPressQuick(20)).toBe(0);
    await expect($('.menu')).not.toBeDisplayed();
    // A touch moved beyond the press tolerance is a pan, so it must not toggle.
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'false');

    expect(await longPressQuick()).toBe(1);
    await $('.menu').waitForDisplayed({ timeout: 3_000 });
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'false');
    await browser.keys(['Escape']);
    await expect($('.menu')).not.toBeDisplayed();

    const pageField = $('[data-control="page-field"]');
    await expect(pageField).toHaveValue('1');
    await clickToolbarControl('next-page');
    await expect(pageField).toHaveValue('2');
    await clickToolbarControl('previous-page');
    await expect(pageField).toHaveValue('1');

    await touchMenu('overflow');
    await expect($('.menu')).toHaveText(expect.stringContaining('Fit page'));
    const moreText = await $('.menu').getText();
    expect(moreText).not.toContain('Previous page');
    expect(moreText).not.toContain('Next page');
    await browser.keys(['Escape']);
    await expect($('.menu')).not.toBeDisplayed();
  });
});
