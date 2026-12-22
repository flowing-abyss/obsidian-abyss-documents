import { $, $$, browser, expect } from '@wdio/globals';

export async function checkVirtualSearch(): Promise<void> {
  await $('[data-control="sidebar"]').click();
  await $('[data-tab="search"]').click();
  await browser.execute(() => {
    const input = document.querySelector<HTMLInputElement>('[data-document-search]');
    if (input === null) throw new Error('Missing document search.');
    input.value = 'marker';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await browser.waitUntil(
    async () => (await $('[data-search-count]').getText()) === '700 results',
    {
      timeout: 30_000,
      timeoutMsg: 'Search did not return one hit per page.',
    },
  );
  await expect($$('[data-search-result]')).toBeElementsArrayOfSize({ lte: 32 });
  await browser.execute(() => {
    const list = document.querySelector<HTMLElement>('.abyss-reader-search-results');
    if (list === null) throw new Error('Missing result list.');
    list.scrollTop = list.scrollHeight;
  });
  const last = $('[data-search-result="page-699-match-0"]');
  await last.waitForDisplayed({ timeout: 10_000 });
  await expect(last.parentElement()).toHaveAttribute('aria-posinset', '700');
  await expect(last.parentElement()).toHaveAttribute('aria-setsize', '700');
  await expect($$('[data-search-result]')).toBeElementsArrayOfSize({ lte: 32 });
  await expect($('[data-search-result="page-0-match-0"]')).not.toExist();
  await last.click();
  await expect($('[data-control="page-field"]')).toHaveValue('700', { wait: 15_000 });
}
