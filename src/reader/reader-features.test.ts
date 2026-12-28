import { expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import type { DocumentSession, DocumentViewport } from '../document-core/document.js';
import { readerFeatures } from './reader-features.js';
import { ReaderShell } from './reader-shell.js';

it('keeps pages, zoom and layout actions on image-only sessions, and mirrors only physical arrows', () => {
  const viewport: DocumentViewport = {
    pageCount: 4,
    goTo: vi.fn(),
    focus: vi.fn(),
    destroy: vi.fn(),
    onEvent: vi.fn(),
    mount: vi.fn(),
    setLayout: vi.fn(),
    setScale: vi.fn(),
    stepScale: vi.fn(),
  };
  const session: DocumentSession = {
    readingDirection: 'rtl',
    capabilities: new Set([
      'page-navigation',
      'page-layout',
      'page-previews',
      'zoom',
      'position-write',
    ]),
    descriptor: { pageCount: 4, path: 'test', name: 'test', fingerprint: 'test' },
    getOutline: vi.fn(),
    renderPagePreview: vi.fn(),
    createViewport: async () => viewport,
    close: vi.fn(),
  };
  const features = readerFeatures(session, viewport, false);
  expect(features.tabs).toEqual(['previews']);
  expect(features).toMatchObject({
    zoom: true,
    layout: true,
    annotationTools: false,
    appearance: false,
    writable: false,
  });
  const host = document.body.createDiv();
  const send = vi.fn();
  const shell = new ReaderShell(host, send);
  shell.configureSurface(features, undefined);
  shell.toolbar.setPageCount(4);
  shell.toolbar.setCurrentPage(1);
  const surface = shell.documentHost.createDiv({ attr: { 'data-document-viewport': '' } });
  surface.tabIndex = 0;
  surface.focus();
  for (const key of ['1', '2', 'f', 'z'])
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, ctrlKey: key === 'f' || key === 'z' }),
    );
  expect(send).not.toHaveBeenCalled();
  for (const key of ['ArrowRight', 'ArrowLeft', '='])
    surface.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  shell.root.querySelector<HTMLButtonElement>('[data-control=next-page]')?.click();
  expect(send.mock.calls).toEqual([
    [{ type: 'previous-page' }],
    [{ type: 'next-page' }],
    [{ type: 'zoom-step', direction: 1 }],
    [{ type: 'next-page' }],
  ]);
  shell.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
  vi.spyOn(shell.documentHost, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 400, 600),
  );
  for (const clientX of [12, 389]) {
    for (const event of ['pointerdown', 'pointerup'])
      surface.dispatchEvent(
        Object.assign(new Event(event, { bubbles: true, cancelable: true }), {
          isPrimary: true,
          pointerType: 'touch',
          pointerId: 1,
          button: 0,
          clientX,
          clientY: 120,
        }),
      );
  }
  expect(send.mock.calls.slice(-2)).toEqual([[{ type: 'next-page' }], [{ type: 'previous-page' }]]);
  const entries = captureMenuItems();
  shell.root.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
  expect(
    entries
      .filter((entry) => !entry.disabled && entry.section === 'abyss-documents-layout')
      .map((entry) => entry.title),
  ).toEqual(['Single page', 'Two pages', 'Page by page', 'Continuous scrolling']);
  expect(
    entries.every((entry) =>
      ['abyss-documents-layout', 'abyss-documents-zoom'].includes(entry.section ?? ''),
    ),
  ).toBe(true);
  shell.destroy();
  host.remove();
});
