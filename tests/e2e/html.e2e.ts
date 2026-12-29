import { browser, expect } from '@wdio/globals';
import { afterEach, describe, it } from 'mocha';
import { Key } from 'webdriverio';
import {
  captureAnnotationSaveBaseline,
  isVerifiedAnnotationSaveSettled,
  readAnnotationSaveLifecycleSnapshot,
} from './annotation-save-oracle.js';

const path = 'Documents/Footbridge.html';
const frame = 'iframe.abyss-html-frame[data-document-viewport]';
const quote = 'Cross the blue bridge';
const comment = 'Check the route before dusk.';
const snapshot = `<!doctype html><html><head><meta charset="utf-8"><title>Footbridge</title></head>
<body><h1 style="padding-left: 7px">🌙 Night walk</h1>
<img alt="Marker" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
<p id="crossing">Cross the <strong>blue</strong> bridge</p>
<p>Follow the river. ${'<p>Birches and pines line the bank of the river.'.repeat(180)}`;

async function closeReader() {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view'))
      await leaf.setViewState({ type: 'empty' });
  });
}

async function waitForSnapshot() {
  await browser.$(frame).waitForDisplayed();
  await browser.waitUntil(
    async () =>
      browser.execute((selector) => {
        const doc = document.querySelector<HTMLIFrameElement>(selector)?.contentDocument;
        const heading = doc?.querySelector('h1');
        return (
          heading != null &&
          doc?.defaultView?.getComputedStyle(heading).paddingLeft === '7px' &&
          doc.images[0]?.naturalWidth === 1 &&
          doc.documentElement.scrollHeight > doc.documentElement.clientHeight &&
          doc.querySelector('#crossing strong')?.textContent === 'blue' &&
          doc.querySelector('mark[data-abyss-id]') === null
        );
      }, frame),
    { timeoutMsg: 'Missing styled heading, embedded image or scrollable HTML text.' },
  );
}

async function annotateCrossing() {
  const baseline = await captureAnnotationSaveBaseline();
  const text = await browser.execute((selector) => {
    const doc = document.querySelector<HTMLIFrameElement>(selector)?.contentDocument;
    const target = doc?.querySelector('#crossing');
    const selection = doc?.getSelection();
    if (doc == null || selection == null || target == null)
      throw new Error('Missing HTML selection target');
    const first = target.firstChild;
    const last = target.lastChild;
    if (first === null || last?.nodeValue == null) throw new Error('Missing HTML text nodes');
    selection.setBaseAndExtent(first, 0, last, last.nodeValue.length);
    return selection.toString();
  }, frame);
  expect(text).toBe(quote);

  const editor = browser.$('[data-annotation-editor-popover]:not([hidden])');
  await editor.waitForDisplayed();
  await editor.$('[data-editor-color="#5fb236"]').click();
  await expect(editor.$('[data-action="delete-annotation"]')).toBeDisplayed();
  await browser.execute((value) => {
    const field = document.querySelector<HTMLTextAreaElement>(
      '[data-annotation-editor-popover]:not([hidden]) textarea[aria-label="Comment"]',
    );
    if (field === null) throw new Error('Missing highlight comment field');
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }, comment);
  await browser.keys(Key.Escape);
  await editor.waitForDisplayed({ reverse: true });
  await browser.waitUntil(
    async () =>
      isVerifiedAnnotationSaveSettled(await readAnnotationSaveLifecycleSnapshot(), baseline),
    { timeout: 10000, timeoutMsg: 'HTML highlight and comment did not finish saving.' },
  );
}

async function openSavedCopy() {
  const saved = await browser.executeObsidian(async ({ app }, name) => {
    const bytes = await app.vault.adapter.readBinary(name);
    const html = new TextDecoder().decode(bytes);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const marks = Array.from(doc.querySelectorAll('mark[data-abyss-id]'));
    const copy = await app.vault.createBinary('Documents/Footbridge copy.htm', bytes);
    await app.workspace.getLeaf(false).openFile(copy, { active: true });
    return {
      ids: Array.from(new Set(marks.map((mark) => mark.getAttribute('data-abyss-id')))),
      text: marks.map((mark) => mark.textContent).join(''),
      inline: doc.querySelector('strong mark[data-abyss-id]')?.textContent,
      state: /<!--\s*abyss-documents:reader:1:([A-Za-z0-9+/=]+)\s*-->\s*$/u.exec(html)?.[1],
    };
  }, path);
  expect(saved.text).toBe(quote);
  expect(saved.inline).toBe('blue');
  expect(saved.ids).toHaveLength(1);
  if (saved.state == null) throw new Error('Missing terminal HTML reader state');
  const state: unknown = JSON.parse(Buffer.from(saved.state, 'base64').toString('utf8'));
  expect(state).toMatchObject({
    version: 1,
    marks: [{ id: saved.ids[0], exact: quote, color: '#5fb236', comment }],
  });
  await waitForSnapshot();
}

describe('Reading a standalone HTML snapshot', () => {
  afterEach(closeReader);

  it('saves one highlight across inline styling and reopens its comment in a fresh HTM copy', async () => {
    await browser.executeObsidian(
      async ({ app }, name, html) => {
        const file = await app.vault.create(name, html);
        await app.workspace.getLeaf(false).openFile(file, { active: true });
      },
      path,
      snapshot,
    );
    await waitForSnapshot();
    const visible = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-control]'))
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => element.dataset['control']),
    );
    for (const control of [
      'page-field',
      'page-total',
      'previous-page',
      'next-page',
      'fit',
      'layout',
    ])
      expect(visible).not.toContain(control);

    await annotateCrossing();
    await closeReader();
    await openSavedCopy();
    await browser.$('[data-control=sidebar]').click();
    await browser.$('[data-tab=annotations]').click();
    await expect(browser.$('[data-tab=previews]')).not.toBeDisplayed();
    const card = '[data-annotation-card-id]';
    await expect(browser.$$(card)).toBeElementsArrayOfSize(1);
    await expect(browser.$(card).$('[data-annotation-quote]')).toHaveText(quote);
    await expect(browser.$(card).$('[data-annotation-comment]')).toHaveText(comment);
  });
});
