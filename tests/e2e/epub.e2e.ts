import { browser, expect } from '@wdio/globals';
import { beforeEach, describe, it } from 'mocha';
import { Key } from 'webdriverio';
import { sampleBook } from '../../src/adapters/foliate/fixture.test-support.js';
import type { DocumentViewport } from '../../src/document-core/document.js';

import {
  captureAnnotationSaveBaseline,
  isVerifiedAnnotationSaveSettled,
  readAnnotationSaveLifecycleSnapshot,
} from './annotation-save-oracle.js';
import { checkChapterSelection, checkFixedPage, checkPublisherFont } from './epub-styles.js';

import { bookFormats, twoChapters, twoHeadings, type BookFormat } from './reflow-book.js';

const path = 'Documents/Night.epub';

describe('Reading an offline book', () => {
  beforeEach(async () => {
    // Exercise the wide toolbar independently of the runner's default sidebars.
    await browser.executeObsidian(({ app }) => {
      app.workspace.leftSplit.collapse();
      app.workspace.rightSplit.collapse();
    });
  });

  it('sizes a fixed page from its first local image without viewport metadata', checkFixedPage);

  it('renders a publisher font from a linked stylesheet and a relative import', checkPublisherFont);

  it(
    'keeps both selection handles on a later page outside a centered heading',
    checkChapterSelection,
  );

  it('opens a generated book, changes type size and searches with a sandboxed chapter', async () => {
    const words = Array.from(
      { length: 160 },
      (_, i) => `Star ${String(i + 1)} 🌙 The sky is clear. По тропе мы вышли к реке.`,
    ).join('</p><p>');
    const bytes = sampleBook(
      `<span style="font-size:12pt">Chapter</span><svg xmlns="http://www.w3.org/2000/svg" width="60" height="30" viewBox="0 0 60 30"><title>Map</title><rect width="60" height="30" fill="#007799"/></svg>${words}<script>document.body.innerText="executed"</script><img src="https://invalid.example/blocked"/>`,
    );
    await browser.executeObsidian(
      async ({ app }, filePath, data) => {
        const file = await app.vault.createBinary(filePath, Uint8Array.from(data).buffer);
        await app.workspace.getLeaf(false).openFile(file);
      },
      path,
      Array.from(bytes),
    );
    const frame = browser.$('.abyss-book-frame');
    await frame.waitForDisplayed();
    await browser.waitUntil(async () =>
      browser.execute(() => {
        const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const renderer = host?.contentDocument?.querySelector('foliate-paginator') as
          (Element & { getContents(): Array<{ doc: Document }> }) | null;
        return renderer?.getContents()[0]?.doc.body.innerText.includes('🌙') === true;
      }),
    );
    const safety = await browser.execute(() => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = host?.contentDocument?.body.firstElementChild as
        (Element & { getContents(): Array<{ doc: Document }> }) | undefined;
      const doc = el?.getContents()[0]?.doc;
      return [
        doc?.defaultView?.frameElement?.getAttribute('sandbox'),
        doc?.querySelectorAll('script,img[src]').length,
        doc?.body.innerText.includes('🌙'),
      ];
    });
    expect(safety).toEqual(['allow-same-origin', 0, true]);
    await browser.keys(Key.ArrowRight);
    await browser.waitUntil(
      async () => Number.parseInt(await browser.$('[data-control=progress]').getText(), 10) > 0,
    );
    await browser.keys(Key.ArrowLeft);
    await expect(browser.$('[data-control=progress]')).toHaveText('0%');
    const enlarged = await browser.execute(async () => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = host?.contentDocument?.body.firstElementChild as Element & {
        getContents(): Array<{ doc: Document }>;
      };
      el.getContents()[0]
        ?.doc.querySelector('svg')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const image = host?.contentDocument?.querySelector<HTMLImageElement>('dialog[open] img');
      if (image == null) return false;
      await image.decode();
      image.click();
      return image.naturalWidth > 0 && image.closest('dialog')?.open !== true;
    });
    expect(enlarged).toBe(true);
    const size = async () =>
      browser.execute(() => {
        const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const el = host?.contentDocument?.body.firstElementChild as Element & {
          getContents(): Array<{ doc: Document }>;
        };
        const doc = el.getContents()[0]?.doc;
        const span = doc?.querySelector('p span');
        return span == null
          ? 0
          : Number.parseFloat(doc?.defaultView?.getComputedStyle(span).fontSize ?? '0');
      });
    const initialSize = await size();
    expect(initialSize).toBeGreaterThan(0);
    await browser.$('[data-control=zoom-in]').click();
    await expect(browser.$('[data-control=reset-font]')).toHaveText('110%');
    await browser.waitUntil(async () => (await size()) > initialSize);
    await browser.$('[data-control=reset-font]').click();
    await expect(browser.$('[data-control=reset-font]')).toHaveText('100%');
    const progress = browser.$('[data-control=progress]');
    await progress.click();
    await browser.$('.menu-item-title=End of book').click();
    await expect(progress).toHaveText('100%');
    await progress.click();
    await browser.$('.menu-item-title=Beginning of book').click();
    await expect(progress).toHaveText('0%');
    await browser.$('[data-control=next-page]').click();
    await browser.waitUntil(
      async () => Number.parseInt(await browser.$('[data-control=progress]').getText(), 10) > 0,
    );
    await browser.executeObsidian(({ app }) => {
      const leaf = app.workspace.getMostRecentLeaf();
      (leaf?.view as unknown as { searchDocument(): void }).searchDocument();
    });
    await browser.$('input[placeholder="Search document"]').setValue('тропе');
    await browser.waitUntil(async () =>
      browser.execute(
        () => document.querySelector('.abyss-reader-search-page')?.textContent === 'Stars',
      ),
    );
    await browser.executeObsidian(async ({ app }) => {
      const leaf = app.workspace.getMostRecentLeaf();
      await leaf?.setViewState({ type: 'empty' });
    });
    const saved = await browser.executeObsidian(async ({ app }, bookPath) => {
      const file = app.vault.getFileByPath(bookPath);
      if (file === null) return false;
      const bytes = await app.vault.readBinary(file);
      await app.workspace.getLeaf(false).openFile(file);
      return new TextDecoder().decode(bytes).includes('epubcfi(');
    }, path);
    expect(saved).toBe(true);
    await browser.waitUntil(
      async () => Number.parseInt(await browser.$('[data-control=progress]').getText(), 10) > 0,
    );
    await browser.execute(() => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = host?.contentDocument?.body.firstElementChild as Element & {
        getContents(): Array<{ doc: Document }>;
      };
      const chapter = el.getContents()[0]?.doc;
      const owner = chapter?.defaultView;
      if (owner == null) throw new Error('Missing chapter');
      owner.focus();
      const mac = navigator.platform.includes('Mac');
      owner.document.body.dispatchEvent(
        new owner.KeyboardEvent('keydown', {
          key: 'w',
          code: 'KeyW',
          ctrlKey: !mac,
          metaKey: mac,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await frame.waitForExist({ reverse: true });
  });

  const page = async () =>
    browser.execute(() => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = host?.contentDocument?.querySelector<Element & { page: number }>(
        'foliate-paginator',
      );
      return el?.page ?? 0;
    });

  for (const format of bookFormats) {
    it(`${format} restores each page when a paragraph wraps across columns`, async () => {
      const bytes = twoChapters(format, 'Through the woods and over the river. '.repeat(1000));
      await browser.executeObsidian(
        async ({ app }, name, data) => {
          const file = await app.vault.createBinary(name, Uint8Array.from(data).buffer);
          await app.workspace.getLeaf(false).openFile(file, { active: true });
        },
        `Documents/Wrapped.${format}`,
        Array.from(bytes),
      );
      await browser.waitUntil(async () => (await page()) === 1);
      const pages = await browser.executeObsidian(async ({ app }) => {
        const view = app.workspace.getMostRecentLeaf()?.view as unknown as {
          controller: { viewport: DocumentViewport };
        };
        const { viewport } = view.controller;
        const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const renderer = frame?.contentDocument?.querySelector<Element & { page: number }>(
          'foliate-paginator',
        );
        const restored = [];
        for (let i = 0; i < 5; i++) {
          await viewport.turn?.(1);
          const position = viewport.readingAnchor;
          if (position == null) throw new Error('Missing reading position');
          await viewport.goTo(position, { passive: true });
          restored.push(renderer?.page);
        }
        return restored;
      });
      expect(pages).toEqual([2, 3, 4, 5, 6]);
    });
    it(`${format} dismisses a selection in one click, turns from both margins and tracks fragments in the same chapter`, () =>
      checkMargins(format));
    it(`${format} saves on switching to a note and skips unchanged tab switches`, () =>
      checkSwitch(format));
  }

  async function checkMargins(format: BookFormat) {
    const paragraphs = Array.from(
      { length: 120 },
      () => 'Across the river the trail winds through reeds and pine trees.',
    ).join('</p><p>');
    const bytes = twoHeadings(format, paragraphs);
    await browser.executeObsidian(
      async ({ app }, data, name) => {
        const file = await app.vault.createBinary(name, Uint8Array.from(data).buffer);
        await app.workspace.getLeaf(false).openFile(file, { active: true });
      },
      Array.from(bytes),
      `Documents/Trails.${format}`,
    );
    await browser.waitUntil(async () => (await page()) === 1);
    const points = await browser.execute(() => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = host?.contentDocument?.querySelector('foliate-paginator') as
        (Element & { getContents(): Array<{ doc: Document }> }) | null;
      const doc = el?.getContents()[0]?.doc;
      const p = doc?.querySelectorAll('p')[2];
      const inner = doc?.defaultView?.frameElement?.getBoundingClientRect();
      if (host == null || doc === undefined || p === undefined || inner === undefined)
        throw new Error('Missing reading surface');
      const outer = host.getBoundingClientRect();
      const range = doc.createRange();
      range.selectNodeContents(p);
      const rect = range.getClientRects()[0];
      if (rect === undefined) throw new Error('Empty paragraph');
      const point = (x: number, y: number) => ({
        x: Math.round(outer.x + x),
        y: Math.round(outer.y + y),
        duration: 65,
      });
      const line = (x: number) => point(inner.x + rect.x + x, inner.y + rect.y + rect.height / 2);
      return {
        begin: line(4),
        end: line(Math.min(245, rect.width - 4)),
        left: point(5, 160),
        right: point(outer.width - 5, 160),
        inside: point(outer.width - 65, 160),
      };
    });
    const editor = browser.$('[data-annotation-editor-popover]:not([hidden])');
    const tap = async (pos: typeof points.left) =>
      browser.action('pointer').move(pos).down().up().perform();
    for (const pos of [points.right, points.inside]) {
      await browser
        .action('pointer')
        .move(points.begin)
        .down()
        .move({ ...points.end, duration: 320 })
        .up()
        .perform();
      await editor.waitForDisplayed();
      await tap(pos);
      await editor.waitForDisplayed({ reverse: true });
      expect(await page()).toBe(1);
    }
    await tap(points.right);
    await tap(points.right);
    await browser.waitUntil(async () => (await page()) === 3);
    await tap(points.left);
    await browser.waitUntil(async () => (await page()) === 2);
    await browser.$('[data-control=sidebar]').click();
    await browser.$('[data-tab=outline]').click();
    const heading = browser.$('[data-outline-id="toc-1"]');
    await heading.$('[data-outline-label]').click();
    const arrival = async () =>
      browser.execute(() => {
        const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const el = host?.contentDocument?.querySelector('foliate-paginator') as
          (Element & { getContents(): Array<{ doc: Document }> }) | null;
        const marker = el?.getContents()[0]?.doc.defaultView?.CSS.highlights.get('book-arrival');
        return marker === undefined
          ? ''
          : Array.from(marker, (range) => (range as Range).toString()).join('');
      });
    await browser.waitUntil(async () => (await arrival()) === 'Second trail');
    await expect(heading).toHaveAttribute('aria-current', 'location');
    await browser.waitUntil(async () => (await arrival()) === '');
    await browser.executeObsidian(async ({ app }) => {
      await app.workspace.getMostRecentLeaf()?.setViewState({ type: 'empty' });
    });
  }

  it('resumes the visible passage after immediate close, reflow and a copy under another name', async () => {
    const original = 'Documents/Motion.epub';
    const copy = 'Documents/Renamed.epub';
    const bytes = sampleBook(
      Array.from(
        { length: 200 },
        (_, i) => `Star ${String(i + 1)} A short walk to the river. Вода в реке поднималась.`,
      ).join('</p><p>'),
    );
    await browser.executeObsidian(
      async ({ app }, name, data) => {
        const file = await app.vault.createBinary(name, Uint8Array.from(data).buffer);
        const leaf = app.workspace.getLeaf(false);
        await leaf.openFile(file, { active: true });
        const { viewport } = (
          leaf.view as unknown as {
            controller: {
              viewport: { setLayout(layout: { pages: string; scrolling: string }): void };
            };
          }
        ).controller;
        viewport.setLayout({ pages: 'single', scrolling: 'continuous' });
      },
      original,
      Array.from(bytes),
    );
    await browser.waitUntil(async () =>
      browser.execute(() => {
        const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
        const el = frame?.contentDocument?.body.firstElementChild as Element & {
          scrolled: boolean;
          viewSize: number;
        };
        return el.scrolled === true && el.viewSize > 4200;
      }),
    );
    await browser.executeObsidian(async ({ app }) => {
      const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const el = frame?.contentDocument?.body.firstElementChild as Element & {
        getContents(): Array<{ doc: Document }>;
      };
      const d = el.getContents()[0]?.doc;
      const root = d?.defaultView?.frameElement?.getRootNode() as ShadowRoot;
      const scroller = root.querySelector<HTMLElement>('#container');
      const paragraph = d?.querySelectorAll('p')[100];
      if (scroller === null || paragraph === undefined) throw new Error('Missing scroll target');
      const nextFrame = () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      // Rotate on the first visible frame. The old reflow anchor must not win.
      const prior = d?.querySelectorAll('p')[45];
      if (prior === undefined || frame === null) throw new Error('Missing resize target');
      scroller.scrollTop = prior.getBoundingClientRect().top + 1;
      await nextFrame();
      frame.style.setProperty('width', '485px', 'important');
      for (let i = 0; i < 5; i++) await nextFrame();
      const distance = prior.getBoundingClientRect().top - scroller.scrollTop;
      if (Math.abs(distance) > prior.getBoundingClientRect().height)
        throw new Error(`Lost passage on reflow by ${String(distance)}`);
      scroller.scrollTop = paragraph.getBoundingClientRect().top + 1;
      // Close on the first visible frame, before the paginator settles.
      await nextFrame();
      await app.workspace.getMostRecentLeaf()?.setViewState({ type: 'empty' });
    });
    for (const name of [original, copy]) {
      await browser.executeObsidian(
        async ({ app }, src, dst) => {
          const file = app.vault.getFileByPath(src);
          if (file === null) throw new Error('Missing saved book');
          const target = src === dst ? file : await app.vault.copy(file, dst);
          await app.workspace.getLeaf(false).openFile(target, { active: true });
        },
        original,
        name,
      );
      if (name === copy) {
        await browser.execute(() => {
          const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
          frame?.style.setProperty('width', '390px', 'important');
        });
        await browser.$('[data-control=zoom-in]').click();
      }
      await browser.waitUntil(
        async () =>
          browser.execute((narrow) => {
            const frame = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
            if (frame === null || (narrow && frame.clientWidth > 390)) return false;
            const el = frame.contentDocument?.body.firstElementChild as Element & {
              getContents(): Array<{ doc: Document }>;
            };
            const d = el.getContents()[0]?.doc;
            const rect = d?.defaultView?.frameElement?.getBoundingClientRect();
            const paragraph = d?.querySelectorAll('p')[100];
            if (rect === undefined || paragraph === undefined) return false;
            return Array.from(paragraph.getClientRects()).some(
              (p) =>
                rect.left + p.right > 0 &&
                rect.left + p.left < frame.clientWidth &&
                rect.top + p.bottom > 0 &&
                rect.top + p.top < frame.clientHeight,
            );
          }, name === copy),
        { timeout: 5000, timeoutMsg: `Saved passage should be on screen in ${name}` },
      );
      await browser.executeObsidian(async ({ app }) => {
        await app.workspace.getMostRecentLeaf()?.setViewState({ type: 'empty' });
      });
    }
  });

  async function checkSwitch(format: BookFormat) {
    const path = `Documents/Switch.${format}`;
    const copy = `Documents/Switch copy.${format}`;
    const data = twoChapters(format, 'The first chapter.');
    await browser.executeObsidian(
      async ({ app }, name, bytes) => {
        const file = await app.vault.createBinary(name, Uint8Array.from(bytes).buffer);
        await app.workspace.getLeaf(false).openFile(file, { active: true });
      },
      path,
      Array.from(data),
    );
    const baseline = await captureAnnotationSaveBaseline();
    await browser.$('[data-control=next-page]').click();
    await expect(browser.$('[data-control=progress]')).toHaveText('100%');
    const tabs = await browser.executeObsidian(async ({ app }, asidePath) => {
      const book = app.workspace.getMostRecentLeaf();
      const note = await app.vault.create(asidePath, 'Reading notes');
      const other = app.workspace.getLeaf('tab');
      await other.openFile(note, { active: true });
      return {
        book: (book as unknown as { id: string }).id,
        note: (other as unknown as { id: string }).id,
      };
    }, `Documents/Aside-${format}.md`);
    try {
      await browser.waitUntil(
        async () =>
          isVerifiedAnnotationSaveSettled(
            await readAnnotationSaveLifecycleSnapshot(tabs.book),
            baseline,
          ),
        { timeout: 10000 },
      );
      const saved = await browser.executeObsidian(
        async ({ app }, name, target) => {
          const file = app.vault.getFileByPath(name);
          if (file === null) throw new Error('Missing book');
          await app.vault.copy(file, target);
          return app.vault.adapter.stat(name);
        },
        path,
        copy,
      );
      for (const id of [tabs.book, tabs.note]) {
        await browser.executeObsidian(({ app }, id) => {
          const leaf = app.workspace.getLeafById(id);
          if (leaf === null) throw new Error('Missing tab');
          app.workspace.setActiveLeaf(leaf, { focus: true });
        }, id);
      }
      await browser.executeObsidian(async ({ app }, id) => {
        await app.workspace.getLeafById(id)?.setViewState({ type: 'empty' });
      }, tabs.book);
      expect(
        await browser.executeObsidian(({ app }, name) => app.vault.adapter.stat(name), path),
      ).toMatchObject({ size: saved?.size, mtime: saved?.mtime });
    } finally {
      await browser.executeObsidian(
        ({ app }, id) => app.workspace.getLeafById(id)?.detach(),
        tabs.note,
      );
    }
    await browser.executeObsidian(async ({ app }, name) => {
      const renamed = app.vault.getFileByPath(name);
      if (renamed === null) throw new Error('Missing copy');
      await app.workspace.getLeaf(false).openFile(renamed, { active: true });
    }, copy);
    await expect(browser.$('[data-control=progress]')).toHaveText('100%');
    await browser.executeObsidian(async ({ app }) => {
      await app.workspace.getMostRecentLeaf()?.setViewState({ type: 'empty' });
    });
  }
});
