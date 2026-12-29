import { browser, expect } from '@wdio/globals';
import { afterEach, describe, it } from 'mocha';

const path = 'Documents/Plain story.txt';
const viewport = '.abyss-txt [data-document-viewport]';
const firstLine = '.abyss-txt .cm-content > .cm-line:first-child';
const pencil = '[data-control="text-edit"]';
const progress = '[data-control="progress"]';

async function closeText() {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view'))
      await leaf.setViewState({ type: 'empty' });
  });
}

async function openText() {
  await browser.executeObsidian(async ({ app }, name) => {
    const file = app.vault.getFileByPath(name);
    if (file === null) throw new Error('Missing story');
    await app.workspace.getLeaf(false).openFile(file, { active: true });
  }, path);
  await browser.$(viewport).waitForDisplayed();
}

async function checkEndOfStory() {
  // CodeMirror refines the estimated height as wrapped lines enter the viewport.
  // Keep scrolling until the measured end stays in view across consecutive polls.
  let previousHeight = 0;
  await browser.waitUntil(
    async () => {
      const { height, remaining } = await browser.execute((selector) => {
        const scroller = document.querySelector<HTMLElement>(selector);
        if (scroller === null) throw new Error('Missing TXT viewport');
        const height = scroller.scrollHeight - scroller.clientHeight;
        const remaining = height - scroller.scrollTop;
        if (remaining > 1) scroller.scrollTop = scroller.scrollHeight;
        return { height, remaining };
      }, viewport);
      const settled = height > 0 && height === previousHeight && remaining <= 1;
      previousHeight = height;
      return settled;
    },
    { timeout: 10000, timeoutMsg: 'The TXT viewport did not settle at the bottom' },
  );
  await expect(browser.$('.abyss-txt .cm-content > .cm-line:last-child')).toHaveText('The end.');
  await expect(browser.$(progress)).toHaveText('100%');
}

describe('Reading and editing an older TXT book', () => {
  afterEach(closeText);

  it('detects Cyrillic, keeps reading transient and automatically saves edits as UTF-8', async () => {
    const body = `${'\r\nThe path crossed the river below the house.'.repeat(400)}\r\nThe end.`;
    const originalMtime = await browser.executeObsidian(
      async ({ app }, name, rest) => {
        const line = new TextEncoder().encode(rest);
        const bytes = new Uint8Array(6 + line.length);
        bytes.set([207, 240, 232, 226, 229, 242]);
        bytes.set(line, 6);
        return (await app.vault.createBinary(name, bytes.buffer)).stat.mtime;
      },
      path,
      body,
    );
    await openText();
    await expect(browser.$(firstLine)).toHaveText('Привет');
    await expect(browser.$(pencil)).toBeDisplayed();
    const visible = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>('.abyss-documents [data-control]'))
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => el.dataset['control']),
    );
    for (const control of [
      'page-field',
      'page-total',
      'previous-page',
      'next-page',
      'fit',
      'layout',
      'ocr',
    ])
      expect(visible).not.toContain(control);
    await expect(browser.$('[data-region="annotation-toolbar"]')).not.toBeDisplayed();
    await checkEndOfStory();
    await closeText();
    const unchanged = await browser.executeObsidian(
      async ({ app }, name, rest) => {
        const original = new Uint8Array([
          207,
          240,
          232,
          226,
          229,
          242,
          ...new TextEncoder().encode(rest),
        ]);
        const actual = new Uint8Array(await app.vault.adapter.readBinary(name));
        return {
          bytes:
            actual.length === original.length && actual.every((byte, i) => byte === original[i]),
          mtime: app.vault.getFileByPath(name)?.stat.mtime,
        };
      },
      path,
      body,
    );
    expect(unchanged).toEqual({ bytes: true, mtime: originalMtime });

    await openText();
    await expect(browser.$(progress)).toHaveText('0%');
    const edit = browser.$(pencil);
    await expect(edit).toHaveAttribute('aria-pressed', String(!browser.isAndroid));
    if (browser.isAndroid) await edit.click();
    await expect(edit).toHaveAttribute('aria-pressed', 'true');
    await browser.$(firstLine).click();
    await browser.keys('z');
    await browser.waitUntil(async () => (await browser.$(firstLine).getText()).includes('z'), {
      timeoutMsg: 'No keystroke in the TXT editor',
    });
    const edited = await browser.$(firstLine).getText();
    expect(edited.replace('z', '')).toBe('Привет');
    await browser.waitUntil(
      async () =>
        browser.executeObsidian(
          async ({ app }, name, expected) => {
            const saved = await app.vault.adapter.readBinary(name);
            return new TextDecoder().decode(saved) === expected;
          },
          path,
          edited + body,
        ),
      { timeout: 10000, timeoutMsg: 'No complete UTF-8 autosave with preserved CRLF' },
    );
    await edit.click();
    await expect(edit).toHaveAttribute('aria-pressed', 'false');
    await closeText();
    await openText();
    await expect(browser.$(firstLine)).toHaveText(edited);
    await browser.$('[data-control=sidebar]').click();
    await expect(browser.$('[data-region=sidebar] [role=searchbox]')).toBeDisplayed();
    await expect(browser.$('[data-region=sidebar] .abyss-reader-sidebar-header')).not.toExist();
  });
});
