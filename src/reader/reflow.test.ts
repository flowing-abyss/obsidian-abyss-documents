import { expect, it, vi } from 'vitest';
import type { DocumentSession, DocumentViewport } from '../document-core/document.js';
import { PluginDataStore } from '../plugin-data.js';
import { readerFeatures } from './reader-features.js';
import { ReaderToolbar } from './toolbar.js';

it('requires both progress operations and keeps font controls separate from page zoom', () => {
  const session = {
    capabilities: new Set(['reflow', 'zoom', 'page-layout']),
  } as unknown as DocumentSession;
  const viewport = {
    turn: vi.fn(),
    setScale: vi.fn(),
    stepScale: vi.fn(),
    setLayout: vi.fn(),
  } as unknown as DocumentViewport;
  expect(readerFeatures(session, viewport, false).reflow).toBeFalsy();
  const features = readerFeatures(session, { ...viewport, goToFraction: vi.fn() }, false);
  expect(features.reflow).toBe(true);
  expect(features.pages).toBe(false);
  const host = document.body.createDiv();
  const send = vi.fn();
  const toolbar = new ReaderToolbar(host, send);
  toolbar.setFeatures(features);
  toolbar.setProgress(0.38, 'Chapter');
  toolbar.setScale(1.2);
  const field = host.querySelector<HTMLInputElement>('[data-control=page-field]');
  if (field === null) throw new Error();
  expect(field.value).toBe('38');
  field.value = '65';
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(send).toHaveBeenCalledWith({ type: 'go-to-fraction', fraction: 0.65 });
  const fit = host.querySelector<HTMLButtonElement>('[data-control=fit]');
  if (fit === null) throw new Error();
  expect(fit.textContent).toBe('120%');
  fit.click();
  expect(send).toHaveBeenCalledWith({ type: 'set-scale', scale: 1 });
  toolbar.destroy();
  host.remove();
});
it('loads optional book preferences independently of PDF defaults without writing', async () => {
  const reflow = { scale: 1.2, layout: { pages: 'facing', scrolling: 'page-by-page' } };
  const saveData = vi.fn();
  const store = new PluginDataStore({
    loadData: async () => ({ schemaVersion: 3, reflow }),
    saveData,
  });
  expect((await store.load()).reflow).toEqual(reflow);
  expect(store.snapshot.layout.pages).toBe('single');
  expect(saveData).not.toHaveBeenCalled();
});
