import { Platform, requestUrl, type RequestUrlResponse } from 'obsidian';

interface Translation {
  readonly text: string;
  readonly alternatives: readonly string[];
}

export type Translate = (
  text: string,
  target: string,
  signal: AbortSignal,
) => Promise<Translation | null>;

export const MAX_TRANSLATION_LENGTH = 5_000;

function isTranslatable(text: string, signal: AbortSignal): boolean {
  return !signal.aborted && /\p{L}/u.test(text);
}

function field(data: unknown, key: string): unknown {
  return (data as Record<string, unknown> | null)?.[key];
}

function list(data: unknown): readonly unknown[] {
  return Array.isArray(data) ? data : [];
}

function alternatives(data: unknown, main: string): string[] {
  const seen = new Set([main.toLowerCase(), '']);
  const result: string[] = [];
  const groups = list(field(data, 'dict'));
  for (const value of groups.flatMap((group) => list(field(group, 'terms')))) {
    if (typeof value !== 'string') continue;
    const term = value.trim();
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(term);
    if (result.length === 3) return result;
  }
  return result;
}

function parse(data: unknown, input: string, target: string): Translation | null {
  const src = field(data, 'src');
  if (typeof src !== 'string') throw new Error();
  if (new Intl.Locale(src).language === new Intl.Locale(target).language) return null;
  const parts: string[] = [];
  for (const sentence of list(field(data, 'sentences'))) {
    const part = field(sentence, 'trans');
    if (typeof part !== 'string') throw new Error();
    parts.push(part);
  }
  const text = parts.join('').trim();
  if (text === '') throw new Error();
  const word = /^[\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*$/u.test(input);
  return { text, alternatives: word ? alternatives(data, text) : [] };
}

async function post(
  host: string,
  text: string,
  target: string,
  signal: AbortSignal,
): Promise<Response | RequestUrlResponse> {
  const url = `https://${host}/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&dt=bd&dj=1`;
  const method = 'POST';
  const body = new URLSearchParams({ q: text });
  if (Platform.isAndroidApp) {
    // On Android, requestUrl returned 429 on both hosts while WebView form POSTs succeeded.
    return window.fetch(url, {
      method,
      body,
      signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
    });
  }
  return requestUrl({
    method,
    url,
    contentType: 'application/x-www-form-urlencoded',
    body: body.toString(),
    throw: false,
  });
}

async function waitForResponse(
  request: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController();
  let stop!: () => void;
  const deadline = new Promise<undefined>((resolve) => {
    stop = () => {
      controller.abort();
      resolve(undefined);
    };
  });
  const timer = window.setTimeout(stop, 4_000);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([request(controller.signal), deadline]);
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export function createTranslator(): Translate {
  const cache = new Map<string, Translation | null>();
  let retryAfter = 0;
  let pending = 0;

  // requestUrl cannot abort in-flight work. Count it until the native promise settles.
  async function send(
    host: string,
    text: string,
    target: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    pending++;
    try {
      const response = await post(host, text, target, signal);
      if (response.status === 429) retryAfter = Date.now() + 60_000;
      if (response.status !== 200) return undefined;
      return response instanceof Response ? await response.json() : response.json;
    } finally {
      pending--;
    }
  }

  async function lookup(
    text: string,
    target: string,
    signal: AbortSignal,
  ): Promise<Translation | null> {
    for (const host of ['translate.googleapis.com', 'translate.google.com']) {
      if (Date.now() < retryAfter || pending >= 4) break;
      try {
        const data = await waitForResponse((abort) => send(host, text, target, abort), signal);
        if (data !== undefined) return parse(data, text, target);
      } catch {
        // Transport and parsing errors may contain selected text. Don't propagate them.
      }
      if (signal.aborted) return null;
    }
    throw new Error('Translation unavailable');
  }

  return async (input, target, signal) => {
    const text = input.trim();
    if (!isTranslatable(text, signal)) return null;
    if (text.length > MAX_TRANSLATION_LENGTH) throw new Error('Selection too long');
    const key = `${target}\n${text}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const result = await lookup(text, target, signal);
    if (signal.aborted) return null;
    cache.set(key, result);
    if (cache.size > 64) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return result;
  };
}
