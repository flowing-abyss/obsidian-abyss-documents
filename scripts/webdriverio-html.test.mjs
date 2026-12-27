import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

it('keeps WebdriverIO HTML selectors working with the patched parser dependencies', () => {
  // Resolve the copy used by WebdriverIO's getHTML, even with pnpm's isolated layout.
  const fromWebdriverIO = createRequire(import.meta.resolve('webdriverio'));
  const { load } = fromWebdriverIO('cheerio');
  const $ = load('<main><p>First</p><p>Second &amp; last</p></main>');
  expect($('main > p:first-child').next().text()).toBe('Second & last');
});
