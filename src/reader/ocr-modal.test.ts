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
  const ctx = { pageIndex: 2, signal: owner.signal, engine: { sample } } as unknown as OcrContext;
  const tools = {
    probeOcr: vi.fn(async () => ({ version: '17.16.0', languages: ['eng', 'rus'] })),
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
  return { modal, tools, save, owner, sample, start, show, control, button };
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
  const path = f.control('OCRmyPDF path');
  expect(path.value).toBe('/opt/ocrmypdf');
  path.value = '/other';
  path.dispatchEvent(new Event('input'));
  expect(f.modal.contentEl.querySelector('input[type=checkbox]')).toBeNull();
  expect(f.button('start').disabled).toBe(true);
  path.dispatchEvent(new Event('change'));
  await vi.waitFor(() => {
    expect(f.button('start').disabled).toBe(false);
  });
  expect(f.tools.probeOcr).toHaveBeenLastCalledWith('/other', expect.any(AbortSignal));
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
  f.button('test').click();
  await vi.waitFor(() => {
    expect(f.control('rus').checked).toBe(true);
  });
  f.control('eng').click();
  f.control('rus').click();
  gate.resolve('Cyrillic');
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
  f.tools.probeOcr.mockResolvedValue({ version: '17', languages: ['deu'] });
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
