import { App, Notice } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import type { OcrContext, OcrJob } from '../ocr/ocr-job.js';
import { OcrModal, suggestLanguage } from './ocr-modal.js';

vi.mock('obsidian', async () => ({
  ...(await import('obsidian-test-mocks/obsidian')),
  getLanguage: vi.fn(() => 'ru'),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function setup(saved: unknown = null) {
  const app = App.createConfigured__().asOriginalType__();
  const save = vi.fn();
  Object.assign(app, { loadLocalStorage: () => saved, saveLocalStorage: save });
  const owner = new AbortController();
  const sample = vi.fn(async () => new Uint8Array([5]));
  const inspect = vi.fn(async (_page: number, _signal: AbortSignal) => ({
    total: 8,
    withText: 2,
    currentHasText: false,
  }));
  const ctx = {
    pageIndex: 2,
    signal: owner.signal,
    engine: { sample, inspect },
  } as unknown as OcrContext;
  const tools = {
    probeOcr: vi.fn(async () => ({
      version: '17.16.0',
      executable: '/opt/homebrew/bin/ocrmypdf',
      languages: ['eng', 'rus'],
    })),
    detectScript: vi.fn(async (): Promise<string | null> => 'Cyrillic'),
    recognizePdf: vi.fn(async () => new Uint8Array([9])),
  };
  const start = vi.fn(async (job: OcrJob) => {
    await job.recognize(new Uint8Array([3]));
    return true;
  });
  const modal = new OcrModal(app, ctx, tools, start);
  document.body.append(modal.containerEl);
  const control = (name: string) => {
    const el = modal.contentEl.querySelector<HTMLInputElement>(`[aria-label="${name}"]`);
    if (el === null) throw new Error(name);
    return el;
  };
  const button = (name: string) => {
    const el = modal.contentEl.querySelector<HTMLButtonElement>(`[data-action="${name}"]`);
    if (el === null) throw new Error(name);
    return el;
  };
  const show = async () => {
    modal.onOpen();
    await vi.waitFor(() => {
      expect(button('start').disabled).toBe(false);
    });
  };
  return { modal, tools, save, owner, sample, inspect, start, show, control, button };
}

it('suggests a local model and remembers a sibling destination in one dialog', async () => {
  const f = setup();
  await f.show();
  expect(f.control('Save to').value).toBe('original');
  expect(f.control('rus').checked).toBe(true);
  expect(f.control('eng').checked).toBe(false);
  f.control('Save to').value = 'copy';
  f.control('Pages').value = 'page';
  f.control('eng').click();
  f.button('start').click();
  await vi.waitFor(() => {
    expect(f.start).toHaveBeenCalledOnce();
  });
  expect(f.save).toHaveBeenCalledWith('abyss-documents:ocr', { path: '', copy: true });
  expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ copy: true, pageOnly: true }));
  expect(f.tools.recognizePdf).toHaveBeenCalledWith({
    path: '',
    pdf: new Uint8Array([3]),
    languages: ['rus', 'eng'],
    pageIndex: 2,
    signal: f.start.mock.calls[0]?.[0].signal,
    onProgress: f.start.mock.calls[0]?.[0].progress,
  });
});

it('loads device choices and rechecks the executable after a change', async () => {
  const f = setup({ copy: true, path: '/opt/ocrmypdf' });
  await f.show();
  expect(f.control('Save to').value).toBe('copy');
  f.button('change').click();
  const path = f.control('OCRmyPDF path');
  expect(path.hidden).toBe(false);
  expect(path).toBe(document.activeElement);
  expect(path.value).toBe('/opt/ocrmypdf');
  path.value = '/other';
  path.dispatchEvent(new Event('input'));
  expect(f.modal.contentEl.querySelector('input[type=checkbox]')).toBeNull();
  expect(f.button('start').disabled).toBe(true);
  path.dispatchEvent(new Event('change'));
  expect(f.tools.probeOcr).toHaveBeenCalledOnce();
  path.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
  expect(f.tools.probeOcr).toHaveBeenCalledOnce();
  path.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  expect(f.tools.probeOcr).toHaveBeenLastCalledWith('/other', expect.any(AbortSignal));
  expect(f.tools.probeOcr).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(f.button('change'));
  f.control('rus').click();
  expect(f.button('start').disabled).toBe(true);
  f.modal.onClose();
});

