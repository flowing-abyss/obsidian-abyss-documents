// @vitest-environment-options {"url":"http://localhost/"}
import { runInNewContext } from 'node:vm';
import { Platform } from 'obsidian';
import { App, CapacitorAdapter, TFile } from 'obsidian-test-mocks/obsidian';
import { afterEach, expect, it, vi } from 'vitest';
import { baseTokenFor } from '../binary-write-boundary.js';
import { readComic } from './cbz-io.js';

const { isAndroidApp, isDesktopApp } = Platform;
afterEach(() => {
  Object.assign(Platform, { isAndroidApp, isDesktopApp });
});
const root = 'http://localhost/_capacitor_file_/storage/app/vault/';
const path = 'comics/книга #22 %25 口.cbz';
const url = `${root}${path.split('/').map(encodeURIComponent).join('/')}?42`;
const size = 8 * 1024 ** 2;
function android(src = url) {
  Object.assign(Platform, { isAndroidApp: true, isDesktopApp: false });
  const mock = App.createConfigured__({ files: { [path]: '' } }).vault.getFileByPath(path);
  if (!(mock instanceof TFile)) throw new Error('test file missing');
  const file = mock.asOriginalType2__();
  file.stat.size = size;
  const bytes = new Uint8Array(size);
  bytes[10] = 44;
  bytes[size - 1] = 77;
  const cancel = new AbortController();
  const vault = {
    adapter: CapacitorAdapter.create__('vault', {}).asOriginalType__(),
    getFileByPath: () => file,
    getResourcePath: () => src,
    readBinary: vi.fn(async () => bytes.slice().buffer),
  };
  return { file, cancel, bytes, vault, open: () => readComic(vault, file, cancel.signal) };
}
function captureWorker(fetch: () => Promise<Response>) {
  let script!: Blob;
  Object.assign(URL, {
    createObjectURL: (blob: Blob) => {
      script = blob;
      return 'blob:worker';
    },
    revokeObjectURL: vi.fn(),
  });
  const terminate = vi.fn();
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate;
      postMessage(this: Worker, data: unknown) {
        const worker = {
          onmessage: async (_event: { data: unknown }) => {},
          postMessage: (reply: unknown) => {
            this.onmessage?.(new MessageEvent('message', { data: reply }));
          },
        };
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result !== 'string') throw new Error('Missing local worker');
          // eslint-disable-next-line sonarjs/code-eval -- Run the locally bundled worker only, with an isolated, synthetic file stream.
          runInNewContext(reader.result, {
            self: worker,
            fetch,
            crypto,
            Uint8Array,
            ArrayBuffer,
          });
          worker.onmessage({ data }).catch(() => {
            this.onerror?.(new ErrorEvent('error'));
          });
        };
        reader.readAsText(script);
      }
    },
  );
  return terminate;
}
it('reads only a local Android vault resource through the digest worker with cache and credentials disabled', async () => {
  const { open, bytes, file, vault } = android();
  const fetch = vi.fn(async () => new Response(bytes));
  const terminate = captureWorker(fetch);
  const result = await open();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    url,
    expect.objectContaining({
      cache: 'no-store',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
    }),
  );
  expect(result.token).toEqual(await baseTokenFor(bytes, file.stat.mtime));
  expect(result.bytes[size - 1]).toBe(77);
  expect(vault.readBinary).not.toHaveBeenCalled();
  expect(terminate).toHaveBeenCalledOnce();
});
it.each(['short', 'long', 'changed', 'abort'])(
  'rejects a %s local stream without retrying an unsafe read',
  async (mode) => {
    const { open, bytes, file, cancel, vault } = android();
    const terminate = captureWorker(async () => {
      if (mode === 'changed') file.stat.mtime++;
      if (mode === 'abort') cancel.abort();
      return new Response(
        mode === 'short' ? bytes.subarray(1) : new Uint8Array(size + Number(mode === 'long')),
      );
    });
    await expect(open().then((value) => value.token)).rejects.toThrow();
    expect(terminate).toHaveBeenCalledOnce();
    expect(vault.readBinary).not.toHaveBeenCalled();
  },
);
it.each([
  url.replace('localhost', 'evil.example'),
  url.replace('localhost', 'localhost:4567'),
  url.replace('localhost', 'user@localhost'),
  url.replace('http:', 'https:'),
  url.replace('_capacitor_file_', '_capacitor_http_'),
  `${root}other.cbz`,
  `${root}bad%path`,
  'not-an-absolute-uri',
])('ignores a non-local or unrelated URI and reads through the vault for %s', async (src) => {
  const f = android(src);
  const fetch = vi.fn(async () => new Response(f.bytes));
  captureWorker(fetch);
  await f.open();
  expect(fetch).not.toHaveBeenCalled();
  expect(f.vault.readBinary).toHaveBeenCalledExactlyOnceWith(f.file);
});
it('uses the public vault when local streaming is unavailable', async () => {
  const { open, vault, bytes, file } = android();
  captureWorker(async () => new Response(null));
  const result = await open();
  expect(result.token).toEqual(await baseTokenFor(bytes, file.stat.mtime));
  expect(vault.readBinary).toHaveBeenCalledOnce();
});
