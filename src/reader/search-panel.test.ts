import { describe, expect, it, vi } from 'vitest';
import type { SearchHit, SearchResultSet } from '../document-core/document.js';
import { SearchPanel, type SearchPanelCallbacks } from './search-panel.js';

function hit(index: number): SearchHit {
  return {
    id: `hit-${index}`,
    matchIndex: index % 3,
    pageIndex: Math.floor(index / 3),
    preview: `Preview ${index}`,
    previewMatches: [{ end: 7, start: 0 }],
  };
}

function results(query: string, count: number, complete: boolean): SearchResultSet {
  return { query, hits: Array.from({ length: count }, (_, index) => hit(index)), complete };
}

function callbacks(): SearchPanelCallbacks {
  return {
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onQuery: vi.fn(),
  };
}

function enterQuery(panel: SearchPanel, query: string): void {
  panel.input.value = query;
  const OwnerEvent = (panel.root.win as Window & { Event: typeof Event }).Event;
  panel.input.dispatchEvent(new OwnerEvent('input', { bubbles: true }));
}

describe('SearchPanel', () => {
  it('updates a focused, unpaged hit without replacing its button when an adapter refreshes its objects', () => {
    const host = document.body.createDiv();
    const panel = new SearchPanel(host, callbacks(), false);
    try {
      enterQuery(panel, 'many');
      panel.setResults(results('many', 5, false));
      const focused = host.querySelector<HTMLButtonElement>('[data-search-result="hit-1"]');
      focused?.focus();
      panel.setResults({
        query: 'many',
        complete: true,
        hits: [
          { ...hit(0), previewMatches: [] },
          {
            ...hit(1),
            preview: 'Changed',
            previewMatches: [
              { start: 1, end: 3 },
              { start: 1, end: 5 },
            ],
          },
        ],
      });
      expect(document.activeElement).toBe(focused);
      expect(focused?.getAttribute('aria-label')).toBe('Changed');
      expect(focused?.querySelector('mark')?.textContent).toBe('hang');
      expect(host.querySelector('[data-search-result="hit-0"]')?.textContent).toBe('Preview 0');
    } finally {
      panel.destroy();
      host.remove();
    }
  });

  it('keeps keyboard navigation working across every visible row of an unusually tall pane', () => {
    const host = document.body.createDiv();
    const panel = new SearchPanel(host, callbacks());
    try {
      const list = host.querySelector<HTMLElement>('.abyss-reader-search-results');
      if (list === null) throw new Error('Missing results list');
      Object.defineProperties(list, {
        clientHeight: { value: 4800 },
        scrollHeight: { value: 80000 },
      });
      list.scrollTo = (options?: ScrollToOptions | number) => {
        if (typeof options === 'number') throw new Error('Expected scroll options');
        list.scrollTop = Math.min(options?.top ?? 0, list.scrollHeight - list.clientHeight);
        list.dispatchEvent(new Event('scroll'));
      };
      enterQuery(panel, 'many');
      panel.setResults(results('many', 1000, true));
      const first = list.querySelector<HTMLButtonElement>('[data-search-result="hit-0"]');
      first?.focus();
      for (const [key, index] of [
        ['PageDown', 50],
        ['ArrowDown', 51],
        ['End', 999],
        ['PageUp', 949],
        ['Home', 0],
      ] as const) {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        expect(document.activeElement?.getAttribute('data-search-result')).toBe(`hit-${index}`);
        // 60 visible rows, at most four on either side and one pinned row.
        expect(list.querySelectorAll('[data-search-result]').length).toBeLessThanOrEqual(69);
      }
    } finally {
      panel.destroy();
      host.remove();
    }
  });

  it('keeps the focused button as hits are reordered and inserted above a distant window', () => {
    const host = document.body.createDiv();
    const panel = new SearchPanel(host, callbacks());
    try {
      const list = host.querySelector<HTMLElement>('.abyss-reader-search-results');
      if (list === null) throw new Error('Missing results list');
      Object.defineProperty(list, 'clientHeight', { value: 448 });
      enterQuery(panel, 'many');
      const partial = results('many', 1000, false);
      panel.setResults(partial);
      const button = list.querySelector<HTMLButtonElement>('[data-search-result="hit-1"]');
      if (button === null) throw new Error('Missing result');
      button.focus();
      const reordered = [hit(1), hit(0), ...partial.hits.slice(2)];
      panel.setResults({ ...partial, hits: reordered });
      expect(document.activeElement).toBe(button);
      list.scrollTop = 600 * 80;
      list.dispatchEvent(new Event('scroll'));
      panel.setResults({ ...partial, hits: [hit(1000), ...reordered] });
      expect(document.activeElement).toBe(button);
      expect(button.parentElement?.getAttribute('aria-posinset')).toBe('2');
      expect(list.scrollTop).toBe(600 * 80);
    } finally {
      panel.destroy();
      host.remove();
    }
  });

  it('uses the shared always-visible sidebar search strip', () => {
    const panel = new SearchPanel(createDiv(), callbacks());
    const searchbar = panel.root.querySelector<HTMLElement>('.abyss-reader-panel-searchbar');

    expect(searchbar?.classList.contains('abyss-reader-search-controls')).toBe(true);
    expect(searchbar?.contains(panel.input)).toBe(true);
    expect(panel.input.hidden).toBe(false);
  });

  it('isolates search editing from PDF.js global Backspace and clipboard handlers', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const panel = new SearchPanel(host, callbacks());
    const annotation = { color: '#ffd400', count: 1 };
    const documentMutation = vi.fn(() => {
      annotation.count = 0;
      annotation.color = '#ff0000';
    });
    const windowMutation = vi.fn(() => {
      annotation.count = 0;
      annotation.color = '#ff0000';
    });
    const owner = panel.root.win as Window & {
      Event: typeof Event;
      KeyboardEvent: typeof KeyboardEvent;
    };
    const keyEvents: KeyboardEventInit[] = [
      { key: 'Backspace' },
      { key: 'Delete' },
      { ctrlKey: true, key: 'a' },
      { metaKey: true, key: 'a' },
      { ctrlKey: true, key: 'z' },
      { metaKey: true, key: 'z' },
      { ctrlKey: true, key: 'y' },
      { metaKey: true, key: 'y' },
      { ctrlKey: true, key: 'Z', shiftKey: true },
      { metaKey: true, key: 'Z', shiftKey: true },
      { key: 'Enter' },
      { key: ' ' },
      { key: 'ArrowDown' },
      { key: 'ArrowLeft' },
      { key: 'ArrowRight' },
      { key: 'ArrowUp' },
    ];
    const events: Event[] = [];
    host.doc.addEventListener('keydown', documentMutation);
    host.doc.addEventListener('copy', documentMutation);
    host.doc.addEventListener('cut', documentMutation);
    host.doc.addEventListener('paste', documentMutation);
    owner.addEventListener('keydown', windowMutation);
    owner.addEventListener('copy', windowMutation);
    owner.addEventListener('cut', windowMutation);
    owner.addEventListener('paste', windowMutation);

    try {
      panel.input.value = 'Keep this query intact';
      for (const init of keyEvents) {
        const event = new owner.KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ...init,
        });
        panel.input.dispatchEvent(event);
        events.push(event);
      }
      for (const type of ['copy', 'cut', 'paste'] as const) {
        const event = new owner.Event(type, { bubbles: true, cancelable: true });
        panel.input.dispatchEvent(event);
        events.push(event);
      }

      expect({
        annotation,
        defaultPrevented: events.map((event) => event.defaultPrevented),
        documentMutations: documentMutation.mock.calls.length,
        input: {
          autocomplete: panel.input.autocomplete,
          role: panel.input.getAttribute('role'),
          spellcheck: panel.input.spellcheck,
          type: panel.input.type,
          value: panel.input.value,
        },
        windowMutations: windowMutation.mock.calls.length,
      }).toEqual({
        annotation: { color: '#ffd400', count: 1 },
        defaultPrevented: Array.from({ length: 19 }, () => false),
        documentMutations: 0,
        input: {
          autocomplete: 'off',
          role: 'searchbox',
          spellcheck: false,
          type: 'text',
          value: 'Keep this query intact',
        },
        windowMutations: 0,
      });
    } finally {
      host.doc.removeEventListener('keydown', documentMutation);
      host.doc.removeEventListener('copy', documentMutation);
      host.doc.removeEventListener('cut', documentMutation);
      host.doc.removeEventListener('paste', documentMutation);
      owner.removeEventListener('keydown', windowMutation);
      owner.removeEventListener('copy', windowMutation);
      owner.removeEventListener('cut', windowMutation);
      owner.removeEventListener('paste', windowMutation);
      host.remove();
    }
  });

  it('uses a semantic result list without replacing button semantics', () => {
    const panel = new SearchPanel(createDiv(), callbacks());
    enterQuery(panel, 'needle');
    panel.setResults(results('needle', 2, true));

    const list = panel.root.querySelector<HTMLElement>('.abyss-reader-search-results');
    const result = panel.root.querySelector<HTMLButtonElement>('[data-search-result]');
    expect(list?.tagName).toBe('UL');
    expect(Array.from(list?.children ?? []).every((child) => child.tagName === 'LI')).toBe(true);
    expect(result?.tagName).toBe('BUTTON');
    expect(result?.hasAttribute('role')).toBe(false);
    expect(result?.parentElement?.tagName).toBe('LI');
  });

  it('renders the exact original-case match as safe compact marked text', () => {
    const panel = new SearchPanel(createDiv(), callbacks());
    enterQuery(panel, 'needle');
    panel.setResults({
      query: 'needle',
      complete: true,
      hits: [
        {
          id: 'unicode-hit',
          matchIndex: 0,
          pageIndex: 4,
          preview: 'Before NeedLe and NEEDLE <script>alert(1)</script> after',
          previewMatches: [
            { end: 13, start: 7 },
            { end: 24, start: 18 },
          ],
        },
      ],
    });

    const row = panel.root.querySelector<HTMLElement>('[data-search-result="unicode-hit"]');
    const preview = row?.querySelector<HTMLElement>('.abyss-reader-search-preview');
    expect(
      Array.from(preview?.querySelectorAll<HTMLElement>('mark[data-search-match]') ?? []).map(
        (match) => match.textContent,
      ),
    ).toEqual(['NeedLe', 'NEEDLE']);
    expect(preview?.textContent).toBe('Before NeedLe and NEEDLE <script>alert(1)</script> after');
    expect(preview?.querySelector('script')).toBeNull();
    expect(row?.getAttribute('aria-label')).toBe(
      'Page 5, Before NeedLe and NEEDLE <script>alert(1)</script> after',
    );
  });

  it('renders a clipped long-match range as a visible mark', () => {
    const panel = new SearchPanel(createDiv(), callbacks());
    enterQuery(panel, 'x'.repeat(130));
    panel.setResults({
      query: 'x'.repeat(130),
      complete: true,
      hits: [
        {
          id: 'long-hit',
          matchIndex: 0,
          pageIndex: 0,
          preview: `${'x'.repeat(119)}…`,
          previewMatches: [{ end: 119, start: 0 }],
        },
      ],
    });

    expect(panel.root.querySelector('mark[data-search-match]')?.textContent).toBe('x'.repeat(119));
  });

  it('mounts a scrollable window over the full search, ignores stale updates and releases old rows', () => {
    const handlers = callbacks();
    const panel = new SearchPanel(createDiv(), handlers);
    const list = panel.root.querySelector<HTMLElement>('.abyss-reader-search-results');
    if (list === null) throw new Error('Missing results list');
    Object.defineProperty(list, 'clientHeight', { value: 448 });
    enterQuery(panel, 'needle');
    panel.setResults(results('needle', 10_000, false));
    panel.setResults(results('stale', 1, true));

    expect(panel.root.querySelector('[data-search-count]')?.textContent).toBe('10000+ results');
    const first = list.querySelector('[data-search-result="hit-0"]');
    expect(first?.textContent).toBe('Page 1Preview 0');
    expect(list.querySelectorAll('[data-search-result]').length).toBeLessThan(16);
    list.scrollTop = 5000 * 80;
    list.dispatchEvent(new Event('scroll'));
    expect(list.contains(first)).toBe(false);
    const current = list.querySelector('[data-search-result="hit-5000"]');
    expect(current?.parentElement?.getAttribute('aria-posinset')).toBe('5001');
    expect(current?.parentElement?.getAttribute('aria-setsize')).toBe('10000');
    expect(list.querySelectorAll('[data-search-result]').length).toBeLessThanOrEqual(16);
    expect(handlers.onNavigate).not.toHaveBeenCalled();
    panel.destroy();
    list.scrollTop = 0;
    list.dispatchEvent(new Event('scroll'));
    expect(list.contains(current)).toBe(true);
  });

  it('preserves a focused result and scroll position as more matches arrive', () => {
    const host = document.body.createDiv();
    const panel = new SearchPanel(host, callbacks());
    try {
      const list = host.querySelector<HTMLElement>('.abyss-reader-search-results');
      if (list === null) throw new Error('Missing results list');
      Object.defineProperty(list, 'clientHeight', { value: 448 });
      enterQuery(panel, 'many');
      const partial = results('many', 75, false);
      panel.setResults(partial);
      list.scrollTop = 51 * 80;
      list.dispatchEvent(new Event('scroll'));
      const focused = panel.root.querySelector<HTMLButtonElement>('[data-search-result="hit-51"]');
      if (focused === null) throw new Error('Distant result missing');
      focused.focus();
      panel.setResults({ ...partial, hits: [...partial.hits, hit(75)], complete: true });
      expect(list.scrollTop).toBe(51 * 80);
      expect(focused.isConnected).toBe(true);
      expect(document.activeElement).toBe(focused);
      expect(panel.root.querySelector('[data-search-count]')?.textContent).toBe('76 results');
      list.scrollTop = 0;
      list.dispatchEvent(new Event('scroll'));
      expect(document.activeElement).toBe(focused);
      expect(list.querySelector('[data-search-result="hit-0"]')).not.toBeNull();
      enterQuery(panel, 'different');
      expect(list.contains(focused)).toBe(false);
    } finally {
      panel.destroy();
      host.remove();
    }
  });

  it('keeps the selected snippet, PDF occurrence direction, and page target synchronized', () => {
    const handlers = callbacks();
    const panel = new SearchPanel(createDiv(), handlers);
    enterQuery(panel, 'needle');
    panel.setResults(results('needle', 4, true));
    const third = panel.root.querySelectorAll<HTMLButtonElement>('[data-search-result]')[2];
    third?.click();

    expect(
      panel.root
        .querySelectorAll<HTMLButtonElement>('[data-search-result]')[2]
        ?.getAttribute('aria-current'),
    ).toBe('true');
    expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(2), 2, 'direct');

    panel.root.querySelector<HTMLButtonElement>('[data-action="previous-result"]')?.click();
    expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(1), 1, 'previous');
    expect(
      panel.root
        .querySelectorAll<HTMLButtonElement>('[data-search-result]')[1]
        ?.getAttribute('aria-current'),
    ).toBe('true');
  });

  it('clears the active document query before Escape closes the sidebar', () => {
    const handlers = callbacks();
    const panel = new SearchPanel(createDiv(), handlers);
    enterQuery(panel, 'needle');

    const OwnerKeyboardEvent = (
      panel.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;
    panel.input.dispatchEvent(
      new OwnerKeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Escape',
      }),
    );

    expect(panel.input.value).toBe('');
    expect(handlers.onQuery).toHaveBeenLastCalledWith('');
    expect(handlers.onClose).not.toHaveBeenCalled();

    panel.input.dispatchEvent(new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it('handles Escape from a focused result before returning focus to the input', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const handlers = callbacks();
    const panel = new SearchPanel(host, handlers);
    enterQuery(panel, 'needle');
    panel.setResults(results('needle', 2, true));
    const result = panel.root.querySelector<HTMLButtonElement>('[data-search-result]');
    result?.focus();
    const OwnerKeyboardEvent = (
      panel.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;

    result?.dispatchEvent(
      new OwnerKeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(panel.input.value).toBe('');
    expect(panel.root.doc.activeElement).toBe(panel.input);
    expect(handlers.onQuery).toHaveBeenLastCalledWith('');
    expect(handlers.onClose).not.toHaveBeenCalled();

    panel.input.dispatchEvent(new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it('covers empty, singular, next, and retained-selection states', () => {
    const handlers = callbacks();
    const panel = new SearchPanel(createDiv(), handlers);
    const OwnerKeyboardEvent = (
      panel.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;
    panel.input.dispatchEvent(new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    panel.root.querySelector<HTMLButtonElement>('[data-action="next-result"]')?.click();
    expect(handlers.onNavigate).not.toHaveBeenCalled();

    enterQuery(panel, 'one');
    panel.setResults(results('one', 1, true));
    expect(panel.root.querySelector('[data-search-count]')?.textContent).toBe('1 result');
    panel.root.querySelector<HTMLButtonElement>('[data-action="next-result"]')?.click();
    expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(0), 0, 'next');

    panel.setResults({
      query: 'one',
      complete: true,
      hits: [{ ...hit(0), preview: 'Updated preview' }],
    });
    expect(panel.root.querySelector('[data-search-result]')?.getAttribute('aria-current')).toBe(
      'true',
    );

    enterQuery(panel, 'none');
    panel.setResults(results('none', 0, true));
    expect(panel.root.querySelector('[data-search-count]')?.textContent).toBe('0 results');
  });

  it('wraps between distant hits while keeping input focus and the mounted list small', () => {
    const host = document.body.createDiv();
    const handlers = callbacks();
    const panel = new SearchPanel(host, handlers);
    enterQuery(panel, 'many');
    panel.setResults(results('many', 500, true));
    panel.input.focus();
    for (const shiftKey of [true, false]) {
      panel.input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true }),
      );
      expect(document.activeElement).toBe(panel.input);
      expect(panel.root.querySelectorAll('[data-search-result]').length).toBeLessThan(16);
      expect(
        panel.root
          .querySelector('[data-search-result][aria-current]')
          ?.getAttribute('data-search-result'),
      ).toBe(shiftKey ? 'hit-499' : 'hit-0');
    }
    expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(0), 0, 'next');
    panel.destroy();
    host.remove();
  });
});

it('keeps focus in the search field and visits the first hit on Enter, ignoring IME', () => {
  const handlers = callbacks();
  const host = document.body.createDiv();
  const panel = new SearchPanel(host, handlers);
  enterQuery(panel, 'sample');
  panel.setResults(results('sample', 3, true));
  panel.input.focus();
  const press = (init: KeyboardEventInit = {}): void => {
    panel.input.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...init }),
    );
  };
  press({ isComposing: true });
  expect(handlers.onNavigate).not.toHaveBeenCalled();
  press();
  expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(0), 0, 'direct');
  press();
  expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(1), 1, 'next');
  press({ shiftKey: true });
  expect(handlers.onNavigate).toHaveBeenLastCalledWith(hit(0), 0, 'previous');
  expect(document.activeElement).toBe(panel.input);
  host.remove();
});