it('does not publish stale detections or reset manual selection after a retest', async () => {
  const f = setup();
  const gate = deferred<string>();
  f.tools.detectScript.mockReturnValueOnce(gate.promise);
  f.modal.onOpen();
  await vi.waitFor(() => {
    expect(f.tools.detectScript).toHaveBeenCalledOnce();
  });
  f.button('change').click();
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.control('rus').checked).toBe(true);
  });
  f.control('eng').click();
  f.control('rus').click();
  gate.resolve('Cyrillic');
  f.button('change').click();
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  expect(f.control('eng').checked).toBe(true);
  expect(f.control('rus').checked).toBe(false);
  f.owner.abort();
  expect(f.save).not.toHaveBeenCalled();
});
it('shows missing binaries and supports retry when detection fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const f = setup({ path: false, copy: 1 });
  f.tools.probeOcr.mockRejectedValueOnce(new Error('Install OCRmyPDF.'));
  f.modal.onOpen();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain('Install OCRmyPDF.');
  });
  expect(f.button('start').disabled).toBe(true);
  expect(f.control('OCRmyPDF path').hidden).toBe(false);
  expect(f.control('OCRmyPDF path').placeholder).toContain('ocrmypdf');
  expect(f.button('test').hidden).toBe(false);
  f.sample.mockRejectedValueOnce(new Error('blank'));
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  expect(f.control('Save to').value).toBe('original');
  expect(f.control('rus').checked).toBe(true);
  f.modal.onClose();
});
it('reports when all pages were skipped and can retry after an error', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const f = setup();
  f.start.mockRejectedValueOnce(new Error('changed')).mockResolvedValueOnce(false);
  await f.show();
  f.button('start').click();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain('changed');
  });
  f.button('start').click();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain('No new text');
  });
  f.modal.onClose();
});
it('shows live progress, prevents duplicate starts and aborts on cancel', async () => {
  const f = setup();
  const gate = deferred<boolean>();
  f.start.mockImplementationOnce((job) => {
    job.progress({ phase: 'recognizing', completed: 1.5, total: 3 });
    return gate.promise;
  });
  await f.show();
  f.button('start').click();
  f.button('start').click();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.modal.contentEl.querySelector('progress')?.value).toBe(1.5);
  const signal = f.start.mock.calls[0]?.[0].signal;
  f.button('cancel').click();
  expect(signal?.aborted).toBe(true);
  gate.reject(signal?.reason as Error);
});
it('leaves final publication intact after dismissing and reports a late failure', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const notices = vi.spyOn(Notice.prototype, 'constructor__');
  const f = setup();
  const gate = deferred<boolean>();
  f.start.mockImplementationOnce((job) => {
    job.progress({ phase: 'writing', completed: 0, total: 1 });
    return gate.promise;
  });
  await f.show();
  f.button('start').click();
  expect(f.button('cancel').disabled).toBe(true);
  f.modal.onClose();
  expect(f.start.mock.calls[0]?.[0].signal.aborted).toBe(false);
  gate.reject(new Error('disk full'));
  await vi.waitFor(() => {
    expect(notices).toHaveBeenCalled();
  });
});
it.each([
  ['Latin', 'ru', 'eng'],
  ['Cyrillic', 'en', 'rus'],
  [null, 'ru', 'rus'],
  [null, 'en', 'eng'],
  [null, 'invalid__locale', 'eng'],
])('matches %s before locale %s', (script, locale, lang) => {
  expect(suggestLanguage(['eng', 'rus'], script, locale)).toBe(lang);
});

it('discards unavailable selections when changing installations', async () => {
  const f = setup();
  await f.show();
  f.control('eng').click();
  f.button('change').click();
  f.tools.probeOcr.mockResolvedValue({
    version: '17',
    executable: '/usr/bin/ocrmypdf',
    languages: ['deu'],
  });
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.control('deu').checked).toBe(false);
  });
  expect(f.button('start').disabled).toBe(true);
  f.modal.onClose();
});
it('keeps script-specific models selectable under their installed IDs', () => {
  expect(suggestLanguage(['chi_sim'], 'Han', 'en-US')).toBe('chi_sim');
  expect(suggestLanguage(['deu'], 'Latin', 'de-DE')).toBe('deu');
  expect(suggestLanguage(['fra'], null, 'en-US')).toBe('fra');
});

it('reports a cleanup failure even if recognition was cancelled', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const notices = vi.spyOn(Notice.prototype, 'constructor__');
  const f = setup();
  const gate = deferred<boolean>();
  f.start.mockReturnValueOnce(gate.promise);
  await f.show();
  f.button('start').click();
  f.modal.onClose();
  gate.reject(new Error('Could not remove OCR temporary files.'));
  await vi.waitFor(() => {
    expect(notices).toHaveBeenCalled();
  });
});

it('collapses a verified executable, shows document coverage, and keeps copy settings unlocked', async () => {
  const f = setup();
  await f.show();
  expect(f.control('OCRmyPDF path').hidden).toBe(true);
  expect(f.button('test').hidden).toBe(true);
  expect(f.button('change').hidden).toBe(false);
  expect(f.modal.contentEl.querySelector('.abyss-ocr-engine')?.textContent).toContain(
    'OCRmyPDF 17.16.0',
  );
  expect(f.control('Pages').textContent).toContain('Pages without text (6)');
  expect(f.modal.contentEl.querySelector('[role=status]')?.textContent).toBe(
    'Text on 2 of 8 pages',
  );
  expect(f.inspect).toHaveBeenCalledWith(2, expect.any(AbortSignal));
  f.button('change').click();
  expect(f.control('OCRmyPDF path').placeholder).toContain('/opt/homebrew/bin/ocrmypdf');
  expect(f.button('test').hidden).toBe(false);
  expect(f.button('start').disabled).toBe(true);
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  expect(f.inspect).toHaveBeenCalledOnce();
  f.modal.onClose();
});

