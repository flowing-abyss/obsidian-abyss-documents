import { expect, it, onTestFinished, vi } from 'vitest';
import { loadChapterFrame } from './chapter-frame.js';

const local = 'blob:http://localhost/test';

function fixture() {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  document.body.append(frame);
  onTestFinished(() => {
    frame.remove();
  });
  return frame;
}

it('only navigates to local chapter blobs', async () => {
  const frame = fixture();
  await expect(loadChapterFrame(frame, 'https://invalid.example')).rejects.toThrow('local EPUB');
  expect(frame.hasAttribute('src')).toBe(false);
  const loaded = loadChapterFrame(frame, 'blob:app://obsidian/chapter');
  expect(frame.getAttribute('src')).toBe('blob:app://obsidian/chapter');
  frame.dispatchEvent(new Event('load'));
  await loaded;
});

it('preserves the sanitized XML tree on Android and waits for publisher styles', async () => {
  const frame = fixture();
  const xml =
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="blob:style" /></head><body><p><span/>After<img src="blob:image"/></p></body></html>';
  const read = vi.fn(async () => new Response(xml));
  vi.stubGlobal('fetch', read);
  const loaded = loadChapterFrame(frame, local);
  await vi.waitFor(() => {
    expect(frame.hasAttribute('srcdoc')).toBe(true);
  });
  expect(frame.srcdoc).not.toContain('After');
  frame.dispatchEvent(new Event('load'));
  await Promise.resolve();
  const doc = frame.contentDocument;
  expect(doc?.querySelector('span')?.nextSibling?.textContent).toBe('After');
  expect(doc?.querySelector('img')?.getAttribute('src')).toBe('blob:image');
  doc?.querySelector('link')?.dispatchEvent(new Event('load'));
  await loaded;
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
  expect(read).toHaveBeenCalledWith(local);
});

it('rejects invalid chapter XML before insertion', async () => {
  const frame = fixture();
  vi.stubGlobal('fetch', async () => new Response('<bad>'));
  await expect(loadChapterFrame(frame, local)).rejects.toThrow('Invalid EPUB');
  expect(frame.hasAttribute('srcdoc')).toBe(false);
});
