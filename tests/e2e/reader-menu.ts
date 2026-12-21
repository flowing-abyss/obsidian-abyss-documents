import { $, browser, expect } from '@wdio/globals';
import { Key } from 'webdriverio';

const selectedTitle =
  '.menu :is(.menu-item.selected, .menu-item.is-selected, .menu-item[aria-selected="true"]) .menu-item-title';

export async function focusMenuItem(label: string): Promise<void> {
  // Keep the pointer clear of the menu. Native hover can otherwise reset
  // the keyboard selection when Obsidian scrolls an item under the cursor.
  await browser.action('pointer').move({ origin: 'viewport', x: 1, y: 1, duration: 0 }).perform();
  const count = await browser.execute(() => document.querySelectorAll('.menu .menu-item').length);
  for (let step = 0; step <= count; step++) {
    const current = await browser.execute(
      (selector) => document.querySelector(selector)?.textContent.trim(),
      selectedTitle,
    );
    if (current === label) {
      await expect($(selectedTitle)).toBeDisplayed();
      return;
    }
    await browser.keys(Key.ArrowDown);
  }
  throw new Error(`Menu item could not be reached with the keyboard: ${label}`);
}

export async function chooseReaderMenuItem(label: string): Promise<void> {
  await $('.menu').waitForDisplayed();
  // Obsidian auto-scrolls long menus relative to the pointer's Y coordinate.
  // A single WebDriver jump can move another item under the cursor before
  // mousedown. Navigate that menu with its native keyboard scope instead.
  const scrolls = await browser.execute(() => {
    const scroll = document.querySelector('.menu .menu-scroll');
    return scroll !== null && scroll.scrollHeight > scroll.clientHeight;
  });
  if (scrolls) {
    await focusMenuItem(label);
    await browser.keys(Key.Enter);
  } else {
    const choice = $(`//*[contains(@class, "menu-item-title") and normalize-space(.)="${label}"]`);
    await choice.waitForClickable();
    await choice.click();
  }
  await expect($('.menu')).not.toBeDisplayed();
}
