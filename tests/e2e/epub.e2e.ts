import { browser, expect } from '@wdio/globals';
import { describe, it } from 'mocha';
import { sampleBook } from '../../src/adapters/foliate/fixture.test-support.js';

const path = 'Documents/Night.epub';

describe('Reading an offline book', () => {
  it('opens a generated book, changes type size and searches with a sandboxed chapter', async () => {
    const words = Array.from(
      { length: 160 },
      (_, i) => `Star ${String(i + 1)} 🌙 The sky is clear. По тропе мы вышли к реке.`,
    ).join('</p><p>');
    const bytes = sampleBook(
      `${
        words
      }<script>document.body.innerText="executed"</script><img src="https://invalid.example/blocked"/>`,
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
        return host?.contentDocument?.querySelector('foliate-paginator') !== null;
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
    await browser.$('[data-control=zoom-in]').click();
    await expect(browser.$('[data-control=fit]')).toHaveText('110%');
    await browser.$('[data-control=next-page]').click();
    await browser.waitUntil(
      async () => Number(await browser.$('[data-control=page-field]').getValue()) > 0,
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
    await browser.executeObsidian(async ({ app }) => {
      await app.workspace.getMostRecentLeaf()?.setViewState({ type: 'empty' });
    });
  });
});