it('queries once after the IME commits and retains focus across search result pages', async () => {
  const host = document.body.createDiv();
  try {
    const handlers = callbacks();
    const panel = new SearchPanel(host, handlers);
    panel.input.value = 'にh';
    panel.input.dispatchEvent(new InputEvent('input', { isComposing: true }));
    expect(handlers.onQuery).not.toHaveBeenCalled();
    panel.input.value = '日本';
    panel.input.dispatchEvent(new Event('compositionend'));
    await Promise.resolve();
    panel.input.dispatchEvent(new InputEvent('input'));
    expect(handlers.onQuery).toHaveBeenCalledExactlyOnceWith('日本');
    panel.input.dispatchEvent(new Event('compositionstart'));
    panel.input.dispatchEvent(new Event('compositionend'));
    panel.input.dispatchEvent(new InputEvent('input'));
    expect(handlers.onQuery).toHaveBeenCalledTimes(1);
    panel.setResults(results('日本', 51, true));
    host.querySelector<HTMLButtonElement>('[data-search-result]')?.focus();
    for (const [key, expected] of [
      ['PageDown', 'hit-50'],
      ['ArrowUp', 'hit-49'],
      ['End', 'hit-50'],
      ['PageUp', 'hit-0'],
      ['ArrowDown', 'hit-1'],
      ['Home', 'hit-0'],
    ] as const) {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
      expect(document.activeElement?.getAttribute('data-search-result')).toBe(expected);
    }
    expect(handlers.onNavigate).not.toHaveBeenCalled();
  } finally {
    host.remove();
  }
});

