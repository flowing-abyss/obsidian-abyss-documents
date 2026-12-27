import { gzipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginPluginActivation,
  endPluginActivation,
  readerPerformanceSnapshot,
} from '../../reader-performance.js';
import {
  installPdfEditorDocumentMetrics,
  PdfBinaryDataFactory,
  PdfRuntimeLoader,
} from './pdf-runtime.js';
import { encodePayload } from './pdf-z85.js';

const PDFJS_VERSION = '6.5.438';
function compressed(text: string): string {
  return encodePayload(gzipSync(new TextEncoder().encode(text)));
}

const WORKER_PAYLOAD = compressed('worker source');
const WORKER_BYTES = new TextEncoder().encode('worker source');

vi.mock('pdfjs-dist/legacy/build/pdf.worker.mjs?gzip-z85', () => ({
  default: WORKER_PAYLOAD,
  jbig2: compressed('jbig2'),
  openjpeg: compressed('openjpeg'),
}));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  version: PDFJS_VERSION,
}));
vi.mock('pdfjs-dist/legacy/web/pdf_viewer.mjs', () => ({ PDFViewer: class PDFViewer {} }));

interface Deferred<T> {
  promise: Promise<T>;
  reject: (reason?: unknown) => void;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function runtimeDependencies(version = PDFJS_VERSION) {
  return {
    gunzipSync: () => WORKER_BYTES,
    workerPayload: { default: WORKER_PAYLOAD },
    pdfjsLib: {
      GlobalWorkerOptions: { workerSrc: '' },
      version,
    },
    pdfjsViewer: { PDFViewer: class PDFViewer {} },
  };
}

function stubWorkerUrls(): {
  activeUrls: Set<string>;
  createObjectURL: ReturnType<typeof vi.fn>;
  revokeObjectURL: ReturnType<typeof vi.fn>;
} {
  const activeUrls = new Set<string>();
  let sequence = 0;
  const createObjectURL = vi.fn(() => {
    const url = sequence === 0 ? 'blob:pdf-worker' : `blob:pdf-worker-${sequence}`;
    sequence += 1;
    activeUrls.add(url);
    return url;
  });
  const revokeObjectURL = vi.fn((url: string) => activeUrls.delete(url));
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  return { activeUrls, createObjectURL, revokeObjectURL };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PDF.js document editor metrics', () => {
  it('installs module-global metrics before a pop-out-first editor and restores prior values', () => {
    const root = document.documentElement;
    root.setCssProps({ '--outline-width': '7px' });

    const restore = installPdfEditorDocumentMetrics(document);

    expect(root.style.getPropertyValue('--outline-width')).toBe('2px');
    expect(root.style.getPropertyPriority('--outline-width')).toBe('');
    expect(root.style.getPropertyValue('--freetext-padding')).toBe('2px');

    restore();

    expect(root.style.getPropertyValue('--outline-width')).toBe('7px');
    expect(root.style.getPropertyPriority('--outline-width')).toBe('');
    expect(root.style.getPropertyValue('--freetext-padding')).toBe('');
    root.setCssProps({ '--outline-width': '' });
  });
});

describe('PDF.js binary data', () => {
  it.each(['openjpeg', 'jbig2'])('decompresses the bundled %s decoder', async (name) => {
    const bytes = await new PdfBinaryDataFactory().fetch({
      kind: 'wasmUrl',
      filename: `${name}.wasm`,
    });
    expect(new TextDecoder().decode(bytes)).toBe(name);
  });

  it.each([
    ['cMapUrl', 'openjpeg.wasm'],
    ['wasmUrl', '../jbig2.wasm'],
  ])('rejects unbundled %s resources such as %s', async (kind, filename) => {
    await expect(new PdfBinaryDataFactory().fetch({ kind, filename })).rejects.toThrow(
      /No bundled/u,
    );
  });
});

