import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from './translation.js';

const requestUrl = vi.hoisted(() =>
  vi.fn<(options: RequestUrlParam) => Promise<RequestUrlResponse>>(),
);

const platform = vi.hoisted(() => ({ isAndroidApp: false }));
vi.mock('obsidian', () => ({ requestUrl, Platform: platform }));

function response(json: unknown, status = 200): RequestUrlResponse {
  const text = JSON.stringify(json);
  return {
    status,
    json,
    headers: { 'content-type': 'application/json' },
    text,
    arrayBuffer: new TextEncoder().encode(text).buffer,
  };
}

function translated(trans: string, src = 'en'): RequestUrlResponse {
  return response({ src, sentences: [{ trans }] });
}

function deferredResponse() {
  let resolve!: (response: RequestUrlResponse) => void;
  const pending = new Promise<RequestUrlResponse>((done) => {
    resolve = done;
  });
  return { pending, resolve };
}

const signal = new AbortController().signal;

afterEach(() => {
  platform.isAndroidApp = false;
  vi.useRealTimers();
});

describe('Android selection translation', () => {
  function androidFetch() {
    platform.isAndroidApp = true;
    const fetch = vi.fn<typeof window.fetch>();
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it('uses the WebView for a private form POST and parses its JSON result', async () => {
    const fetch = androidFetch().mockResolvedValueOnce(new Response(translated('книга').text));
    const result = await createTranslator()('book', 'ru', signal);
    expect(result?.text).toBe('книга');
    expect(requestUrl).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ru&dt=t&dt=bd&dj=1',
      {
        method: 'POST',
        body: expect.any(URLSearchParams) as unknown,
        signal: expect.any(AbortSignal) as unknown,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: 'no-store',
      },
    );
    const body = fetch.mock.calls[0]?.[1]?.body;
    expect(body instanceof URLSearchParams && body.toString()).toBe('q=book');
  });

  it('respects a non-JSON HTTP 429 without retrying either transport', async () => {
    const fetch = androidFetch().mockResolvedValueOnce(new Response('slow down', { status: 429 }));
    const translate = createTranslator();
    await expect(translate('book', 'ru', signal)).rejects.toThrow();
    await expect(translate('page', 'ru', signal)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('aborts the timed out WebView request and cancels its fallback on deselection', async () => {
    vi.useFakeTimers();
    const fetch = androidFetch().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('Aborted'));
            },
            { once: true },
          );
        }),
    );
    const controller = new AbortController();
    const result = createTranslator()('book', 'ru', controller.signal).catch(
      (error: unknown) => error,
    );
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    controller.abort();
    expect(await result).toBeNull();
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(requestUrl).not.toHaveBeenCalled();
  });
});

