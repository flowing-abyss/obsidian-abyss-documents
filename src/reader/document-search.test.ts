import { Menu } from 'obsidian';
import { expect, it, onTestFinished, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import { DocumentSearch } from './document-search.js';
import { SearchPanel } from './search-panel.js';

const path = 'current/Long book.pdf';
const query = 'GRANITEFOCUS';
const rows = Array.from({ length: 25 }, (_, index) => ({
  page: index + 1,
  snippet: `${query} ${index * 2 + 1}`,
}));
type Batch = { hits: typeof rows; complete: boolean };

function runSearch(
  searchPage?: (path: string, query: string, mode: string, offset: number) => Promise<Batch>,
  supportsBooks = false,
) {
  vi.useFakeTimers();
  const search = vi.fn().mockResolvedValue(rows.slice(0, 20));
  const navigate = vi.fn();
  const panel = new SearchPanel(createDiv(), {
    onQuery: (value) => {
      documents.request(value);
    },
    onClose: vi.fn(),
    onNavigate: navigate,
  });
  const documents = new DocumentSearch(panel, () => path, vi.fn(), vi.fn());
  onTestFinished(() => {
    documents.dispose();
    panel.destroy();
    vi.useRealTimers();
  });
  const choices = captureMenuItems();
  vi.spyOn(Menu.prototype, 'showAtMouseEvent').mockReturnThis();
  panel.root.addEventListener('hybrid-search:document-v1', (event) => {
    (event as CustomEvent<(value: unknown) => void>).detail({
      signal: new AbortController().signal,
      supportsBooks,
      search,
      searchPage,
    });
  });
  documents.menu(new MouseEvent('contextmenu'));
  choices.find((item) => item.title === 'Fulltext')?.click();
  panel.restoreQuery(query);
  const count = () => panel.root.querySelector('[data-search-count]')?.textContent;
  return { panel, search, count, navigate };
}

it.each([19, 20, 21, 25])('reaches all %i pages of GRANITEFOCUS from one query', async (size) => {
  const page = vi.fn(async (_path: string, _query: string, _mode: string, offset: number) => ({
    hits: rows.slice(offset, Math.min(size, offset + 20)),
    complete: offset + 20 >= size,
  }));
  const { count, panel, navigate, search } = runSearch(page);
  await vi.advanceTimersByTimeAsync(170);
  expect(count()).toBe(`${size} results`);
  expect(search).not.toHaveBeenCalled();
  expect(page).toHaveBeenCalledWith(path, query, 'fulltext', 0);
  expect(page).toHaveBeenCalledTimes(size > 20 ? 2 : 1);
  panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({ pageIndex: size - 1 }),
    size - 1,
    'previous',
  );
});

it('reports a full legacy batch as possibly truncated', async () => {
  const { count, search } = runSearch();
  await vi.advanceTimersByTimeAsync(170);
  expect(search).toHaveBeenCalledWith(path, query, 'fulltext');
  expect(count()).toBe('20+ results');
});

it('shows the first batch immediately and keeps it available after a continuation fails', async () => {
  let fail = () => {};
  const pending = new Promise<Batch>((_resolve, reject) => {
    fail = () => {
      reject(new Error('offline'));
    };
  });
  const { count, panel, navigate } = runSearch(
    vi
      .fn()
      .mockResolvedValueOnce({ hits: rows.slice(0, 20), complete: false })
      .mockReturnValueOnce(pending),
  );
  await vi.advanceTimersByTimeAsync(170);
  expect(count()).toBe('20+ results');
  fail();
  await vi.advanceTimersByTimeAsync(1);
  expect(count()).toBe('20+ results');
  panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(navigate).toHaveBeenCalledOnce();
});

it('stops at a provider limit without claiming completeness', async () => {
  const page = vi
    .fn()
    .mockResolvedValueOnce({ hits: rows.slice(0, 20), complete: false })
    .mockResolvedValue({ hits: [], complete: false });
  const { count } = runSearch(page);
  await vi.advanceTimersByTimeAsync(170);
  expect(count()).toBe('20+ results');
  expect(page).toHaveBeenCalledTimes(2);
});

it('discards late continuations when the query changes', async () => {
  let finish = () => {};
  const pending = new Promise<Batch>((resolve) => {
    finish = () => {
      resolve({ hits: rows.slice(20), complete: false });
    };
  });
  const page = vi
    .fn()
    .mockResolvedValueOnce({ hits: rows.slice(0, 20), complete: false })
    .mockReturnValueOnce(pending);
  const { panel, count } = runSearch(page);
  await vi.advanceTimersByTimeAsync(170);
  panel.restoreQuery('');
  finish();
  await vi.advanceTimersByTimeAsync(170);
  expect(count()).toBe('');
  expect(page).toHaveBeenCalledTimes(2);
});

it('stops if an older service repeats the same batch for every offset', async () => {
  const page = vi.fn().mockResolvedValue({ hits: rows.slice(0, 20), complete: false });
  const { count } = runSearch(page);
  await vi.advanceTimersByTimeAsync(170);
  expect(count()).toBe('20+ results');
  expect(page).toHaveBeenCalledTimes(2);
});

it('aborts enhanced requests as soon as the user changes the query', async () => {
  const page = vi.fn().mockResolvedValue({ hits: rows, complete: true });
  const { panel } = runSearch(page, true);
  await vi.advanceTimersByTimeAsync(170);
  const signal = page.mock.calls[0]?.[4] as AbortSignal;
  expect(signal.aborted).toBe(false);
  panel.restoreQuery('updated');
  expect(signal.aborted).toBe(true);
});

it('visits both literal occurrences on the last page and ignores an earlier request for the same query', async () => {
  const occurrences = Array.from({ length: 50 }, (_, index) => {
    const section = Math.floor(index / 2);
    const start = index % 2 === 0 ? 0 : 50;
    return {
      page: section + 1,
      snippet: query,
      passage: {
        source: String(section + 1),
        section,
        heading: '',
        prefix: '',
        exact: query,
        suffix: '',
        start,
        end: start + query.length,
        kind: 'literal',
        version: 'v2',
      },
    };
  });
  let finish = () => {};
  const first = new Promise<Batch>((resolve) => {
    finish = () => {
      resolve({ hits: rows, complete: true });
    };
  });
  const page = vi.fn(async (_path: string, _query: string, _mode: string, offset: number) => ({
    hits: occurrences.slice(offset, offset + 20),
    complete: offset + 20 >= occurrences.length,
  }));
  const lookup = vi.fn().mockReturnValueOnce(first).mockImplementation(page);
  const { count, panel, navigate } = runSearch(lookup, true);
  await vi.advanceTimersByTimeAsync(170);
  panel.restoreQuery(query.slice(0, -1));
  panel.restoreQuery(query);
  await vi.advanceTimersByTimeAsync(170);
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(page.mock.calls.map((call) => call[3])).toEqual([0, 20, 40]);
  expect(count()).toBe('50 results');
  for (const index of [49, 48]) {
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ pageIndex: 24, passage: occurrences[index]?.passage }),
      index,
      'previous',
    );
  }
});