it('blocks redundant recognition on a fully searchable file even after editing languages', async () => {
  const f = setup();
  f.inspect.mockResolvedValue({ total: 8, withText: 8, currentHasText: true });
  f.modal.onOpen();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain('All 8 pages have text');
    expect(f.control('rus').checked).toBe(true);
  });
  expect(f.sample).not.toHaveBeenCalled();
  expect(f.tools.detectScript).not.toHaveBeenCalled();
  f.control('eng').click();
  expect(f.button('start').disabled).toBe(true);
  f.button('start').click();
  expect(f.start).not.toHaveBeenCalled();
  f.modal.onClose();
});
it('explains an already searchable current page without blocking other pages', async () => {
  const f = setup();
  f.inspect.mockResolvedValue({ total: 8, withText: 1, currentHasText: true });
  await f.show();
  const select = f.control('Pages');
  select.value = 'page';
  select.dispatchEvent(new Event('change'));
  expect(f.modal.contentEl.textContent).toContain('Page 3 already has text');
  expect(f.button('start').disabled).toBe(true);
  select.value = 'all';
  select.dispatchEvent(new Event('change'));
  expect(f.button('start').disabled).toBe(false);
  f.modal.onClose();
});
it('reports image-only pages and falls back to safe skipping on inspection failure', async () => {
  const f = setup();
  f.inspect.mockResolvedValue({ total: 24, withText: 0, currentHasText: false });
  await f.show();
  expect(f.modal.contentEl.textContent).toContain('Text on 0 of 24 pages');
  f.modal.onClose();
  const g = setup();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  g.inspect.mockRejectedValue(new Error('unreadable'));
  await g.show();
  expect(g.modal.contentEl.textContent).toContain('Pages with text will be skipped');
  g.modal.onClose();
});
it('does not replace a failed connection with late statistics and stops inspection on close', async () => {
  const f = setup();
  const gate = deferred<{ total: number; withText: number; currentHasText: boolean }>();
  f.inspect.mockReturnValueOnce(gate.promise);
  f.tools.probeOcr.mockRejectedValueOnce(new Error('Missing binary'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  f.modal.onOpen();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain('Missing binary');
  });
  gate.resolve({ total: 2, withText: 2, currentHasText: true });
  await Promise.resolve();
  expect(f.modal.contentEl.textContent).toContain('Missing binary');
  f.modal.onClose();
  expect(f.inspect.mock.calls[0]?.[1].aborted).toBe(true);
});

it.each([
  [true, 'This page already has text. No OCR needed.'],
  [false, 'No text found on this page.'],
] as const)('reports a single page with text = %s', async (hasText, message) => {
  const f = setup();
  f.inspect.mockResolvedValue({ total: 1, withText: Number(hasText), currentHasText: hasText });
  f.modal.onOpen();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain(message);
  });
  expect(f.button('start').disabled).toBe(hasText);
  f.modal.onClose();
});

it('waits for the page check before offering to run OCR', async () => {
  const f = setup();
  const gate = deferred<Awaited<ReturnType<typeof f.inspect>>>();
  f.inspect.mockReturnValueOnce(gate.promise);
  f.modal.onOpen();
  await vi.waitFor(() => {
    expect(f.modal.contentEl.textContent).toContain('Checking pages for text…');
  });
  expect(f.button('start').disabled).toBe(true);
  gate.resolve({ total: 8, withText: 0, currentHasText: false });
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  f.modal.onClose();
});

it('ignores a page check that finishes after the dialog closes', async () => {
  const f = setup();
  const gate = deferred<Awaited<ReturnType<typeof f.inspect>>>();
  f.inspect.mockReturnValueOnce(gate.promise);
  f.modal.onOpen();
  const select = f.control('Pages');
  f.modal.onClose();
  gate.resolve({ total: 8, withText: 8, currentHasText: true });
  await Promise.resolve();
  expect(select.textContent).not.toContain('Pages without text (0)');
});

it('keeps focus and page status when a superseded binary lookup fails late', async () => {
  const f = setup();
  await f.show();
  const gate = deferred<Awaited<ReturnType<typeof f.tools.probeOcr>>>();
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.tools.probeOcr.mockReturnValueOnce(gate.promise);
  f.button('change').click();
  f.button('test').click();
  f.control('Pages').focus();
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  expect(document.activeElement).toBe(f.control('Pages'));
  gate.reject(new Error('Old executable missing'));
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalled();
  });
  expect(f.modal.contentEl.querySelector('[role=status]')?.textContent).toBe(
    'Text on 2 of 8 pages',
  );
  f.modal.onClose();
});
