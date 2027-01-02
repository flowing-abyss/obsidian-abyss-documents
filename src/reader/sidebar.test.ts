import { Menu } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { ReaderShell, type ReaderShellIntent } from './reader-shell.js';
import { ReaderSidebar, type ReaderSidebarCallbacks } from './sidebar.js';

function callbacks(): ReaderSidebarCallbacks {
  return {
    onAnnotationNavigate: vi.fn(),
    onClose: vi.fn(),
    onOutlineNavigate: vi.fn(),
    onSearchNavigate: vi.fn(),
    onSearchQuery: vi.fn(),
    onTabChange: vi.fn(),
  };
}

function toggleSidebar(shell: ReaderShell, handlers: ReaderSidebarCallbacks): void {
  const sidebar = shell.sidebar;
  if (sidebar?.isOpen === true) {
    shell.closeSidebar();
    return;
  }
  shell.openSidebar(sidebar?.activeTab ?? 'outline', handlers);
}

describe('ReaderSidebar', () => {
  it('focuses the current page and closes with Escape without tabs for previews alone', () => {
    const host = document.body.createDiv();
    const handlers = callbacks();
    const sidebar = new ReaderSidebar(
      host,
      {
        ...handlers,
        previews: { count: 8, navigate: vi.fn(), render: async () => {} },
      },
      { tabs: ['previews'], mobile: true },
    );
    sidebar.previews?.setCurrentPage(2);
    sidebar.open('previews');
    const panel = sidebar.previews?.root;
    expect(
      sidebar.root.querySelector(
        '.abyss-reader-sidebar-header, [role=tablist], [role=tab], [role=tabpanel]',
      ),
    ).toBeNull();
    expect(panel?.getAttribute('role')).toBe('region');
    expect(panel?.getAttribute('aria-label')).toBe('Pages');
    expect(panel?.hasAttribute('aria-labelledby')).toBe(false);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Page 3');
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
    );
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Page 4');
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
    );
    expect(handlers.onClose).toHaveBeenCalledOnce();
    expect(sidebar.isOpen).toBe(false);
    sidebar.open('previews', false);
    expect(sidebar.root.contains(document.activeElement)).toBe(false);
    host.querySelector<HTMLElement>('.abyss-sidebar-dismiss')?.click();
    expect(sidebar.isOpen).toBe(false);
    sidebar.destroy();
    expect(host.querySelector('.abyss-sidebar-dismiss')).toBeNull();
    host.remove();
  });

  it.each([
    ['search', 'Search'],
    ['outline', 'Outline'],
    ['annotations', 'Annotations'],
  ] as const)('opens %s alone without a tab strip and keeps dismissal working', (tab, label) => {
    const host = document.body.createDiv();
    const handlers = callbacks();
    const sidebar = new ReaderSidebar(host, handlers, { tabs: [tab], mobile: true });
    sidebar.open(tab);
    expect(
      sidebar.root.querySelector(
        '.abyss-reader-sidebar-header, [role=tablist], [role=tab], [role=tabpanel]',
      ),
    ).toBeNull();
    const panel = sidebar.root.querySelector('[role=region]');
    expect(panel?.getAttribute('aria-label')).toBe(label);
    expect(panel?.hasAttribute('aria-labelledby')).toBe(false);
    expect(panel?.contains(document.activeElement)).toBe(true);
    if (tab === 'search') expect(document.activeElement).toBe(sidebar.searchPanel?.input);
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
    );
    expect(handlers.onClose).toHaveBeenCalledOnce();
    expect(sidebar.isOpen).toBe(false);
    sidebar.open(tab, false);
    host.querySelector<HTMLElement>('.abyss-sidebar-dismiss')?.click();
    expect(sidebar.isOpen).toBe(false);
    sidebar.destroy();
    expect(host.querySelector('.abyss-sidebar-dismiss')).toBeNull();
    host.remove();
  });

  it('ignores unavailable outline requests and dismisses a preview-only overlay on navigation', () => {
    const handlers = callbacks();
    const navigate = vi.fn();
    const sidebar = new ReaderSidebar(
      document.body.createDiv(),
      {
        ...handlers,
        previews: { count: 2, navigate, render: async () => {} },
      },
      { tabs: ['previews'], mobile: false },
    );
    sidebar.root.setCssProps({ position: 'absolute' });
    sidebar.open('outline');
    expect(sidebar.isOpen).toBe(false);
    sidebar.open('previews');
    sidebar.root.querySelector<HTMLButtonElement>('[aria-label="Page 2"]')?.click();
    expect(navigate).toHaveBeenCalledWith(1);
    expect(sidebar.isOpen).toBe(false);
    sidebar.close();
    expect(handlers.onClose).toHaveBeenCalledOnce();
    sidebar.destroy();
  });

  it('retains the Pages and Outline tab strip when previews have a sibling', () => {
    const sidebar = new ReaderSidebar(
      document.body.createDiv(),
      {
        ...callbacks(),
        previews: { count: 2, navigate: vi.fn(), render: async () => {} },
      },
      { tabs: ['previews', 'outline'] },
    );
    sidebar.open('previews');
    const tabs = sidebar.root.querySelectorAll('[role=tablist] [role=tab]');
    expect(Array.from(tabs, (tab) => tab.getAttribute('aria-label'))).toEqual(['Pages', 'Outline']);
    expect(document.activeElement).toBe(tabs[0]);
    expect(sidebar.previews?.root.getAttribute('aria-labelledby')).toBe(tabs[0]?.id);
    tabs[0]?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
    expect(document.activeElement).toBe(tabs[1]);
    expect(sidebar.previews?.root.hidden).toBe(true);
    expect(sidebar.outlinePanel?.root.hidden).toBe(false);
    sidebar.destroy();
  });

  it('windows page previews, jumps across unmounted rows and cancels hidden renders', () => {
    const go = vi.fn();
    const signals: AbortSignal[] = [];
    const sidebar = new ReaderSidebar(document.body.createDiv(), {
      ...callbacks(),
      previews: {
        count: 10001,
        navigate: go,
        render: (_page, _canvas, signal) => {
          signals.push(signal);
          return new Promise<void>(() => undefined);
        },
      },
    });
    sidebar.open('outline');
    expect(signals).toHaveLength(0);
    expect(sidebar.root.querySelector('[role=tab]')?.getAttribute('aria-label')).toBe('Pages');
    sidebar.open('previews');
    const panel = sidebar.root.querySelector('[data-sidebar-panel=previews]');
    expect(panel?.querySelectorAll('canvas').length).toBeLessThan(40);
    expect(signals).toHaveLength(2);
    const first = panel?.querySelector<HTMLButtonElement>('[aria-label="Page 1"]');
    first?.focus();
    first?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Page 10001');
    expect(go).not.toHaveBeenCalled();
    panel?.querySelector<HTMLButtonElement>('[aria-label="Page 10001"]')?.click();
    expect(go).toHaveBeenCalledWith(10000);
    sidebar.close();
    expect(panel?.querySelector('canvas')).toBeNull();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    sidebar.destroy();
  });
  it('renders the visible row before overscan after jumping deep into the page grid', () => {
    const rendered: number[] = [];
    const sidebar = new ReaderSidebar(document.body.createDiv(), {
      ...callbacks(),
      previews: {
        count: 10000,
        navigate: vi.fn(),
        render: (index) => {
          rendered.push(index);
          return new Promise<void>(() => undefined);
        },
      },
    });
    const panel = sidebar.previews;
    if (panel === undefined) throw new Error('Expected previews');
    Object.defineProperty(panel.root, 'clientHeight', { value: 215 });
    panel.setCurrentPage(9950);
    sidebar.open('previews');
    expect(rendered).toEqual([9950, 9951]);
    sidebar.destroy();
  });

  it('tracks the active page and keeps one tab stop when navigating the preview grid', async () => {
    const sidebar = new ReaderSidebar(document.body.createDiv(), {
      ...callbacks(),
      previews: { count: 6, navigate: vi.fn(), render: () => Promise.resolve() },
    });
    const panel = sidebar.previews?.root;
    sidebar.previews?.setCurrentPage(2);
    sidebar.open('previews');
    await vi.waitFor(() => {
      expect(panel?.querySelectorAll('[data-ready]')).toHaveLength(6);
    });
    const page = panel?.querySelector<HTMLButtonElement>('[aria-current]');
    expect(page?.textContent).toBe('3');
    page?.focus();
    const key = (name: string, ctrlKey = false): void => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: name, ctrlKey }),
      );
    };
    key('ArrowRight', true);
    key('Tab');
    expect(document.activeElement).toBe(page);
    key('ArrowRight');
    key('ArrowDown');
    expect(document.activeElement?.textContent).toBe('6');
    key('ArrowLeft');
    key('ArrowUp');
    expect(document.activeElement).toBe(page);
    key('Home');
    sidebar.previews?.setCurrentPage(5);
    expect(panel?.querySelector('[aria-current]')?.textContent).toBe('6');
    expect(panel?.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    expect(panel?.querySelector('[tabindex="0"]')?.textContent).toBe('1');
    sidebar.open('search');
    sidebar.open('previews');
    expect(panel?.querySelector('[tabindex="0"]')?.textContent).toBe('6');
    sidebar.destroy();
  });

  it('leaves a failed preview navigable and continues rendering the remaining pages', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const go = vi.fn();
    const render = vi.fn().mockResolvedValue(undefined).mockRejectedValueOnce(new Error('page'));
    const sidebar = new ReaderSidebar(document.body.createDiv(), {
      ...callbacks(),
      previews: { count: 3, navigate: go, render },
    });
    sidebar.open('previews');
    await vi.waitFor(() => {
      expect(error).toHaveBeenCalledOnce();
    });
    expect(sidebar.root.querySelectorAll('[data-ready]')).toHaveLength(2);
    const failed = sidebar.root.querySelector<HTMLButtonElement>('[data-page-index="0"]');
    expect(failed?.textContent).toContain('Preview unavailable');
    failed?.click();
    expect(go).toHaveBeenCalledWith(0);
    sidebar.destroy();
    error.mockRestore();
  });

  it('constructs the annotation panel without requesting extraction until its tab is selected', () => {
    const handlers = callbacks();
    const sidebar = new ReaderSidebar(createDiv(), handlers);
    expect(handlers.onTabChange).not.toHaveBeenCalled();
    sidebar.root.querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')?.click();
    expect(handlers.onTabChange).toHaveBeenCalledWith('annotations');
    expect(sidebar.annotationsPanel?.root.hidden).toBe(false);
  });
  it('passes configured color meanings into annotation cards', () => {
    const handlers = {
      ...callbacks(),
      annotationColorMeanings: { '#ffd400': 'Important' },
      annotationColorNames: { '#ffd400': 'Yellow' },
    };
    const sidebar = new ReaderSidebar(createDiv(), handlers);
    const annotation = {
      ...({} as DocumentAnnotation),
      identity: { kind: 'stable' as const, id: 'one' as never },
      type: 'highlight' as const,
      anchor: {
        kind: 'fixed-page' as const,
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left' as const,
        geometry: { kind: 'point' as const, point: { x: 0, y: 0 } },
      },
      color: '#ffd400',
      selectedText: 'Text',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: [],
      links: [],
    };
    sidebar.annotationsPanel?.setAnnotations([annotation]);
    expect(sidebar.annotationsPanel?.root.textContent).toContain('Important');
    expect(
      sidebar.annotationsPanel?.root
        .querySelector('[data-annotation-color]')
        ?.getAttribute('aria-label'),
    ).toBe('Important, 1 annotation');
  });
  it('forwards exact annotation activation identity from the panel', () => {
    const onAnnotationActivate = vi.fn();
    const handlers = { ...callbacks(), onAnnotationActivate };
    const sidebar = new ReaderSidebar(createDiv(), handlers, { mobile: true });
    sidebar.open('annotations');
    const item = {
      ...({} as DocumentAnnotation),
      identity: { kind: 'stable' as const, id: 'overlap-second' as never },
      type: 'highlight' as const,
      anchor: {
        kind: 'fixed-page' as const,
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left' as const,
        geometry: { kind: 'point' as const, point: { x: 4, y: 8 } },
      },
      color: '#ffd400',
      capabilities: { comment: { available: false } } as DocumentAnnotation['capabilities'],
      selectedText: 'Exact overlap',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: [],
      links: [],
    };
    sidebar.annotationsPanel?.setProjectedAnnotations([
      { annotation: item, key: 'stable-row', nativeId: 'native-overlap-second', writable: true },
    ]);

    sidebar.annotationsPanel?.root
      .querySelector<HTMLButtonElement>('.abyss-annotation-card')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));

    expect(onAnnotationActivate).toHaveBeenCalledWith({
      annotation: item,
      location: { coordinateSpace: 'page-points-top-left', pageIndex: 0, x: 4, y: 8 },
      nativeId: 'native-overlap-second',
      rowId: 'stable-row',
    });
    sidebar.annotationsPanel?.root
      .querySelector<HTMLButtonElement>('.abyss-annotation-card')
      ?.click();
    expect(sidebar.isOpen).toBe(true);
    sidebar.root.parentElement?.querySelector<HTMLElement>('.abyss-sidebar-dismiss')?.click();
    expect(sidebar.isOpen).toBe(false);
    sidebar.destroy();
  });
  it('forwards the optional drag callback into annotation cards', () => {
    const onAnnotationTransfer = vi.fn();
    const handlers = { ...callbacks(), onAnnotationTransfer };
    const sidebar = new ReaderSidebar(createDiv(), handlers);
    const item = {
      ...({} as DocumentAnnotation),
      identity: { kind: 'stable' as const, id: 'one' as never },
      type: 'highlight' as const,
      anchor: {
        kind: 'fixed-page' as const,
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left' as const,
        geometry: { kind: 'point' as const, point: { x: 0, y: 0 } },
      },
      color: null,
      selectedText: 'Text',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: [],
      links: [],
    };
    sidebar.annotationsPanel?.setAnnotations([item]);
    const row = sidebar.root.querySelector<HTMLElement>('[draggable="true"]');
    if (row === null) throw new Error('Expected draggable card.');
    const transfer = { setData: vi.fn() } as unknown as DataTransfer;
    row.dispatchEvent(
      Object.assign(new Event('dragstart', { bubbles: true }), { dataTransfer: transfer }),
    );
    expect(onAnnotationTransfer).toHaveBeenCalledWith(item, transfer);
  });
  it('keeps sidebar DOM absent until an explicit open and remembers the selected tab', () => {
    const host = createDiv();
    const handlers = callbacks();
    const onIntent = (intent: ReaderShellIntent): void => {
      if (intent.type === 'toggle-sidebar') toggleSidebar(shell, handlers);
    };
    const shell = new ReaderShell(host, onIntent);

    expect(shell.sidebar).toBeNull();
    expect(host.querySelector('[data-region="sidebar"]')).toBeNull();

    shell.root.querySelector<HTMLButtonElement>('[data-control="sidebar"]')?.click();
    expect(shell.sidebar?.activeTab).toBe('outline');
    expect(shell.sidebar?.root.querySelector('[data-tab="outline"]')).not.toBeNull();
    shell.sidebar?.root.querySelector<HTMLButtonElement>('[data-sidebar-tab="search"]')?.click();
    expect(
      shell.sidebar?.root.querySelector('[data-tab="search"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(handlers.onTabChange).toHaveBeenCalledWith('search');
    shell.closeSidebar();
    shell.root.querySelector<HTMLButtonElement>('[data-control="sidebar"]')?.click();

    expect(shell.sidebar?.activeTab).toBe('search');
    expect(shell.sidebar?.isOpen).toBe(true);
  });

  it('keeps the existing sidebar connected when reopening it', () => {
    const host = createDiv();
    const handlers = callbacks();
    const onIntent = (intent: ReaderShellIntent): void => {
      if (intent.type === 'toggle-sidebar') toggleSidebar(shell, handlers);
    };
    const shell = new ReaderShell(host, onIntent);
    shell.root.querySelector<HTMLButtonElement>('[data-control="sidebar"]')?.click();
    const sidebar = shell.sidebar?.root;
    const body = sidebar?.parentElement;
    if (sidebar === undefined || body === null || body === undefined)
      throw new Error('Expected an opened sidebar.');
    const observer = new MutationObserver(() => undefined);
    observer.observe(body, { childList: true });

    shell.closeSidebar();
    observer.takeRecords();
    shell.root.querySelector<HTMLButtonElement>('[data-control="sidebar"]')?.click();

    const removed = observer
      .takeRecords()
      .flatMap((record) => Array.from(record.removedNodes))
      .some((node) => node === sidebar);
    observer.disconnect();
    expect(removed).toBe(false);
  });

  it('uses a fixed, roving tab order for Outline, Annotations, and Search', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const sidebar = new ReaderSidebar(host, callbacks());
    sidebar.open('outline');
    const tabs = Array.from(sidebar.root.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const OwnerKeyboardEvent = (
      sidebar.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;

    expect(document.activeElement).toBe(tabs[0]);
    expect(sidebar.tabLabels).toEqual(['Outline', 'Annotations', 'Search']);
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Outline', 'Annotations', 'Search']);
    tabs[0]?.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'End' }));

    expect(sidebar.activeTab).toBe('search');
    expect(sidebar.root.doc.activeElement).toBe(tabs[2]);
    tabs[2]?.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'Home' }));
    expect(sidebar.activeTab).toBe('outline');
    tabs[0]?.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(sidebar.activeTab).toBe('annotations');
    tabs[1]?.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(sidebar.activeTab).toBe('search');
    tabs[2]?.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(sidebar.activeTab).toBe('annotations');
    tabs[1]?.dispatchEvent(new OwnerKeyboardEvent('keydown', { key: 'ArrowUp' }));
    expect(sidebar.activeTab).toBe('outline');
    sidebar.destroy();
    host.remove();
  });

  it('keeps tab and panel relationships unique when two reader sidebars share a document', () => {
    const host = createDiv();
    const first = new ReaderSidebar(host, callbacks());
    const second = new ReaderSidebar(host, callbacks());
    const tabs = [first, second].flatMap((sidebar) =>
      Array.from(sidebar.root.querySelectorAll<HTMLButtonElement>('[role="tab"]')),
    );
    const panels = [first, second].flatMap((sidebar) =>
      Array.from(sidebar.root.querySelectorAll<HTMLElement>('[role="tabpanel"]')),
    );

    expect(new Set(tabs.map((tab) => tab.id)).size).toBe(6);
    expect(new Set(panels.map((panel) => panel.id)).size).toBe(6);
    for (const tab of tabs) {
      const panel = host.querySelector<HTMLElement>(`#${tab.getAttribute('aria-controls')}`);
      expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id);
    }

    first.destroy();
    second.destroy();
  });

  it('opens document search only for a view-local Ctrl/Cmd+F and focuses its field', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const outside = createEl('input');
    host.doc.body.append(outside);
    const handlers = callbacks();
    const onIntent = (intent: ReaderShellIntent): void => {
      if (intent.type === 'open-sidebar') shell.openSidebar(intent.tab, handlers);
    };
    const shell = new ReaderShell(host, onIntent);
    const OwnerKeyboardEvent = (
      shell.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;

    outside.dispatchEvent(
      new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'f', metaKey: true }),
    );
    expect(shell.sidebar).toBeNull();

    const shortcut = new OwnerKeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: 'f',
    });
    shell.documentHost.dispatchEvent(shortcut);

    expect(shortcut.defaultPrevented).toBe(true);
    expect(shell.sidebar?.activeTab).toBe('search');
    expect(shell.root.doc.activeElement).toBe(shell.sidebar?.searchPanel?.input);
    expect(shell.sidebar?.root.textContent).toMatch(/annotations/iu);
  });

  it('removes a closed mobile overlay from focus and returns focus through its owner callback', () => {
    const host = createDiv();
    const handlers = callbacks();
    const sidebar = new ReaderSidebar(host, handlers, { mobile: true });
    sidebar.open('search');

    sidebar.close();

    expect(sidebar.root.classList.contains('is-mobile')).toBe(true);
    expect(sidebar.root.hidden).toBe(true);
    expect(sidebar.root.getAttribute('aria-hidden')).toBe('true');
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it('removes the owned document shortcut listener on shell destruction', () => {
    const host = createDiv();
    const onIntent = vi.fn();
    const shell = new ReaderShell(host, onIntent);
    const root = shell.root;
    const OwnerKeyboardEvent = (
      root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;
    shell.destroy();

    root.dispatchEvent(
      new OwnerKeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'f' }),
    );

    expect(onIntent).not.toHaveBeenCalled();
  });

  it('closes through search Escape and the close control, then destroys retained DOM', () => {
    const host = createDiv();
    const handlers = callbacks();
    const sidebar = new ReaderSidebar(host, handlers);
    const OwnerKeyboardEvent = (
      sidebar.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;
    sidebar.open('search');
    sidebar.searchPanel?.input.dispatchEvent(
      new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
    );
    expect(sidebar.isOpen).toBe(false);

    sidebar.open('outline');
    expect(sidebar.root.querySelector('[data-action="close-sidebar"]')).toBeNull();
    sidebar.close();
    expect(handlers.onClose).toHaveBeenCalledTimes(2);

    sidebar.destroy();
    expect(host.contains(sidebar.root)).toBe(false);
  });
});

