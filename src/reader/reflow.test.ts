import { expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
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
  const entries = captureMenuItems();
  expect(host.querySelector<HTMLInputElement>('[data-control=page-field]')?.hidden).toBe(true);
  const progress = host.querySelector<HTMLButtonElement>('button[data-control=progress]');
  expect(progress?.textContent).toBe('38%');
  const current = progress?.firstChild;
  toolbar.setProgress(0.381, 'Chapter');
  expect(progress?.firstChild).toBe(current);
  toolbar.setProgress(0.382, 'Next chapter');
  expect(progress?.getAttribute('aria-label')).toContain('Next chapter');
  progress?.click();
  expect(entries.map((item) => item.title)).toEqual(['Beginning of book', 'End of book']);
  for (const entry of entries) entry.click();
  expect(send.mock.calls).toEqual([
    [{ type: 'go-to-fraction', fraction: 0 }],
    [{ type: 'go-to-fraction', fraction: 1 }],
  ]);
  entries.length = 0;
  toolbar.setPreferences({ background: '#ffffff', foreground: '#000000' }, []);
  const fit = host.querySelector<HTMLButtonElement>('[data-control=reset-font]');
  expect(fit?.hasAttribute('aria-haspopup')).toBe(false);
  fit?.dispatchEvent(new MouseEvent('contextmenu'));
  expect(entries).toEqual([]);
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

it('shows spreads only for paged books and skips customization for a single tool', () => {
  const features = readerFeatures(
    {
      capabilities: new Set(['reflow', 'page-layout', 'annotation-write']),
    } as unknown as DocumentSession,
    {
      turn: vi.fn(),
      goToFraction: vi.fn(),
      setLayout: vi.fn(),
      annotationEditor: { supportedTools: ['highlight'] },
    } as unknown as DocumentViewport,
    false,
  );
  const host = document.body.createDiv();
  const toolbar = new ReaderToolbar(host, vi.fn());
  toolbar.setFeatures(features);
  toolbar.setPreferences({ background: '#ffffff', foreground: '#000000' }, []);
  const entries = captureMenuItems();
  const open = () => {
    entries.length = 0;
    host.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    return entries.map((item) => item.title);
  };
  toolbar.setLayout({ pages: 'facing', scrolling: 'continuous' });
  const titles = open();
  expect(titles).toContain('Page by page');
  for (const title of ['Layout', 'Single page', 'Automatic spread', 'Customize tools…'])
    expect(titles).not.toContain(title);
  host.querySelector<HTMLButtonElement>('[data-control=progress]')?.click();
  toolbar.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
  expect(open()).toContain('Single page');
  expect(entries.find((item) => item.title === 'Automatic spread')?.checked).toBe(true);
  toolbar.destroy();
  host.remove();
});

it('keeps progress and numeric zoom without page controls for continuous documents', () => {
  const features = readerFeatures(
    { capabilities: new Set(['reflow', 'zoom']) } as unknown as DocumentSession,
    {
      turn: vi.fn(),
      goToFraction: vi.fn(),
      setScale: vi.fn(),
      stepScale: vi.fn(),
    } as unknown as DocumentViewport,
    false,
  );
  const host = document.body.createDiv();
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 48));
  const toolbar = new ReaderToolbar(host, vi.fn());
  toolbar.setFeatures(features);
  expect(toolbar.scale).toBe(1);
  toolbar.setScale(1.3);
  const entries = captureMenuItems();
  for (const id of ['previous-page', 'next-page', 'page-field', 'page-total', 'fit'])
    expect(host.querySelector(`[data-control="${id}"]:not([hidden])`)).toBeNull();
  expect(host.querySelector('[aria-label="Reset zoom"]')?.textContent).toBe('130%');
  host.querySelector<HTMLButtonElement>('[data-control=progress]')?.click();
  expect(entries.map((x) => x.title)).toEqual(['Beginning of document', 'End of document']);
  entries.length = 0;
  host.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
  expect(entries.map((x) => x.title)).toContain('Zoom in');
  expect(entries.map((x) => x.title)).not.toContain('Fit page');
  toolbar.destroy();
  host.remove();
});

it('separates text editing, font controls and transient progress from book markup', () => {
  const session = {
    capabilities: new Set(['reflow', 'zoom', 'text-write']),
    createNativeEditableSession: vi.fn(),
  } as unknown as DocumentSession;
  const viewport = {
    turn: vi.fn(),
    goToFraction: vi.fn(),
    setScale: vi.fn(),
    stepScale: vi.fn(),
    textEditor: { editing: true, composing: false, setEditing: vi.fn(), flush: vi.fn() },
  } as unknown as DocumentViewport;
  const features = readerFeatures(session, viewport, false);
  expect(features.textEdit).toBe(true);
  expect(features.annotationTools).toBe(false);
  expect(features.writable).toBe(false);
  expect(readerFeatures({ ...session }, {} as DocumentViewport, false).textEdit).toBeFalsy();
  expect(
    readerFeatures(
      { ...session, annotationCapabilities: { readOnlyReason: { message: 'Blocked' } } },
      viewport,
      false,
    ).textEdit,
  ).toBeFalsy();
  expect(
    readerFeatures({ capabilities: session.capabilities } as DocumentSession, viewport, false)
      .textEdit,
  ).toBeFalsy();
  const host = document.body.createDiv();
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 48));
  const send = vi.fn();
  const toolbar = new ReaderToolbar(host, send);
  toolbar.setFeatures(features);
  toolbar.setEditing(true);
  const control = host.querySelector<HTMLButtonElement>('[data-control=text-edit]');
  expect(control?.getAttribute('aria-pressed')).toBe('true');
  control?.click();
  expect(send).toHaveBeenCalledWith({ type: 'text-edit' });
  toolbar.setEditing(false);
  expect(control?.getAttribute('aria-pressed')).toBe('false');
  expect(host.querySelector('[data-control=progress]')?.hasAttribute('aria-description')).toBe(
    false,
  );
  expect(host.querySelector('[aria-label="Increase font size"]')).toBeTruthy();
  expect(host.querySelector<HTMLButtonElement>('[data-control=next-page]')?.hidden).toBe(true);
  const entries = captureMenuItems();
  host.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
  expect(entries.map((item) => item.title)).toContain('Reset font size');
  toolbar.destroy();
  host.remove();
});