it('reports failure and lets Enter retry the current query', () => {
  const handlers = callbacks();
  const panel = new SearchPanel(createDiv(), handlers);
  enterQuery(panel, 'test');
  panel.setResults({ query: 'test', complete: true, failed: true, hits: [] });
  expect(panel.root.querySelector('[data-search-count]')?.textContent).toContain('Enter');
  panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(handlers.onQuery).toHaveBeenCalledTimes(2);
  expect(panel.root.textContent).not.toContain('failed');
});

it('accepts in-flight results for the committed query when a composition is cancelled', () => {
  const handlers = callbacks();
  const panel = new SearchPanel(createDiv(), handlers);
  enterQuery(panel, 'chapter');
  panel.input.dispatchEvent(new Event('compositionstart'));
  panel.input.value = 'chapterに';
  panel.input.dispatchEvent(new InputEvent('input', { isComposing: true }));
  panel.setResults(results('chapter', 2, true));
  panel.input.value = 'chapter';
  panel.input.dispatchEvent(new Event('compositionend'));
  expect(handlers.onQuery).toHaveBeenCalledTimes(1);
  expect(panel.root.querySelectorAll('[data-search-result]')).toHaveLength(2);
});

it('accepts a pasted copy of the previous IME query after Escape', () => {
  const handlers = callbacks();
  const panel = new SearchPanel(createDiv(), handlers);
  panel.input.dispatchEvent(new Event('compositionstart'));
  panel.input.value = '日本';
  panel.input.dispatchEvent(new Event('compositionend'));
  panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(panel.input.value).toBe('');
  panel.input.value = '日本';
  panel.input.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
  expect(vi.mocked(handlers.onQuery).mock.calls).toEqual([['日本'], [''], ['日本']]);
  panel.destroy();
});