describe('PdfRuntimeLoader', () => {
  it.each(['31.6.0', '39.8.3', '42.11.18'])(
    'rejects desktop Electron %s before imports or worker allocation',
    async (electronVersion) => {
      beginPluginActivation();
      endPluginActivation();
      const { activeUrls, createObjectURL, revokeObjectURL } = stubWorkerUrls();
      const dependencies = runtimeDependencies();
      const importRuntime = vi.fn(async () => dependencies);
      const loader = new PdfRuntimeLoader(
        importRuntime,
        () => '150.0.7871.250',
        () => electronVersion,
      );

      await expect(loader.load()).rejects.toMatchObject({ name: 'UnsupportedPdfRuntimeError' });

      expect(importRuntime).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect(activeUrls).toHaveLength(0);
      expect(dependencies.pdfjsLib.GlobalWorkerOptions.workerSrc).toBe('');
      expect(readerPerformanceSnapshot().counters).toMatchObject({
        blobsCreated: 0,
        gzipDecodes: 0,
        pdfImports: 0,
        pdfRuntimeLoads: 1,
        workersStarted: 0,
        workerUrlsActive: 0,
      });
      loader.dispose();
    },
  );

  it('clears a desktop compatibility failure before checking the provider on retry', async () => {
    let electronVersion = '42.11.18';
    const { activeUrls } = stubWorkerUrls();
    const importRuntime = vi.fn(async () => runtimeDependencies());
    const loader = new PdfRuntimeLoader(
      importRuntime,
      () => '150.0.7871.250',
      () => electronVersion,
    );

    const first = loader.load();
    expect(loader.load()).toBe(first);
    await expect(first).rejects.toMatchObject({ name: 'UnsupportedPdfRuntimeError' });
    expect(importRuntime).not.toHaveBeenCalled();

    electronVersion = '43.1.1';
    const current = loader.load();
    expect(current).not.toBe(first);
    expect(loader.load()).toBe(current);
    await expect(current).resolves.toMatchObject({ version: PDFJS_VERSION });
    expect(importRuntime).toHaveBeenCalledOnce();
    expect(activeUrls).toHaveLength(1);
    loader.dispose();
    expect(activeUrls).toHaveLength(0);
  });

  it('decodes all byte values and passes the exact worker view to Blob without copying it', async () => {
    stubWorkerUrls();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const source = WORKER_BYTES.subarray(1, 5);
    const decompress = vi.fn((_input: Uint8Array) => source);
    const received = vi.fn();
    vi.stubGlobal(
      'Blob',
      class extends Blob {
        constructor(parts: BlobPart[], options?: BlobPropertyBag) {
          super(parts, options);
          received(parts[0]);
        }
      },
    );
    const loader = new PdfRuntimeLoader(
      async () => ({
        ...runtimeDependencies(),
        gunzipSync: decompress,
        workerPayload: { default: encodePayload(bytes) },
      }),
      () => '130.0.6723.91',
      () => undefined,
    );
    try {
      await loader.load();
      expect(decompress).toHaveBeenCalledExactlyOnceWith(bytes);
      expect(received.mock.calls[0]?.[0]).toBe(source);
    } finally {
      loader.dispose();
    }
  });

  it('keeps Chromium 130 WebViews loadable without Electron metadata', async () => {
    const { activeUrls } = stubWorkerUrls();
    const importRuntime = vi.fn(async () => runtimeDependencies());
    const loader = new PdfRuntimeLoader(
      importRuntime,
      () => '130.0.6723.91',
      () => undefined,
    );

    await expect(loader.load()).resolves.toMatchObject({ version: PDFJS_VERSION });

    expect(importRuntime).toHaveBeenCalledOnce();
    expect(activeUrls).toHaveLength(1);
    loader.dispose();
    expect(activeUrls).toHaveLength(0);
  });

  it('rejects an unsupported renderer before runtime imports or worker allocation', async () => {
    beginPluginActivation();
    endPluginActivation();
    const { activeUrls, createObjectURL, revokeObjectURL } = stubWorkerUrls();
    const dependencies = runtimeDependencies();
    const importRuntime = vi.fn(async () => dependencies);
    const loader = new PdfRuntimeLoader(importRuntime, () => '120.0.6099.291');

    await expect(loader.load()).rejects.toMatchObject({ name: 'UnsupportedPdfRuntimeError' });

    expect(importRuntime).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(activeUrls).toHaveLength(0);
    expect(dependencies.pdfjsLib.GlobalWorkerOptions.workerSrc).toBe('');
    expect(readerPerformanceSnapshot().counters).toMatchObject({
      blobsCreated: 0,
      gzipDecodes: 0,
      pdfImports: 0,
      pdfRuntimeLoads: 1,
      workersStarted: 0,
      workerUrlsActive: 0,
    });
    loader.dispose();
  });

  it('clears compatibility failures so retry checks the current runtime again', async () => {
    let chromiumVersion = '124.0.6367.207';
    const { activeUrls } = stubWorkerUrls();
    const importRuntime = vi.fn(async () => runtimeDependencies());
    const loader = new PdfRuntimeLoader(importRuntime, () => chromiumVersion);

    const first = loader.load();
    expect(loader.load()).toBe(first);
    await expect(first).rejects.toMatchObject({ name: 'UnsupportedPdfRuntimeError' });
    const retry = loader.load();
    expect(retry).not.toBe(first);
    await expect(retry).rejects.toMatchObject({ name: 'UnsupportedPdfRuntimeError' });
    expect(importRuntime).not.toHaveBeenCalled();

    chromiumVersion = '126.0.6478.185';
    const current = loader.load();
    expect(loader.load()).toBe(current);
    await expect(current).resolves.toMatchObject({ version: PDFJS_VERSION });
    expect(importRuntime).toHaveBeenCalledOnce();
    expect(activeUrls).toHaveLength(1);
    loader.dispose();
    expect(activeUrls).toHaveLength(0);
  });

  it('loads the packaged runtime through the default import boundary', async () => {
    const { createObjectURL } = stubWorkerUrls();
    const loader = new PdfRuntimeLoader();

    await expect(loader.load()).resolves.toMatchObject({ version: PDFJS_VERSION });

    expect(createObjectURL).toHaveBeenCalledOnce();
    loader.dispose();
  });

  it('creates one worker URL only on first load and revokes it on dispose', async () => {
    beginPluginActivation();
    endPluginActivation();
    const { createObjectURL, revokeObjectURL } = stubWorkerUrls();
    const importRuntime = vi.fn(async () => runtimeDependencies());
    const loader = new PdfRuntimeLoader(importRuntime);

    expect(createObjectURL).not.toHaveBeenCalled();

    const [left, right] = await Promise.all([loader.load(), loader.load()]);

    expect(left).toBe(right);
    expect(left.version).toBe(PDFJS_VERSION);
    expect(importRuntime).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(readerPerformanceSnapshot().counters).toMatchObject({
      blobsCreated: 1,
      gzipDecodes: 1,
      pdfImports: 1,
      pdfRuntimeLoads: 1,
      workerUrlsActive: 1,
    });

    loader.dispose();
    loader.dispose();

    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-worker');
    expect(readerPerformanceSnapshot().counters.workerUrlsActive).toBe(0);
  });

  it('clears a failed single-flight load so retry can load again', async () => {
    stubWorkerUrls();
    const importRuntime = vi
      .fn()
      .mockRejectedValueOnce(new Error('import failed'))
      .mockResolvedValueOnce(runtimeDependencies());
    const loader = new PdfRuntimeLoader(importRuntime);

    await expect(loader.load()).rejects.toThrow('import failed');
    await expect(loader.load()).resolves.toMatchObject({ version: PDFJS_VERSION });

    expect(importRuntime).toHaveBeenCalledTimes(2);
    loader.dispose();
  });

  it('recovers when worker URL allocation reports renderer memory pressure', async () => {
    const activeUrls = new Set<string>();
    const createObjectURL = vi
      .fn<() => string>()
      .mockImplementationOnce(() => {
        throw new DOMException('Renderer allocation pressure.', 'QuotaExceededError');
      })
      .mockImplementationOnce(() => {
        activeUrls.add('blob:pdf-worker-retry');
        return 'blob:pdf-worker-retry';
      });
    vi.stubGlobal('URL', {
      createObjectURL,
      revokeObjectURL: vi.fn((url: string) => activeUrls.delete(url)),
    });
    const loader = new PdfRuntimeLoader(async () => runtimeDependencies());

    await expect(loader.load()).rejects.toMatchObject({ name: 'QuotaExceededError' });
    await expect(loader.load()).resolves.toMatchObject({ version: PDFJS_VERSION });

    expect(createObjectURL).toHaveBeenCalledTimes(2);
    loader.dispose();
    expect(activeUrls).toHaveLength(0);
  });

  it('revokes a worker URL created after dispose wins an in-flight race', async () => {
    beginPluginActivation();
    endPluginActivation();
    const { revokeObjectURL } = stubWorkerUrls();
    const imports = deferred<ReturnType<typeof runtimeDependencies>>();
    const loader = new PdfRuntimeLoader(() => imports.promise);

    const loading = loader.load();
    loader.dispose();
    imports.resolve(runtimeDependencies());

    await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-worker');
    expect(readerPerformanceSnapshot().counters.workerUrlsActive).toBe(0);
    expect(
      readerPerformanceSnapshot().marks.filter(({ name }) => name === 'worker-revoked'),
    ).toHaveLength(1);
  });

  it('rejects when dispose wins after the worker URL is installed but before load settles', async () => {
    const activeUrls = new Set<string>();
    const revokeObjectURL = vi.fn((url: string) => activeUrls.delete(url));
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => {
        activeUrls.add('blob:pdf-worker');
        queueMicrotask(() => {
          loader.dispose();
        });
        return 'blob:pdf-worker';
      }),
      revokeObjectURL,
    });
    const loader = new PdfRuntimeLoader(async () => runtimeDependencies());

    await expect(loader.load()).rejects.toMatchObject({ name: 'AbortError' });

    expect(activeUrls).toHaveLength(0);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-worker');
  });

  it('settles through one guarded stage while preserving an immediate next generation', async () => {
    const catchPromise = vi.spyOn(Promise.prototype, 'catch');
    const activeUrls = new Set<string>();
    const firstImports = deferred<ReturnType<typeof runtimeDependencies>>();
    const secondImports = deferred<ReturnType<typeof runtimeDependencies>>();
    const importRuntime = vi
      .fn()
      .mockReturnValueOnce(firstImports.promise)
      .mockReturnValueOnce(secondImports.promise);
    let sequence = 0;
    const state: { currentLoad?: Promise<unknown> } = {};
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => {
        const workerUrl = `blob:pdf-worker-${sequence}`;
        sequence += 1;
        activeUrls.add(workerUrl);
        if (sequence === 1) {
          queueMicrotask(() => {
            loader.dispose();
            state.currentLoad = loader.load();
          });
        }
        return workerUrl;
      }),
      revokeObjectURL: vi.fn((url: string) => activeUrls.delete(url)),
    });
    const loader = new PdfRuntimeLoader(importRuntime);

    const staleLoad = loader.load();
    expect(catchPromise).not.toHaveBeenCalled();
    firstImports.resolve(runtimeDependencies());

    await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' });
    expect(loader.load()).toBe(state.currentLoad);
    expect(activeUrls).toHaveLength(0);

    secondImports.resolve(runtimeDependencies());
    await expect(state.currentLoad).resolves.toMatchObject({ version: PDFJS_VERSION });
    expect(activeUrls).toHaveLength(1);
    loader.dispose();
    expect(activeUrls).toHaveLength(0);
  });

  it('does not let a stale failed load erase an immediate reload', async () => {
    const { activeUrls } = stubWorkerUrls();
    const firstImports = deferred<ReturnType<typeof runtimeDependencies>>();
    const secondImports = deferred<ReturnType<typeof runtimeDependencies>>();
    const importRuntime = vi
      .fn()
      .mockReturnValueOnce(firstImports.promise)
      .mockReturnValueOnce(secondImports.promise);
    const loader = new PdfRuntimeLoader(importRuntime);

    const staleLoad = loader.load();
    loader.dispose();
    const currentLoad = loader.load();
    firstImports.reject(new Error('stale import failed'));

    await expect(staleLoad).rejects.toThrow('stale import failed');
    expect(loader.load()).toBe(currentLoad);

    secondImports.resolve(runtimeDependencies());
    await expect(currentLoad).resolves.toMatchObject({ version: PDFJS_VERSION });
    expect(activeUrls).toHaveLength(1);

    loader.dispose();
    expect(activeUrls).toHaveLength(0);
  });

  it('revokes a worker URL when the imported PDF.js version does not match', async () => {
    const { activeUrls, revokeObjectURL } = stubWorkerUrls();
    const loader = new PdfRuntimeLoader(async () => runtimeDependencies('6.2.109'));

    await expect(loader.load()).rejects.toThrow('Unexpected PDF.js 6.2.109');

    expect(activeUrls).toHaveLength(0);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-worker');
  });
});
