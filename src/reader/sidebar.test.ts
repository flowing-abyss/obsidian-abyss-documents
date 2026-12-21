import { describe, expect, it, vi } from 'vitest';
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
    expect(sidebar.isOpen).toBe(false);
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

it('dismisses only an overlay after an explicit result choice and keeps the query', () => {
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
  expect(sidebar.isOpen).toBe(false);
  sidebar.open('search');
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