it('respects direction, browser shortcuts and teardown in the tab strip', () => {
  const handlers = callbacks();
  const host = document.body.createDiv();
  const sidebar = new ReaderSidebar(host, handlers);
  sidebar.open('outline');
  const first = sidebar.root.querySelector<HTMLButtonElement>('[role="tab"]');
  if (first === null) throw new Error('Missing first tab');
  first.dir = 'rtl';
  first.style.direction = 'rtl';
  first.focus();
  for (const modifier of [
    { altKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { isComposing: true },
  ]) {
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', ...modifier }));
    expect(document.activeElement).toBe(first);
  }
  expect(handlers.onTabChange).not.toHaveBeenCalled();
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  expect(sidebar.activeTab).toBe('search');
  expect(sidebar.root.querySelectorAll('[role="tab"][tabindex="0"]')).toHaveLength(1);
  sidebar.destroy();
  first.click();
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
  expect(handlers.onTabChange).toHaveBeenCalledOnce();
  host.remove();
});

it('uses the same mobile keyboard and labels in every panel and returns from tabs with Escape', () => {
  const host = document.body.createDiv();
  const sidebar = new ReaderSidebar(host, callbacks());
  sidebar.open('outline');
  const inputs = sidebar.root.querySelectorAll('[role="searchbox"]');
  expect(inputs).toHaveLength(4);
  for (const input of inputs) {
    expect(input.getAttribute('enterkeyhint')).toBe('search');
    expect(input.getAttribute('aria-label')).toBeTruthy();
    expect(input.getAttribute('autocapitalize')).toBe('none');
  }
  sidebar.root
    .querySelector('[role="tab"]')
    ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(sidebar.isOpen).toBe(false);
  sidebar.destroy();
  host.remove();
});

it.each(['outline', 'annotations'] as const)(
  'clears %s with Escape before dismissing the sidebar',
  (tab) => {
    const sidebar = new ReaderSidebar(createDiv(), callbacks());
    sidebar.open(tab);
    const input = sidebar.root.querySelector<HTMLInputElement>(
      '[role="tabpanel"]:not([hidden]) [role="searchbox"]',
    );
    if (input === null) throw new Error('Missing filter');
    input.value = 'x';
    input.dispatchEvent(new Event('input'));
    const escape = (): boolean =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    expect(escape()).toBe(false);
    expect(input.value).toBe('');
    expect(sidebar.isOpen).toBe(true);
    expect(escape()).toBe(false);
    expect(sidebar.isOpen).toBe(false);
    sidebar.destroy();
  },
);

it('keeps the mobile overlay and query while navigating through results', () => {
  const handlers = callbacks();
  const sidebar = new ReaderSidebar(createDiv(), handlers, { mobile: true });
  sidebar.open('search');
  const panel = sidebar.searchPanel;
  if (panel === undefined) throw new Error('Missing search');
  panel.input.value = 'a';
  panel.input.dispatchEvent(new Event('input'));
  expect(handlers.onSearchQuery).toHaveBeenCalledWith('a');
  panel.setResults({
    complete: true,
    query: 'a',
    hits: [{ id: 'one', matchIndex: 0, pageIndex: 0, preview: 'a', previewMatches: [] }],
  });
  panel.root.querySelector<HTMLButtonElement>('[data-action="next-result"]')?.click();
  expect(sidebar.isOpen).toBe(true);
  panel.root.querySelector<HTMLButtonElement>('[data-search-result]')?.click();
  expect(handlers.onSearchNavigate).toHaveBeenCalled();
  expect(sidebar.isOpen).toBe(true);
  expect(panel.input.value).toBe('a');
  sidebar.destroy();
});

it('releases pending search input when a sidebar is destroyed', () => {
  const handlers = callbacks();
  const sidebar = new ReaderSidebar(createDiv(), handlers);
  const input = sidebar.searchPanel?.input;
  if (input === undefined) throw new Error('Search missing');
  input.dispatchEvent(new Event('compositionstart'));
  sidebar.destroy();
  input.value = 'late';
  input.dispatchEvent(new Event('compositionend'));
  input.dispatchEvent(new Event('input'));
  expect(handlers.onSearchQuery).not.toHaveBeenCalled();
});

it('uncovers a selected text heading on mobile and reveals the current row on reopen', () => {
  const handlers = callbacks();
  const sidebar = new ReaderSidebar(createDiv(), handlers, { mobile: true });
  const panel = sidebar.outlinePanel;
  if (panel === undefined) throw new Error('Missing outline');
  const target = {
    coordinateSpace: 'text',
    section: 0,
    address: 'a.xhtml#chapter',
    outlineId: 'chapter',
  } as const;
  panel.render([{ id: 'chapter', label: 'Chapter', target, children: [] }]);
  sidebar.open('outline');
  panel.root.querySelector<HTMLElement>('[data-outline-label]')?.click();
  expect(handlers.onOutlineNavigate).toHaveBeenCalledWith(target, 'Chapter');
  expect(sidebar.isOpen).toBe(false);
  const reveal = vi.spyOn(panel, 'revealCurrent');
  sidebar.open('outline');
  expect(reveal).toHaveBeenCalled();
  sidebar.destroy();
});

describe('optional document search', () => {
  it('retains the query, discards late results and restores Default on unload', async () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const base = callbacks();
    const path = vi.fn<() => string | undefined>(() => 'Книги/A B.pdf');
    const sidebar = new ReaderSidebar(host, { ...base, searchPath: path });
    const lifetime = new AbortController();
    const choices = captureMenuItems();
    vi.spyOn(Menu.prototype, 'showAtMouseEvent').mockReturnThis();
    const button = host.querySelector('[data-sidebar-tab="search"]');
    const panel = sidebar.searchPanel;
    if (button === null || panel === undefined) throw new Error('Missing search tab');
    const menu = (): void => {
      choices.length = 0;
      button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    };
    type Rows = Array<{ page: number; snippet: string }>;
    let finish: (value: Rows) => void = (_rows: Rows) => undefined;
    const pending = new Promise<Rows>((resolve) => {
      finish = resolve;
    });
    const search = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValue([{ page: 7, snippet: 'A second place', annotation: '23R' }]);
    const listen = (event: Event): void => {
      (event as CustomEvent<(value: unknown) => void>).detail({ signal: lifetime.signal, search });
    };
    try {
      sidebar.open('search');
      menu();
      expect(choices).toHaveLength(0);
      panel.restoreQuery('letters');
      expect(base.onSearchQuery).toHaveBeenCalledWith('letters');
      document.addEventListener('hybrid-search:document-v1', listen);
      menu();
      expect(choices.map((i) => i.title)).toEqual(['Default', 'Hybrid', 'Semantic', 'Fulltext']);
      expect(choices.map((i) => i.checked)).toEqual([true, false, false, false]);
      choices[1]?.click();
      await vi.advanceTimersByTimeAsync(170);
      expect(search).toHaveBeenCalledWith(path(), 'letters', 'hybrid');
      menu();
      expect(choices.map((i) => i.checked)).toEqual([false, true, false, false]);
      choices[2]?.click();
      await vi.advanceTimersByTimeAsync(170);
      finish([{ page: 1, snippet: 'stale' }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(panel.input.value).toBe('letters');
      expect(panel.root.textContent).toContain('Page 7');
      expect(panel.root.textContent).not.toContain('stale');
      const id =
        panel.root.querySelector<HTMLButtonElement>('[data-search-result]')?.dataset[
          'searchResult'
        ] ?? '';
      expect(sidebar.documentSearch?.annotation(id)).toBe('23R');
      panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(base.onSearchNavigate).toHaveBeenCalled();
      panel.restoreQuery('abandoned');
      path.mockReturnValue('new.pdf');
      await vi.advanceTimersByTimeAsync(170);
      expect(search).toHaveBeenCalledTimes(2);
      panel.restoreQuery('');
      search.mockRejectedValueOnce(new Error('unavailable'));
      panel.restoreQuery('retry');
      await vi.advanceTimersByTimeAsync(170);
      expect(panel.root.textContent).toContain('Search failed');
      lifetime.abort();
      expect(sidebar.documentSearch?.active).toBe(false);
      expect(base.onSearchQuery).toHaveBeenLastCalledWith('retry');
      path.mockReturnValue('story.epub');
      menu();
      choices[3]?.click();
      expect(sidebar.documentSearch?.active).toBe(false);
      path.mockReturnValue(undefined);
      sidebar.destroy();
      choices[0]?.click();
    } finally {
      document.removeEventListener('hybrid-search:document-v1', listen);
      host.remove();
      vi.useRealTimers();
    }
  });
});

it('offers the same menu on the single search control in a plain text reader', async () => {
  const host = document.body.createDiv();
  const base = callbacks();
  const shell = new ReaderShell(host, (intent) => {
    if (intent.type === 'open-sidebar')
      shell.openSidebar('search', { ...base, searchPath: () => 'Blue.txt' });
  });
  shell.configureSurface({ ...shell.features, tabs: ['search'], pages: false }, undefined);
  const choices = captureMenuItems();
  vi.spyOn(Menu.prototype, 'showAtMouseEvent').mockReturnThis();
  const context = () =>
    shell.toolbar.sidebarButton.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
    );
  expect(context()).toBe(true);
  expect(shell.sidebar).toBeNull();
  const lifetime = new AbortController();
  const search = vi.fn().mockResolvedValue([
    {
      page: 1,
      snippet: 'blue',
      passage: {
        section: 0,
        source: 'body',
        heading: '',
        version: '1',
        start: 0,
        end: 4,
        exact: 'blue',
        prefix: '',
        suffix: '',
        kind: 'literal',
      },
    },
  ]);
  host.addEventListener('hybrid-search:document-v1', (event) => {
    (event as CustomEvent<(v: unknown) => void>).detail({
      supportsBooks: true,
      signal: lifetime.signal,
      search,
    });
  });
  expect(context()).toBe(false);
  expect(choices.map((i) => i.title)).toEqual(['Default', 'Hybrid', 'Semantic', 'Fulltext']);
  choices[3]?.click();
  const panel = shell.sidebar?.searchPanel;
  if (panel === undefined) throw new Error('Missing single search panel');
  panel.restoreQuery('blue');
  await vi.waitFor(() => {
    expect(search).toHaveBeenCalledWith('Blue.txt', 'blue', 'fulltext');
  });
  expect(panel.root.textContent).toContain('Section 1');
  expect(
    panel.input.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  ).toBe(true);
  lifetime.abort();
  expect(base.onSearchQuery).toHaveBeenLastCalledWith('blue');
  shell.destroy();
  host.remove();
});