describe('selection translation', () => {
  it('sends only the trimmed selection in a form POST and joins translated sentences', async () => {
    requestUrl.mockResolvedValueOnce(
      response({
        src: 'en',
        sentences: [{ trans: 'Книги и игры. ' }, { trans: 'Ещё?' }],
        dict: [{ terms: ['Тома'] }],
      }),
    );
    const result = await createTranslator()(' Books & games. More?\n', 'ru', signal);
    expect(result).toEqual({ text: 'Книги и игры. Ещё?', alternatives: [] });
    expect(requestUrl).toHaveBeenCalledExactlyOnceWith({
      method: 'POST',
      url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ru&dt=t&dt=bd&dj=1',
      contentType: 'application/x-www-form-urlencoded',
      body: 'q=Books+%26+games.+More%3F',
      throw: false,
    });
  });

  it('keeps three distinct dictionary terms across word classes without repeating the translation', async () => {
    requestUrl.mockResolvedValueOnce(
      response({
        src: 'en',
        sentences: [{ trans: ' Книга ' }],
        dict: [
          { terms: ['книга', 'том', ' Том ', '', 2] },
          { terms: ['бронировать', 'заказывать', 'регистрировать'] },
        ],
      }),
    );
    expect(await createTranslator()('book', 'ru', signal)).toEqual({
      text: 'Книга',
      alternatives: ['том', 'бронировать', 'заказывать'],
    });
  });

  it('ignores malformed optional dictionary data without losing a valid translation', async () => {
    requestUrl.mockResolvedValueOnce(
      response({ src: 'ru', sentences: [{ trans: 'Book' }], dict: [null, { terms: 'word' }] }),
    );
    expect(await createTranslator()('книга', 'en', signal)).toEqual({
      text: 'Book',
      alternatives: [],
    });
  });

  it.each(['', ' \n', '42+1 = 43 🍒'])('skips non-linguistic input %j locally', async (input) => {
    expect(await createTranslator()(input, 'ru', signal)).toBeNull();
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('rejects oversized selections before sending anything without truncating accepted text', async () => {
    const translate = createTranslator();
    await expect(translate('a'.repeat(5_001), 'ru', signal)).rejects.toThrow();
    expect(requestUrl).not.toHaveBeenCalled();
    requestUrl.mockResolvedValueOnce(translated('текст'));
    await translate('a'.repeat(5_000), 'ru', signal);
    expect(requestUrl.mock.calls[0]?.[0].body).toBe(`q=${'a'.repeat(5_000)}`);
  });

  it.each([
    ['ru', 'ru'],
    ['pt-BR', 'pt'],
    ['iw', 'he'],
    ['zh-CN', 'zh-TW'],
  ])('skips detected %s for target %s without a second request', async (source, target) => {
    requestUrl.mockResolvedValueOnce(translated('word', source));
    expect(await createTranslator()('word', target, signal)).toBeNull();
    expect(requestUrl).toHaveBeenCalledOnce();
  });

  it.each([
    response(null),
    response({ src: 'en', sentences: [] }),
    response({ src: 'en', sentences: [{ trans: '   ' }] }),
    response({ src: 'en', sentences: [{ trans: 'first' }, { trans: 1 }] }),
    response({ src: 'en', sentences: [{ trans: 'first' }, null] }),
    response({ sentences: [{ trans: 'first' }] }),
    response({ src: 'en', sentences: [{ trans: 'first' }] }, 503),
  ])('falls back once on a malformed or failed response %#', async (invalid) => {
    requestUrl.mockResolvedValueOnce(invalid).mockResolvedValueOnce(translated('вторая попытка'));
    const result = await createTranslator()('retry', 'ru', signal);
    expect(result?.text).toBe('вторая попытка');
    expect(requestUrl).toHaveBeenCalledTimes(2);
    expect(requestUrl).toHaveBeenLastCalledWith({
      ...requestUrl.mock.calls[0]?.[0],
      url: 'https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=ru&dt=t&dt=bd&dj=1',
    });
  });

  it('hides transport details and does not cache failures or keep retrying while offline', async () => {
    requestUrl.mockRejectedValue(new Error('q=sensitive'));
    const translate = createTranslator();
    await expect(translate('sensitive', 'ru', signal)).rejects.toThrow(/^Translation unavailable$/);
    expect(requestUrl).toHaveBeenCalledTimes(2);
    requestUrl.mockResolvedValueOnce(translated('важный'));
    expect((await translate('sensitive', 'ru', signal))?.text).toBe('важный');
  });

  it('stops on HTTP 429 and pauses requests across languages before allowing a new selection', async () => {
    vi.useFakeTimers();
    const translate = createTranslator();
    requestUrl
      .mockResolvedValueOnce(response(null, 429))
      .mockResolvedValueOnce(translated('новый'));
    await expect(translate('old', 'ru', signal)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(59_000);
    await expect(translate('new', 'fr', signal)).rejects.toThrow();
    expect(requestUrl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await translate('new', 'ru', signal))?.text).toBe('новый');
  });

  it('keeps bounded, in-memory successes by trimmed selection and target', async () => {
    const translate = createTranslator();
    requestUrl
      .mockResolvedValueOnce(translated('книга'))
      .mockResolvedValueOnce(translated('livre'));
    await translate('book', 'ru', signal);
    expect((await translate(' book ', 'ru', signal))?.text).toBe('книга');
    expect((await translate('book', 'fr', signal))?.text).toBe('livre');
    expect(requestUrl).toHaveBeenCalledTimes(2);
    requestUrl.mockResolvedValue(translated('слово'));
    for (let index = 0; index < 64; index++) {
      await translate(`word ${index}`, 'ru', signal);
    }
    requestUrl.mockResolvedValueOnce(translated('том'));
    expect((await translate('book', 'ru', signal))?.text).toBe('том');
    requestUrl.mockResolvedValueOnce(translated('учебник'));
    expect((await createTranslator()('book', 'ru', signal))?.text).toBe('учебник');
  });

  it('skips cancelled requests even on a cache hit', async () => {
    const translate = createTranslator();
    requestUrl.mockResolvedValue(translated('книга'));
    await translate('book', 'ru', signal);
    expect(await translate('book', 'ru', AbortSignal.abort())).toBeNull();
    expect(await translate('magazine', 'ru', AbortSignal.abort())).toBeNull();
    expect(requestUrl).toHaveBeenCalledOnce();
  });

  it('settles an aborted request immediately and ignores late data without retrying or caching', async () => {
    vi.useFakeTimers();
    const translate = createTranslator();
    const request = deferredResponse();
    requestUrl.mockReturnValueOnce(request.pending).mockResolvedValueOnce(translated('новый'));
    const controller = new AbortController();
    const finished = vi.fn();
    const task = translate('new', 'ru', controller.signal).then(finished);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toHaveBeenCalledExactlyOnceWith(null);
    expect(vi.getTimerCount()).toBe(0);
    request.resolve(translated('старый'));
    await task;
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUrl).toHaveBeenCalledOnce();
    expect((await translate('new', 'ru', signal))?.text).toBe('новый');
  });

  it('does not fall back when a failing request is cancelled before delivery', async () => {
    const controller = new AbortController();
    requestUrl.mockRejectedValue(new Error('offline'));
    const result = createTranslator()('book', 'ru', controller.signal);
    controller.abort();
    expect(await result).toBeNull();
    expect(requestUrl).toHaveBeenCalledOnce();
  });

  it('uses the second host after a timeout and never overwrites it with a late first result', async () => {
    vi.useFakeTimers();
    const translate = createTranslator();
    const primary = deferredResponse();
    requestUrl.mockReturnValueOnce(primary.pending).mockResolvedValueOnce(translated('книга'));
    const result = translate('book', 'ru', signal);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(requestUrl).toHaveBeenCalledTimes(2);
    expect((await result)?.text).toBe('книга');
    expect(vi.getTimerCount()).toBe(0);
    primary.resolve(translated('том'));
    await vi.advanceTimersByTimeAsync(0);
    expect((await translate('book', 'ru', signal))?.text).toBe('книга');
  });

  it('bounds time to failure and limits unsettled native requests until they actually finish', async () => {
    vi.useFakeTimers();
    const translate = createTranslator();
    const hung = deferredResponse();
    requestUrl.mockReturnValue(hung.pending);
    for (const word of ['first', 'second']) {
      const failed = vi.fn();
      const result = translate(word, 'ru', signal).catch(failed);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(failed).toHaveBeenCalledOnce();
      await result;
    }
    await expect(translate('third', 'ru', signal)).rejects.toThrow();
    expect(requestUrl).toHaveBeenCalledTimes(4);
    hung.resolve(translated('старый'));
    await vi.advanceTimersByTimeAsync(0);
    requestUrl.mockResolvedValueOnce(translated('первый'));
    expect((await translate('first', 'ru', signal))?.text).toBe('первый');
  });
});
