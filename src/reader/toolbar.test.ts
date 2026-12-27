import { Menu } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { ReaderLayout } from '../document-core/reading.js';
import { AnnotationToolbar } from './annotation-toolbar.js';
import { ReaderToolbar, type ReaderToolbarIntent } from './toolbar.js';

import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
function fixture() {
  const host = createDiv();
  const intents: ReaderToolbarIntent[] = [];
  const onIntent = vi.fn((intent: ReaderToolbarIntent) => {
    intents.push(intent);
  });
  const toolbar = new ReaderToolbar(host, onIntent);
  return { host, intents, onIntent, toolbar };
}

function setToolbarWidth(host: HTMLElement, width: number): void {
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
    bottom: 44,
    height: 44,
    left: 0,
    right: width,
    top: 0,
    width,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

function captureMenuHide(): { hide: () => void } {
  const onHide = vi.spyOn(Menu.prototype, 'onHide');
  return {
    hide: () => {
      const callback = onHide.mock.lastCall?.[0];
      if (callback === undefined) throw new Error('Expected an open menu.');
      callback();
    },
  };
}

async function nextAnimationFrame(owner: Window): Promise<void> {
  await new Promise<void>((resolve) => {
    owner.requestAnimationFrame(() => {
      resolve();
    });
  });
}

describe('ReaderToolbar', () => {
  it('places image inversion outside the theme choices with a visible toggle state', () => {
    const items = captureMenuItems();
    const { host, toolbar, intents } = fixture();
    toolbar.imagesInverted = false;
    host.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    const action = items.find((item) => item.title === 'Invert images');
    expect(action?.section).toBe('abyss-documents-images');
    expect(action?.checked).toBe(false);
    action?.click();
    expect(intents).toEqual([{ type: 'toggle-image-inversion' }]);
    toolbar.destroy();
  });
  it('keeps only available items in More when the adapter only supports appearance', () => {
    const entries = captureMenuItems();
    const { host, toolbar } = fixture();
    const features = {
      ...toolbar.features,
      tabs: [],
      writable: false,
      layout: false,
      pages: false,
      annotationTools: false,
      exportAnnotations: false,
      zoom: false,
    };
    toolbar.setFeatures(features);
    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    expect(entries.map((entry) => entry.title)).toContain('Appearance');
    expect(entries.map((entry) => entry.title)).not.toContain('Fit options…');
    expect(entries.map((entry) => entry.title)).not.toContain('Layout');
    toolbar.setFeatures({ ...features, appearance: false });
    expect(host.hidden).toBe(true);
    toolbar.destroy();
  });

  it.each([
    ['page-fit', 'Fit page'],
    ['page-height', 'Fit height'],
  ] as const)('reports the current preset %s under Zoom', (scale, label) => {
    const entries = captureMenuItems();
    const { host, toolbar } = fixture();
    setToolbarWidth(host, 340);
    toolbar.setScale(scale);
    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    expect(entries.map((entry) => entry.title)).toContain(`Zoom · ${label}`);
    toolbar.destroy();
  });

  it('keeps the More trigger reachable when the menu must extend above it', () => {
    captureMenuItems();
    const position = vi.spyOn(Menu.prototype, 'showAtPosition').mockReturnThis();
    const { host, toolbar } = fixture();
    const more = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (more === null) throw new Error('Missing More button');
    vi.spyOn(more, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(800, more.win.innerHeight - 80, 32, 32),
    );
    more.click();
    expect(position).toHaveBeenCalledWith(
      expect.objectContaining({ left: true, overlap: false }),
      more.doc,
    );
    toolbar.destroy();
  });

  it('reserves the trigger column for extra zoom commands in a split pane', () => {
    captureMenuItems();
    const position = vi.spyOn(Menu.prototype, 'showAtPosition').mockReturnThis();
    const { host, toolbar } = fixture();
    setToolbarWidth(host, 680);
    const more = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (more === null) throw new Error('Missing More button');
    vi.spyOn(more, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(800, more.win.innerHeight - 644, 32, 32),
    );
    more.click();
    expect(position).toHaveBeenCalledWith(
      expect.objectContaining({ left: true, overlap: false }),
      more.doc,
    );
    toolbar.destroy();
  });

  it('styles only the mobile sheet opened by the reader', () => {
    captureMenuItems();
    const { host, toolbar } = fixture();
    const other = document.body.createDiv({ cls: 'menu mod-sheet' });
    const sheet = document.createElement('div');
    sheet.className = 'menu mod-sheet';
    vi.spyOn(Menu.prototype, 'showAtPosition').mockImplementation(function (this: Menu) {
      document.body.append(sheet);
      return this;
    });
    try {
      host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
      expect(sheet.classList.contains('abyss-documents')).toBe(true);
      expect(sheet.classList.contains('abyss-reader-menu')).toBe(true);
      expect(other.classList.contains('abyss-documents')).toBe(false);
      expect(other.classList.contains('abyss-reader-menu')).toBe(false);
    } finally {
      toolbar.destroy();
      sheet.remove();
      other.remove();
    }
  });

  it('aligns More to its right edge without forwarding to other menus', () => {
    const entries = captureMenuItems();
    const position = vi.spyOn(Menu.prototype, 'showAtPosition').mockReturnThis();
    const { host, toolbar } = fixture();
    const annotations = new AnnotationToolbar(
      toolbar.annotationHost,
      [{ name: 'Red', meaning: '', color: '#ff6666' }],
      vi.fn(),
    );
    toolbar.attachAnnotations(annotations);
    annotations.setTool('ink');
    setToolbarWidth(host, 900);
    const more = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (more === null) throw new Error('Missing More button');
    vi.spyOn(more, 'getBoundingClientRect').mockReturnValue(new DOMRect(800, 10, 32, 32));
    more.click();
    expect(position).toHaveBeenCalledWith(
      { x: 800, y: 42, width: 32, overlap: true, left: true },
      more.doc,
    );
    expect(entries.map((item) => item.title)).not.toContain('Fit options…');
    expect(entries.map((item) => item.title)).not.toContain('Ink colors…');
    annotations.destroy();
    toolbar.destroy();
  });
  it.each(['fit', 'highlight'] as const)(
    'closes %s from its trigger when the native menu scope consumes Enter',
    (control) => {
      const consumeNativeEnter = (event: KeyboardEvent): void => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
      };
      window.addEventListener('keydown', consumeNativeEnter, true);
      const { host, toolbar } = fixture();
      document.body.append(host);
      const annotations = new AnnotationToolbar(toolbar.annotationHost, [], vi.fn());
      const trigger = host.querySelector<HTMLButtonElement>(
        `[data-control="${control}"],[data-annotation-tool="${control}"]`,
      );
      if (trigger === null) throw new Error('Expected a menu trigger.');
      const outside = host.createEl('button');
      try {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
        outside.dispatchEvent(
          new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', cancelable: true }),
        );
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', cancelable: true }),
        );
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
      } finally {
        window.removeEventListener('keydown', consumeNativeEnter, true);
        annotations.destroy();
        toolbar.destroy();
        host.remove();
      }
    },
  );
  it('replaces the full page number on tap and returns to reading on mobile Enter', () => {
    const { host, toolbar, onIntent } = fixture();
    toolbar.setPageCount(700);
    const field = host.querySelector<HTMLInputElement>('[data-control="page-field"]');
    if (field === null) throw new Error('Missing page field');
    document.body.addClass('is-mobile');
    document.body.append(host);
    try {
      const select = vi.spyOn(field, 'select');
      field.focus();
      field.click();
      expect(select).toHaveBeenCalled();
      field.value = '42';
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(onIntent).toHaveBeenCalledWith({ type: 'go-to-page', pageIndex: 41 });
      expect(document.activeElement).not.toBe(field);
      expect(field.value).toBe('42');
    } finally {
      toolbar.destroy();
      host.remove();
      document.body.removeClass('is-mobile');
    }
  });

  it('clamps an entered page and navigates on Enter', () => {
    const { host, onIntent, toolbar } = fixture();
    toolbar.setPageCount(702);
    const pageInput = host.querySelector<HTMLInputElement>('[data-control="page-field"]');
    if (pageInput === null) throw new Error('Expected the page field.');

    pageInput.value = '900';
    const OwnerKeyboardEvent = (pageInput.win as Window & { KeyboardEvent: typeof KeyboardEvent })
      .KeyboardEvent;
    pageInput.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'Enter' }));

    expect(onIntent).toHaveBeenCalledWith({ type: 'go-to-page', pageIndex: 701 });
    expect(pageInput.value).toBe('702');
  });

  it('restores the current page instead of navigating for invalid input', () => {
    const { host, onIntent, toolbar } = fixture();
    toolbar.setPageCount(702);
    toolbar.setCurrentPage(19);
    const pageInput = host.querySelector<HTMLInputElement>('[data-control="page-field"]');
    if (pageInput === null) throw new Error('Expected the page field.');

    pageInput.value = '7.5';
    const OwnerKeyboardEvent = (pageInput.win as Window & { KeyboardEvent: typeof KeyboardEvent })
      .KeyboardEvent;
    pageInput.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'Enter' }));

    expect(onIntent).not.toHaveBeenCalled();
    expect(pageInput.value).toBe('20');

    pageInput.value = '999999999999999999999999';
    pageInput.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'Enter' }));
    expect(onIntent).not.toHaveBeenCalled();
    expect(pageInput.value).toBe('20');

    pageInput.value = '30';
    pageInput.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'Escape' }));
    expect(pageInput.value).toBe('20');
  });

  it('restores the current page when an invalid edit loses focus', () => {
    const { host, onIntent, toolbar } = fixture();
    toolbar.setPageCount(12);
    toolbar.setCurrentPage(4);
    const pageInput = host.querySelector<HTMLInputElement>('[data-control="page-field"]');
    if (pageInput === null) throw new Error('Expected the page field.');

    pageInput.value = 'not a page';
    pageInput.dispatchEvent(new FocusEvent('blur'));

    expect(onIntent).not.toHaveBeenCalled();
    expect(pageInput.value).toBe('5');
  });

  it('emits the Task 7 sidebar placeholder intent without creating a sidebar', () => {
    const { host, intents } = fixture();
    const sidebar = host.querySelector<HTMLButtonElement>('[data-control="sidebar"]');
    if (sidebar === null) throw new Error('Expected the sidebar toggle.');

    sidebar.click();

    expect(intents).toEqual([{ type: 'toggle-sidebar' }]);
    expect(host.querySelector('[data-region="sidebar"]')).toBeNull();
  });

  it('disables page navigation for a non-finite page count', () => {
    const { host, toolbar } = fixture();

    toolbar.setPageCount(Number.NaN);

    expect(host.querySelector<HTMLInputElement>('[data-control="page-field"]')?.disabled).toBe(
      true,
    );
    expect(host.querySelector('[data-control="page-total"]')?.textContent).toBe('/ 0');
  });

  it('shows only the priority toolbar actions', () => {
    const { host, toolbar } = fixture();
    toolbar.setPageCount(702);

    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-toolbar-control]'));
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining([
        'Toggle sidebar',
        'Previous page',
        'Next page',
        'Zoom out',
        'Fit width',
        'Zoom in',
        'More options',
      ]),
    );
    expect(buttons.every((button) => button.textContent.trim() === '')).toBe(true);
    expect(host.querySelector('[data-control="selection"]')).toBeNull();
    expect(host.querySelector('[data-control="layout"]')).toBeNull();
    expect(host.querySelector('[data-control="profile"]')).toBeNull();
    expect(host.querySelector('[data-control="zoom-level"]')).toBeNull();
    expect(host.querySelector('[data-control="overflow"]')).not.toBeNull();
    expect(host.querySelector('[data-control="sidebar"]')?.getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(host.querySelector('[data-control="page-total"]')?.textContent).toBe('/ 702');
  });

  it.each([390, 480, 768, 1024])(
    'keeps page navigation in the center zone and toolbar controls in tab order at %ipx',
    (width) => {
      const { host, toolbar } = fixture();
      setToolbarWidth(host, width);
      toolbar.setPageCount(702);
      toolbar.setCurrentPage(99);
      const zones = Array.from(host.querySelectorAll<HTMLElement>('[data-toolbar-zone]'));
      const controlsByZone: Record<string, string[]> = {};
      for (const zone of zones) {
        const name = zone.dataset['toolbarZone'];
        if (name === undefined) throw new Error('Expected a named toolbar zone.');
        controlsByZone[name] = Array.from(
          zone.querySelectorAll<HTMLElement>('[data-control]'),
          (control) => control.dataset['control'] ?? '',
        );
      }
      const tabOrder = Array.from(
        host.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'),
      ).map((control) => control.dataset['control']);

      expect(zones.map((zone) => zone.dataset['toolbarZone'])).toEqual(['left', 'center', 'right']);
      expect(controlsByZone).toEqual({
        center: ['previous-page', 'page-field', 'page-total', 'next-page'],
        left: ['sidebar', 'zoom-out', 'fit', 'zoom-in'],
        right: ['overflow'],
      });
      expect(tabOrder).toEqual([
        'sidebar',
        'zoom-out',
        'fit',
        'zoom-in',
        'previous-page',
        'page-field',
        'next-page',
        'overflow',
      ]);
    },
  );

  it('reuses the selected fit preset with a single button', () => {
    const entries = captureMenuItems();
    const { host, intents } = fixture();
    const fit = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
    expect(host.querySelector('[data-control="fit-menu"]')).toBeNull();
    expect(fit?.getAttribute('aria-haspopup')).toBe('menu');
    fit?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    entries[1]?.click();
    fit?.click();
    expect(intents[intents.length - 1]).toEqual({ type: 'set-scale', scale: 'page-fit' });
  });

  it('closes the active Fit menu when its shortcut is used again', () => {
    const entries = captureMenuItems();
    const close = vi.spyOn(Menu.prototype, 'hide');
    const { host, toolbar } = fixture();
    const trigger = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
    if (trigger === null) throw new Error('Expected Fit options.');

    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));

    expect(close).toHaveBeenCalledOnce();
    expect(entries.map(({ title }) => title)).toEqual(['Fit width', 'Fit page', 'Fit height']);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    toolbar.destroy();
  });

  it('opens Fit by pointer keyboard touch and context routes', () => {
    const entries = captureMenuItems();
    const { host, intents } = fixture();
    const controls = Array.from(host.querySelectorAll<HTMLElement>('[data-control]'));
    const minus = host.querySelector<HTMLButtonElement>('[data-control="zoom-out"]');
    const fit = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
    const plus = host.querySelector<HTMLButtonElement>('[data-control="zoom-in"]');
    const fitMenu = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
    if (minus === null || fit === null || plus === null || fitMenu === null)
      throw new Error('Expected direct zoom controls.');
    const OwnerKeyboardEvent = (fit.win as Window & { KeyboardEvent: typeof KeyboardEvent })
      .KeyboardEvent;
    const OwnerMouseEvent = (fit.win as Window & { MouseEvent: typeof MouseEvent }).MouseEvent;

    expect(controls.indexOf(minus)).toBeLessThan(controls.indexOf(fit));
    expect(controls.indexOf(fit)).toBeLessThan(controls.indexOf(plus));
    expect(fit.getAttribute('aria-haspopup')).toBe('menu');
    expect(fitMenu.getAttribute('aria-haspopup')).toBe('menu');
    minus.click();
    fit.click();
    plus.click();
    fit.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowDown' }));
    fit.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'F10', shiftKey: true }));
    fit.dispatchEvent(new OwnerMouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    fit.dispatchEvent(new OwnerMouseEvent('click', { bubbles: true, button: 2 }));
    fitMenu.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowDown' }));
    fitMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));

    expect(intents.slice(0, 3)).toEqual([
      { type: 'zoom-step', direction: -1 },
      { type: 'set-scale', scale: 'page-width' },
      { type: 'zoom-step', direction: 1 },
    ]);
    expect(intents).toHaveLength(3);
    expect(entries.map((entry) => entry.title)).toEqual([
      'Fit width',
      'Fit page',
      'Fit height',
      'Fit width',
      'Fit page',
      'Fit height',
      'Fit width',
      'Fit page',
      'Fit height',
    ]);
    expect(entries.every((entry) => entry.checked !== null)).toBe(true);
  });

  it('opens Fit on a cancellable long press without firing its primary action', () => {
    vi.useFakeTimers();
    try {
      const entries = captureMenuItems();
      const { host, intents, toolbar } = fixture();
      const bubbledClicks = vi.fn();
      host.addEventListener('click', bubbledClicks);
      const fit = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
      if (fit === null) throw new Error('Expected Fit.');
      const capturedPointers = new Set<number>();
      Object.assign(fit, {
        hasPointerCapture: (pointerId: number) => capturedPointers.has(pointerId),
        releasePointerCapture: (pointerId: number) => capturedPointers.delete(pointerId),
        setPointerCapture: (pointerId: number) => capturedPointers.add(pointerId),
      });
      const OwnerPointerEvent = (fit.win as Window & { PointerEvent: typeof PointerEvent })
        .PointerEvent;
      const OwnerMouseEvent = (fit.win as Window & { MouseEvent: typeof MouseEvent }).MouseEvent;
      const pointer = (type: string, x: number) =>
        new OwnerPointerEvent(type, {
          bubbles: true,
          button: 0,
          clientX: x,
          clientY: 10,
          isPrimary: true,
          pointerId: 7,
          pointerType: 'touch',
        });

      fit.dispatchEvent(pointer('pointerdown', 10));
      fit.dispatchEvent(pointer('pointermove', 30));
      vi.advanceTimersByTime(600);
      expect(entries).toHaveLength(0);

      fit.dispatchEvent(pointer('pointerdown', 10));
      vi.advanceTimersByTime(1_600);
      expect(entries.map(({ title }) => title)).toEqual(['Fit width', 'Fit page', 'Fit height']);
      fit.dispatchEvent(pointer('pointerup', 10));
      fit.dispatchEvent(new OwnerMouseEvent('click', { bubbles: true, detail: 1 }));
      expect(intents).toEqual([]);
      expect(bubbledClicks).not.toHaveBeenCalled();

      fit.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }),
      );

      fit.dispatchEvent(pointer('pointerdown', 10));
      vi.advanceTimersByTime(500);
      fit.dispatchEvent(pointer('pointerup', 10));
      vi.advanceTimersByTime(1_001);
      fit.dispatchEvent(new OwnerMouseEvent('click', { bubbles: true, detail: 1 }));
      expect(intents).toEqual([{ type: 'set-scale', scale: 'page-width' }]);
      expect(bubbledClicks).toHaveBeenCalledTimes(1);

      fit.dispatchEvent(pointer('pointerdown', 10));
      fit.dispatchEvent(pointer('pointercancel', 10));
      vi.advanceTimersByTime(600);
      expect(entries).toHaveLength(6);

      fit.dispatchEvent(pointer('pointerdown', 10));
      toolbar.destroy();
      vi.advanceTimersByTime(600);
      expect(entries).toHaveLength(6);
      expect(capturedPointers.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores mouse, secondary, and mismatched long-press lifecycle events', () => {
    vi.useFakeTimers();
    try {
      const entries = captureMenuItems();
      const { host, toolbar } = fixture();
      const fit = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
      if (fit === null) throw new Error('Expected Fit.');
      const OwnerPointerEvent = (fit.win as Window & { PointerEvent: typeof PointerEvent })
        .PointerEvent;
      const pointer = (type: string, pointerId: number, pointerType: string, button = 0) =>
        new OwnerPointerEvent(type, {
          bubbles: true,
          button,
          clientX: 10,
          clientY: 10,
          isPrimary: true,
          pointerId,
          pointerType,
        });

      fit.dispatchEvent(pointer('pointerdown', 1, 'mouse'));
      fit.dispatchEvent(pointer('pointerdown', 2, 'touch', 1));
      fit.dispatchEvent(pointer('pointerdown', 3, 'touch'));
      fit.dispatchEvent(pointer('pointermove', 4, 'touch'));
      fit.dispatchEvent(pointer('pointerup', 4, 'touch'));
      fit.dispatchEvent(pointer('pointercancel', 4, 'touch'));
      fit.dispatchEvent(pointer('pointerup', 3, 'touch'));
      vi.advanceTimersByTime(600);

      expect(entries).toHaveLength(0);
      toolbar.destroy();
      toolbar.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a new mouse gesture immediately after a pen hold without a synthetic click', () => {
    vi.useFakeTimers();
    const { host, toolbar } = fixture();
    try {
      const fit = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
      if (fit === null) throw new Error('Expected Fit.');
      const pointer = (type: string, pointerType: string, button: number) =>
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 7,
          pointerType,
          button,
        });
      fit.dispatchEvent(pointer('pointerdown', 'pen', 0));
      vi.advanceTimersByTime(550);
      fit.dispatchEvent(pointer('pointerup', 'pen', 0));
      expect(fit.getAttribute('aria-expanded')).toBe('true');
      fit.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
      expect(fit.getAttribute('aria-expanded')).toBe('false');
      fit.dispatchEvent(pointer('pointerdown', 'mouse', 2));
      fit.dispatchEvent(pointer('contextmenu', 'mouse', 2));
      expect(fit.getAttribute('aria-expanded')).toBe('true');
    } finally {
      toolbar.destroy();
      vi.useRealTimers();
    }
  });

  it('coalesces touch contextmenu before and after the Fit long-press threshold', () => {
    vi.useFakeTimers();
    try {
      const entries = captureMenuItems();
      const { host, intents, toolbar } = fixture();
      const bubbledContexts = vi.fn();
      host.addEventListener('contextmenu', bubbledContexts);
      const fit = host.querySelector<HTMLButtonElement>('[data-control="fit"]');
      if (fit === null) throw new Error('Expected Fit.');
      const OwnerPointerEvent = (fit.win as Window & { PointerEvent: typeof PointerEvent })
        .PointerEvent;
      const OwnerMouseEvent = (fit.win as Window & { MouseEvent: typeof MouseEvent }).MouseEvent;
      const pointer = (type: string, pointerId: number) =>
        new OwnerPointerEvent(type, {
          bubbles: true,
          button: 0,
          clientX: 10,
          clientY: 10,
          isPrimary: true,
          pointerId,
          pointerType: 'touch',
        });
      const contextmenu = () =>
        new OwnerMouseEvent('contextmenu', { bubbles: true, cancelable: true });
      const click = () => new OwnerMouseEvent('click', { bubbles: true, detail: 1 });

      fit.dispatchEvent(pointer('pointerdown', 21));
      vi.advanceTimersByTime(200);
      fit.dispatchEvent(contextmenu());
      expect(entries).toHaveLength(3);
      expect(bubbledContexts).not.toHaveBeenCalled();
      vi.advanceTimersByTime(600);
      expect(entries).toHaveLength(3);
      fit.dispatchEvent(pointer('pointerup', 21));
      fit.dispatchEvent(click());
      expect(intents).toEqual([]);

      fit.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }),
      );

      fit.dispatchEvent(pointer('pointerdown', 22));
      vi.advanceTimersByTime(500);
      expect(entries).toHaveLength(6);
      fit.dispatchEvent(contextmenu());
      expect(entries).toHaveLength(6);
      expect(bubbledContexts).not.toHaveBeenCalled();
      fit.dispatchEvent(pointer('pointerup', 22));
      fit.dispatchEvent(click());
      expect(intents).toEqual([]);

      toolbar.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers independent page-count and continuous-scrolling layout choices', () => {
    const entries = captureMenuItems();
    const { host, intents, toolbar } = fixture();
    const layout: ReaderLayout = { pages: 'facing', scrolling: 'page-by-page' };
    toolbar.setLayout(layout);
    const button = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (button === null) throw new Error('Expected More options.');

    button.click();

    const layouts = entries.filter(
      (entry) => entry.section === 'abyss-documents-layout' && !entry.disabled,
    );
    expect(layouts.map((entry) => entry.title)).toEqual([
      'Single page',
      'Two pages',
      'Page by page',
      'Continuous scrolling',
    ]);
    expect(layouts.every((entry) => entry.icon === null)).toBe(true);
    expect(layouts.every((entry) => entry.section === 'abyss-documents-layout')).toBe(true);
    expect(entries.find((entry) => entry.title === 'Layout')?.section).toBe(
      'abyss-documents-layout',
    );
    expect(layouts.map(({ checked }) => checked)).toEqual([false, true, true, false]);
    expect(layouts.map((item) => item.preview?.getAttribute('data-preview'))).toEqual([
      'single',
      'facing',
      'page-by-page',
      'continuous',
    ]);

    layouts.find((entry) => entry.title === 'Single page')?.click();
    layouts.find((entry) => entry.title === 'Two pages')?.click();
    layouts.find((entry) => entry.title === 'Continuous scrolling')?.click();
    expect(intents).toEqual([
      {
        type: 'set-layout',
        layout: { pages: 'single', scrolling: 'page-by-page' },
      },
      {
        type: 'set-layout',
        layout: { pages: 'facing', scrolling: 'page-by-page' },
      },
      {
        type: 'set-layout',
        layout: { pages: 'facing', scrolling: 'continuous' },
      },
    ]);
  });

  it('defaults Layout to Single page with Continuous scrolling', () => {
    const entries = captureMenuItems();
    const { host } = fixture();

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();

    expect(
      entries
        .filter((entry) => entry.section === 'abyss-documents-layout' && !entry.disabled)
        .map(({ checked, title }) => ({ checked, title })),
    ).toEqual([
      { checked: true, title: 'Single page' },
      { checked: false, title: 'Two pages' },
      { checked: false, title: 'Page by page' },
      { checked: true, title: 'Continuous scrolling' },
    ]);
  });

  it.each([5, 6])('disables turns at both spread boundaries for %i pages', (count) => {
    const { toolbar, host } = fixture();
    toolbar.setPageCount(count);
    toolbar.setCurrentPage(1);
    const previous = host.querySelector<HTMLButtonElement>('[data-control="previous-page"]');
    const next = host.querySelector<HTMLButtonElement>('[data-control="next-page"]');
    expect(previous?.disabled).toBe(false);
    toolbar.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    expect(previous?.disabled).toBe(true);
    toolbar.setCurrentPage(4);
    expect(next?.disabled).toBe(true);
    toolbar.setLayout({ pages: 'single', scrolling: 'page-by-page' });
    expect(next?.disabled).toBe(count === 5);
  });

  it('preserves scrolling when choosing a page count', () => {
    const entries = captureMenuItems();
    const { host, intents, toolbar } = fixture();
    toolbar.setLayout({ pages: 'facing', scrolling: 'continuous' });

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    entries.find(({ title }) => title === 'Single page')?.click();

    expect(intents).toEqual([
      {
        type: 'set-layout',
        layout: { pages: 'single', scrolling: 'continuous' },
      },
    ]);
  });

  it('emits navigation intents and disables unavailable page steps', () => {
    const { host, intents, toolbar } = fixture();
    toolbar.setPageCount(3);
    const previous = host.querySelector<HTMLButtonElement>('[data-control="previous-page"]');
    const next = host.querySelector<HTMLButtonElement>('[data-control="next-page"]');
    if (previous === null || next === null) throw new Error('Expected page navigation buttons.');

    expect(previous.disabled).toBe(true);
    next.click();
    toolbar.setCurrentPage(1);
    expect(previous.disabled).toBe(false);
    previous.click();

    expect(intents).toEqual([{ type: 'next-page' }, { type: 'previous-page' }]);
  });

  it('restores focus after settings without taking it from another control', () => {
    const { host, toolbar } = fixture();
    host.doc.body.append(host);
    const button = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    toolbar.restoreOptionsFocus();
    expect(host.doc.activeElement).toBe(button);
    toolbar.sidebarButton.focus();
    toolbar.restoreOptionsFocus();
    expect(host.doc.activeElement).toBe(toolbar.sidebarButton);
    toolbar.destroy();
    host.remove();
  });

  it.each([390, 1024])(
    'lets a writable reader customize its tools directly in More at %i px',
    (width) => {
      const entries = captureMenuItems();
      const { host, toolbar, intents } = fixture();
      setToolbarWidth(host, width);
      toolbar.setPreferences({ background: '#ffffff', foreground: '#000000' }, []);
      host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
      expect(entries[0]?.title).toBe(width === 390 ? 'Zoom · Fit width' : 'Customize tools…');
      entries.find(({ title }) => title === 'Customize tools…')?.click();
      expect(intents).toEqual([{ type: 'edit-preferences', section: 'tools' }]);
      toolbar.destroy();
    },
  );

  it.each([true, false])('routes OCR only when available (%s)', (ocr) => {
    const entries = captureMenuItems();
    const { host, toolbar, intents } = fixture();
    toolbar.setFeatures({ ...toolbar.features, ocr });
    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    entries.find((item) => item.title === 'OCR…')?.click();
    expect(intents).toEqual(ocr ? [{ type: 'ocr' }] : []);
    toolbar.destroy();
  });

  it('omits customization for a read-only document', () => {
    const entries = captureMenuItems();
    const { host, toolbar } = fixture();
    toolbar.setPreferences({ background: '#ffffff', foreground: '#000000' }, []);
    toolbar.setFeatures({ ...toolbar.features, writable: false });
    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    expect(entries.map(({ title }) => title)).not.toContain('Customize tools…');
    toolbar.destroy();
  });

  it('shows reading samples with the actual colors and routes editor actions only when available', () => {
    const entries = captureMenuItems();
    const { host, toolbar, intents } = fixture();
    toolbar.setPreferences({ background: '#123456', foreground: '#eeddff' }, [
      { color: '#ff0112', name: 'Action', meaning: 'Check' },
    ]);
    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    const custom = entries.find((item) => item.title === 'Custom…');
    expect(custom?.preview?.getAttribute('style')).toContain('#123456');
    expect(
      entries.find((item) => item.title === 'Sepia')?.preview?.getAttribute('style'),
    ).toContain('#f4ecd8');
    custom?.click();
    entries.find((item) => item.title === 'Annotation colors…')?.click();
    entries.find((item) => item.title === 'Annotation format…')?.click();
    expect(intents).toEqual([
      { type: 'edit-preferences', section: 'custom' },
      { type: 'edit-preferences', section: 'palette' },
      { type: 'edit-preferences', section: 'annotationFormat' },
    ]);
    toolbar.destroy();
  });

  it('moves Layout appearance and Export into More', () => {
    const entries = captureMenuItems();
    const setUseNativeMenu = vi.spyOn(Menu.prototype, 'setUseNativeMenu');
    const { host, intents } = fixture();
    const profile = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (profile === null) throw new Error('Expected More options.');

    profile.click();
    expect(entries.map((entry) => entry.title)).toContain('Layout');
    expect(entries.map((entry) => entry.title)).toContain('Appearance');
    expect(entries.map((entry) => entry.title)).toContain('Export annotations…');
    expect(entries.map((entry) => entry.title)).toContain('Follow Obsidian');
    expect(entries.map((entry) => entry.title)).not.toContain('Auto');
    expect(entries.find(({ title }) => title === 'Appearance')?.section).toBe(
      'abyss-documents-appearance',
    );
    expect(
      entries
        .filter(({ title }) =>
          ['Default', 'Follow Obsidian', 'Light', 'Sepia', 'Dark', 'Custom'].includes(title),
        )
        .map(({ section, title }) => ({ section, title })),
    ).toEqual(
      ['Default', 'Follow Obsidian', 'Light', 'Sepia', 'Dark', 'Custom'].map((title) => ({
        section: 'abyss-documents-appearance',
        title,
      })),
    );
    expect(entries.find(({ title }) => title === 'Export annotations…')?.section).toBe(
      'abyss-documents-actions',
    );
    entries.find((entry) => entry.title === 'Dark')?.click();
    expect(entries.find((entry) => entry.title === 'Default')?.checked).toBe(true);
    expect(entries.find((entry) => entry.title === 'Follow Obsidian')?.checked).toBe(false);

    expect(setUseNativeMenu).toHaveBeenCalledTimes(1);
    expect(setUseNativeMenu).toHaveBeenNthCalledWith(1, false);
    expect(intents).toEqual([{ type: 'set-profile', profile: 'dark' }]);
  });

  it('starts compact More with zoom and every Fit action before annotation tools', () => {
    const entries = captureMenuItems();
    const { host, intents, toolbar } = fixture();
    setToolbarWidth(host, 420);
    toolbar.setScale(1.25);
    const annotations = new AnnotationToolbar(toolbar.annotationHost, [], vi.fn());
    toolbar.attachAnnotations(annotations);
    const overflow = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (overflow === null) throw new Error('Expected More options.');

    overflow.click();

    expect(entries.slice(0, 8).every(({ section }) => section === 'abyss-documents-zoom')).toBe(
      true,
    );
    expect(entries.slice(0, 9).map(({ title }) => title)).toEqual([
      'Zoom · 125%',
      'Zoom out',
      'Reset zoom',
      'Zoom in',
      'Fit',
      'Fit width',
      'Fit page',
      'Fit height',
      'Tools',
    ]);
    entries.find(({ title }) => title === 'Zoom out')?.click();
    entries.find(({ title }) => title === 'Reset zoom')?.click();
    entries.find(({ title }) => title === 'Zoom in')?.click();
    entries.find(({ title }) => title === 'Fit height')?.click();
    expect(intents).toEqual([
      { type: 'zoom-step', direction: -1 },
      { type: 'set-scale', scale: 1 },
      { type: 'zoom-step', direction: 1 },
      { type: 'set-scale', scale: 'page-height' },
    ]);
    annotations.destroy();
    toolbar.destroy();
  });

  it('keeps page navigation direct without duplicating it in More at phone width', () => {
    const entries = captureMenuItems();
    const { host, toolbar } = fixture();
    setToolbarWidth(host, 390);
    toolbar.setPageCount(3);
    toolbar.setCurrentPage(1);

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();

    expect(entries.map(({ title }) => title)).not.toContain('Previous page');
    expect(entries.map(({ title }) => title)).not.toContain('Next page');
    expect(host.querySelector('[data-control="previous-page"]')).not.toBeNull();
    expect(host.querySelector('[data-control="next-page"]')).not.toBeNull();
  });

  it('moves only inactive annotation tools into More at phone width', () => {
    const entries = captureMenuItems();
    const { host, toolbar } = fixture();
    setToolbarWidth(host, 390);
    const onAnnotationIntent = vi.fn();
    const annotations = new AnnotationToolbar(
      toolbar.annotationHost,
      [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      onAnnotationIntent,
    );
    toolbar.attachAnnotations(annotations);
    annotations.setTool('ink');

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();

    const toolItems = entries.filter(
      ({ disabled, section }) => section === 'abyss-documents-tools' && !disabled,
    );
    expect(toolItems.map(({ title }) => title)).toEqual(['Sticky Highlight', 'Text', 'Area']);
    toolItems[0]?.click();
    expect(onAnnotationIntent).toHaveBeenCalledWith({
      type: 'set-annotation-tool',
      tool: 'highlight',
      color: '#ffd400',
    });

    annotations.destroy();
    toolbar.destroy();
  });

  it('keeps default Select visible without representing it as Sticky Highlight in More', () => {
    const entries = captureMenuItems();
    const { host, toolbar } = fixture();
    setToolbarWidth(host, 390);
    const annotations = new AnnotationToolbar(
      toolbar.annotationHost,
      [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      vi.fn(),
    );

    toolbar.attachAnnotations(annotations);
    const select = host.querySelector<HTMLButtonElement>('[data-annotation-tool="select"]');
    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    const toolTitles = entries
      .filter(({ disabled, section }) => section === 'abyss-documents-tools' && !disabled)
      .map(({ title }) => title);

    expect(select?.getAttribute('aria-pressed')).toBe('true');
    expect(toolTitles).not.toContain('Select');
    expect(toolTitles).not.toContain('Sticky Highlight');

    annotations.destroy();
    toolbar.destroy();
  });

  it('does not duplicate zoom and Fit actions in More for a wide reader leaf', () => {
    const entries = captureMenuItems();
    const { host } = fixture();
    setToolbarWidth(host, 900);

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();

    expect(entries.map(({ title }) => title)).not.toContain('Zoom & fit');
    expect(entries.map(({ title }) => title)).not.toContain('Fit height');
  });

  it.each([
    [600, true],
    [601, true],
    [760, true],
    [761, false],
  ] as const)('uses the same compact boundary at %ipx for More', (width, isCompact) => {
    const entries = captureMenuItems();
    const { host } = fixture();
    setToolbarWidth(host, width);

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();

    expect(entries.some(({ title }) => title === 'Zoom · Fit width')).toBe(isCompact);
    expect(entries.some(({ title }) => title === 'Fit height')).toBe(isCompact);
  });

  it('opens More from touch pointer and ArrowDown without duplicate menus', () => {
    const entries = captureMenuItems();
    const { host } = fixture();
    const overflow = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (overflow === null) throw new Error('Expected More options.');
    const OwnerPointerEvent = (overflow.win as Window & { PointerEvent: typeof PointerEvent })
      .PointerEvent;
    const OwnerKeyboardEvent = (overflow.win as Window & { KeyboardEvent: typeof KeyboardEvent })
      .KeyboardEvent;
    const OwnerMouseEvent = (overflow.win as Window & { MouseEvent: typeof MouseEvent }).MouseEvent;

    overflow.dispatchEvent(
      new OwnerPointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }),
    );
    expect(entries.filter(({ title }) => title === 'Layout')).toHaveLength(1);
    overflow.dispatchEvent(new OwnerMouseEvent('click', { bubbles: true, detail: 1 }));
    expect(entries.filter(({ title }) => title === 'Layout')).toHaveLength(1);
    overflow.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(entries.filter(({ title }) => title === 'Layout')).toHaveLength(1);
    expect(overflow.getAttribute('aria-expanded')).toBe('false');
  });

  it('omits OCR when no provider is qualified', () => {
    const entries = captureMenuItems();
    const { host, intents } = fixture();
    const overflow = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (overflow === null) throw new Error('Expected overflow control.');

    overflow.click();
    expect(entries.map(({ title }) => title)).toContain('Export annotations…');
    expect(entries.map(({ title }) => title)).not.toContain('Recognize page');
    expect(entries.map(({ title }) => title)).not.toContain('Recognize document');
    entries.find(({ title }) => title === 'Export annotations…')?.click();
    expect(intents).toContainEqual({ type: 'export-annotations' });
  });

  it('restores focus after nonfocusable dismissal but preserves a newly focused control', async () => {
    const menu = captureMenuHide();
    const { host, toolbar } = fixture();
    document.body.append(host);
    const trigger = host.querySelector<HTMLButtonElement>('[data-control="overflow"]');
    if (trigger === null) throw new Error('Expected More options.');
    const outside = document.body.createEl('button', { text: 'Outside control', type: 'button' });

    trigger.click();
    outside.focus();
    menu.hide();
    await nextAnimationFrame(host.win);
    expect(document.activeElement).toBe(outside);

    trigger.click();
    outside.focus();
    host
      .querySelector<HTMLButtonElement>('[data-control="fit"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    await nextAnimationFrame(host.win);
    expect(document.activeElement).toBe(outside);
    menu.hide();
    await nextAnimationFrame(host.win);

    trigger.click();
    outside.remove();
    trigger.blur();
    menu.hide();
    await nextAnimationFrame(host.win);
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    trigger.remove();
    menu.hide();
    await nextAnimationFrame(host.win);
    expect(document.activeElement).not.toBe(trigger);

    toolbar.destroy();
    host.remove();
  });

  it('leaves native menu layout untouched while a reader menu is open', () => {
    const menu = captureMenuHide();
    const { host, toolbar } = fixture();
    document.body.append(host);

    host.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    expect(host.doc.body.classList.contains('abyss-documents-menu-open')).toBe(false);
    menu.hide();
    expect(host.doc.body.classList.contains('abyss-documents-menu-open')).toBe(false);

    toolbar.destroy();
    host.remove();
  });

  it('removes owned listeners when destroyed', () => {
    const { host, onIntent, toolbar } = fixture();
    const sidebar = host.querySelector<HTMLButtonElement>('[data-control="sidebar"]');
    if (sidebar === null) throw new Error('Expected the sidebar toggle.');

    toolbar.destroy();
    sidebar.click();

    expect(onIntent).not.toHaveBeenCalled();
  });
});

it('labels the page keyboard and avoids submitting a composing value', () => {
  const { host, toolbar } = fixture();
  toolbar.setPageCount(20);
  const field = host.querySelector<HTMLInputElement>('[data-control="page-field"]');
  if (field === null) throw new Error('Missing page field');
  expect(field.getAttribute('enterkeyhint')).toBe('go');
  const enter = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, cancelable: true });
  field.dispatchEvent(enter);
  expect(enter.defaultPrevented).toBe(false);
  toolbar.destroy();
});

it('reserves overflow for controls that collapse at the current width', () => {
  const { toolbar, host } = fixture();
  const overflow = host.querySelector('[data-control="overflow"]');
  const base = { ...toolbar.features, layout: false, appearance: false, exportAnnotations: false };
  toolbar.setFeatures({ ...base, writable: false });
  expect(overflow?.getAttribute('data-overflow')).toBe('zoom');
  toolbar.setFeatures({ ...base, zoom: false });
  expect(overflow?.getAttribute('data-overflow')).toBe('tools');
  toolbar.setFeatures(base);
  expect(overflow?.getAttribute('data-overflow')).toBe('both');
  toolbar.destroy();
});
