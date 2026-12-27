import type { TFile, Vault } from 'obsidian';
import { App, TFile as MockTFile } from 'obsidian-test-mocks/obsidian';
import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentViewport } from '../../document-core/document.js';
import { DocumentOpenError } from '../../document-core/errors.js';
import {
  beginPluginActivation,
  endPluginActivation,
  readerPerformanceSnapshot,
} from '../../reader-performance.js';
import { PdfDocumentAdapter } from './pdf-adapter.js';
import { PdfBinaryDataFactory, type PdfRuntime, PdfRuntimeLoader } from './pdf-runtime.js';
import { PdfDocumentSession, type PdfViewportFactory } from './pdf-session.js';

function file(path: string): TFile {
  const app = App.createConfigured__({ files: { [path]: '' } });
  const source = app.vault.getAbstractFileByPath(path);
  if (!(source instanceof MockTFile)) throw new Error(`Expected a test file at ${path}.`);
  return source.asOriginalType2__();
}

interface Deferred<T> {
  promise: Promise<T>;
  reject: (reason?: unknown) => void;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    reject = rejectPromise;
    resolve = resolvePromise;
  });
  return { promise, reject, resolve };
}

function rejectedWith<T>(reason: unknown): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    Reflect.apply(reject, undefined, [reason]);
  });
}

function pdf(overrides: Partial<PDFDocumentProxy> = {}): PDFDocumentProxy {
  return {
    fingerprints: ['fingerprint', null],
    numPages: 3,
    isPureXfa: false,
    getPermissions: vi.fn(async () => null),
    getSignatures: vi.fn(async () => null),
    getOutline: vi.fn(async () => []),
    getDestination: vi.fn(async () => null),
    getPageIndex: vi.fn(async () => 0),
    getPage: vi.fn(),
    cleanup: vi.fn(async () => undefined),
    loadingTask: { destroy: vi.fn(async () => undefined) },
    ...overrides,
  } as unknown as PDFDocumentProxy;
}

function adapterFixture(options: {
  lazyPages?: boolean;
  desktop?: boolean;
  destroyFailure?: unknown;
  pdf?: PDFDocumentProxy;
  loadFailure?: unknown;
  loadingPromise?: Promise<PDFDocumentProxy>;
}) {
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  const vault = { readBinary: vi.fn(async () => bytes) } as unknown as Pick<Vault, 'readBinary'>;
  const destroy = vi.fn(async () => undefined);
  if (options.destroyFailure !== undefined) destroy.mockRejectedValue(options.destroyFailure);
  let defaultLoadingPromise: Promise<PDFDocumentProxy>;
  if (options.loadFailure === undefined) {
    defaultLoadingPromise = Promise.resolve(options.pdf ?? pdf());
  } else {
    defaultLoadingPromise = rejectedWith(options.loadFailure);
  }
  const loadingPromise = options.loadingPromise ?? defaultLoadingPromise;
  const getDocument = vi.fn(() => ({ promise: loadingPromise, destroy }));
  const runtime = {
    pdfjsLib: { getDocument, PermissionFlag: { MODIFY_CONTENTS: 0x08 } },
    pdfjsViewer: {},
    version: '6.2.108',
  } as unknown as PdfRuntime;
  const runtimeLoader = {
    load: vi.fn(async () => runtime),
  } as unknown as Pick<PdfRuntimeLoader, 'load'>;
  const viewportFactory = vi.fn<PdfViewportFactory>();
  return {
    adapter: new PdfDocumentAdapter(vault, runtimeLoader, viewportFactory, {
      lazyPages: options.lazyPages ?? false,
      desktop: options.desktop ?? false,
    }),
    bytes,
    destroy,
    getDocument,
    vault,
    viewportFactory,
  };
}

function positionFixture(value: string, document = pdf()) {
  const saveWithReadingPosition = vi.fn(async () => new Uint8Array([5, 6, 7]));
  Object.assign(document, {
    getMetadata: async () => ({ info: { Custom: new Map([['ReadingPosition', value]]) } }),
    saveWithReadingPosition,
  });
  const fixture = adapterFixture({ pdf: document });
  let onDirty: ((dirty: boolean) => void) | null = null;
  const save = vi.fn(async () => new Uint8Array([9]));
  const viewport = {
    annotationEditor: {
      onDirty(listener: (dirty: boolean) => void) {
        onDirty = listener;
        return () => {
          onDirty = null;
        };
      },
      save,
    },
    readingAnchor: { pageIndex: 2 },
  };
  fixture.viewportFactory.mockReturnValue(viewport as unknown as DocumentViewport);
  const open = async (signal: AbortSignal) => {
    const session = await fixture.adapter.open(file('Books/Guide.pdf'), signal);
    if (!(session instanceof PdfDocumentSession)) throw new Error('Expected PDF session');
    return session;
  };
  return { open, edit: () => onDirty?.(true), save, saveWithReadingPosition };
}

describe('PdfDocumentAdapter', () => {
  it('exposes the opening position and saves the viewport anchor with compatible extra fields', async () => {
    const { open, edit, save, saveWithReadingPosition } = positionFixture(
      '{"version":1,"page":2,"y":32,"extra":7}',
    );
    const { signal } = new AbortController();
    const session = await open(signal);
    expect(session.initialReadingPosition).toEqual({
      pageIndex: 1,
      coordinateSpace: 'page-points-top-left',
      y: 32,
    });
    await session.createViewport();
    const native = session.createNativeEditableSession(vi.fn());
    if (native === null) throw new Error('Expected writable PDF');
    native.queueReadingPosition?.();
    const prepared = await native.prepare(native.pendingRevision, signal);
    expect(prepared.bytes).toEqual(new Uint8Array([5, 6, 7]));
    expect(saveWithReadingPosition).toHaveBeenCalledWith('{"version":1,"page":3,"extra":7}', true);
    await native.commit(prepared, native.baseToken);
    edit();
    await native.prepare(native.pendingRevision, signal);
    expect(save).toHaveBeenCalledWith(signal, '{"version":1,"page":3,"extra":7}');
    await session.close();
  });

  it('keeps unsupported position versions intact when the viewport moves', async () => {
    const { open, edit, save } = positionFixture('{"version":2,"page":2}');
    const { signal } = new AbortController();
    const session = await open(signal);
    expect(session.initialReadingPosition).toBeNull();
    await session.createViewport();
    const native = session.createNativeEditableSession(vi.fn());
    if (native === null) throw new Error('Expected writable PDF');
    native.queueReadingPosition?.();
    expect(native.isDirty).toBe(false);
    edit();
    await native.prepare(native.pendingRevision, signal);
    expect(save).toHaveBeenCalledWith(signal, undefined);
    await session.close();
  });

  it('cancels a pending metadata read without waiting for the worker response', async () => {
    const pending = deferred<Awaited<ReturnType<PDFDocumentProxy['getMetadata']>>>();
    const getMetadata = vi.fn(() => pending.promise);
    const { adapter, destroy } = adapterFixture({ pdf: pdf({ getMetadata }) });
    const controller = new AbortController();
    const opening = adapter.open(file('Books/Guide.pdf'), controller.signal);
    await vi.waitFor(() => {
      expect(getMetadata).toHaveBeenCalledOnce();
    });
    controller.abort();
    await expect(opening).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    expect(destroy).toHaveBeenCalledOnce();
    pending.reject(new Error('Worker destroyed'));
  });

  it('refuses an unsupported renderer before reading a vault PDF or starting a worker', async () => {
    beginPluginActivation();
    endPluginActivation();
    const readBinary = vi.fn(async () => new ArrayBuffer(0));
    const importRuntime = vi.fn(async () => {
      throw new Error('Runtime imports must not run for an unsupported renderer.');
    });
    const loader = new PdfRuntimeLoader(importRuntime, () => '120.0.6099.291');
    const viewportFactory = vi.fn() as unknown as PdfViewportFactory;
    const adapter = new PdfDocumentAdapter({ readBinary }, loader, viewportFactory);

    const expectedCause: unknown = expect.objectContaining({ name: 'UnsupportedPdfRuntimeError' });
    const expectedMessage: unknown = expect.stringContaining('installer 1.13.4');
    await expect(
      adapter.open(file('Guide.pdf'), new AbortController().signal),
    ).rejects.toMatchObject({
      name: 'DocumentOpenError',
      path: 'Guide.pdf',
      cause: expectedCause,
      message: expectedMessage,
    });

    expect(readBinary).not.toHaveBeenCalled();
    expect(importRuntime).not.toHaveBeenCalled();
    expect(viewportFactory).not.toHaveBeenCalled();
    expect(readerPerformanceSnapshot().counters).toMatchObject({
      blobsCreated: 0,
      gzipDecodes: 0,
      pdfImports: 0,
      workersStarted: 0,
      workerUrlsActive: 0,
    });
    loader.dispose();
  });

  it('supports PDF extensions case-insensitively', () => {
    const { adapter } = adapterFixture({});

    expect(adapter.supports(file('Books/Guide.PDF'))).toBe(true);
    expect(adapter.supports(file('Books/Guide.epub'))).toBe(false);
  });

  it('keeps offscreen page initialization lazy on mobile', async () => {
    const fixture = adapterFixture({ lazyPages: true });
    const session = await fixture.adapter.open(
      file('Books/Guide.pdf'),
      new AbortController().signal,
    );
    expect(fixture.getDocument).toHaveBeenCalledWith(
      expect.objectContaining({ disableAutoFetch: true }),
    );
    await session.close();
  });

  it('loads PDF bytes through Vault.readBinary and passes them to PDF.js', async () => {
    const fixture = adapterFixture({});
    const source = file('Books/Guide.pdf');

    await fixture.adapter.open(source, AbortSignal.timeout(1_000));

    expect(fixture.vault.readBinary).toHaveBeenCalledWith(source);
    expect(fixture.getDocument).toHaveBeenCalledWith({
      data: fixture.bytes,
      BinaryDataFactory: PdfBinaryDataFactory,
      useWorkerFetch: false,
    });
    expect(fixture.destroy).not.toHaveBeenCalled();
  });

  it('reopens saved bytes with bundled PDF.js and always cleans up the verification task', async () => {
    const cleanup = vi.fn(async () => undefined);
    const destroy = vi.fn(async () => undefined);
    const getDownloadInfo = vi.fn(async () => ({ length: 3 }));
    const document = pdf({ cleanup, getDownloadInfo });
    const fixture = adapterFixture({ pdf: document });
    fixture.getDocument.mockReturnValueOnce({
      promise: Promise.resolve(document),
      destroy,
    });
    const savedBytes = new Uint8Array([1, 2, 3]);

    await fixture.adapter.verifySavedBytes(savedBytes, new AbortController().signal);

    expect(fixture.getDocument).toHaveBeenCalledWith({ data: savedBytes });
    expect(getDownloadInfo).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('destroys failed verification loading tasks and refuses already-aborted verification', async () => {
    const fixture = adapterFixture({});
    const destroy = vi.fn(async () => undefined);
    fixture.getDocument.mockReturnValueOnce({
      promise: Promise.reject(new Error('invalid saved PDF')),
      destroy,
    });

    await expect(
      fixture.adapter.verifySavedBytes(new Uint8Array([9]), new AbortController().signal),
    ).rejects.toThrow('invalid saved PDF');
    expect(destroy).toHaveBeenCalledOnce();
    await expect(
      fixture.adapter.verifySavedBytes(new Uint8Array([9]), AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('destroys verification loading tasks when cleanup throws and preserves the primary failure', async () => {
    const primary = new Error('download info rejected');
    const cleanupFailure = new Error('cleanup rejected');
    const cleanup = vi.fn(async () => Promise.reject(cleanupFailure));
    const destroy = vi.fn(async () => undefined);
    const document = pdf({
      cleanup,
      getDownloadInfo: vi.fn(async () => Promise.reject(primary)),
    });
    const fixture = adapterFixture({ pdf: document });
    fixture.getDocument.mockReturnValueOnce({ promise: Promise.resolve(document), destroy });

    await expect(
      fixture.adapter.verifySavedBytes(new Uint8Array([1]), new AbortController().signal),
    ).rejects.toBe(primary);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('reports cleanup and loading-task destruction failures after successful verification', async () => {
    const cleanup = vi.fn(async () => rejectedWith('raw cleanup failure'));
    const document = pdf({ cleanup, getDownloadInfo: vi.fn(async () => ({ length: 1 })) });
    const cleanupFixture = adapterFixture({ pdf: document });
    cleanupFixture.getDocument.mockReturnValueOnce({
      promise: Promise.resolve(document),
      destroy: vi.fn(async () => undefined),
    });
    await expect(
      cleanupFixture.adapter.verifySavedBytes(new Uint8Array([1]), new AbortController().signal),
    ).rejects.toMatchObject({ message: 'PDF cleanup failed.', cause: 'raw cleanup failure' });

    const destroyFailure = new Error('destroy rejected');
    const destroy = vi.fn(async () => Promise.reject(destroyFailure));
    const successful = pdf({ getDownloadInfo: vi.fn(async () => ({ length: 1 })) });
    const destroyFixture = adapterFixture({ pdf: successful });
    destroyFixture.getDocument.mockReturnValueOnce({
      promise: Promise.resolve(successful),
      destroy,
    });
    await expect(
      destroyFixture.adapter.verifySavedBytes(new Uint8Array([1]), new AbortController().signal),
    ).rejects.toBe(destroyFailure);
  });

  it.each([
    {
      name: 'signed',
      document: pdf({ getSignatures: vi.fn(async () => [{}]) }),
      code: 'signed-document',
    },
    {
      name: 'pure XFA',
      document: pdf({ isPureXfa: true }),
      code: 'pure-xfa',
    },
    {
      name: 'permission-restricted',
      document: pdf({ getPermissions: vi.fn(async () => new Set([0x04, 0x10])) }),
      code: 'permission-restricted',
    },
  ])('opens a $name document without annotation writing', async ({ document, code }) => {
    const { open } = positionFixture('{"version":1,"page":2}', document);

    const session = await open(AbortSignal.timeout(1_000));

    expect(session.initialReadingPosition).toEqual({ pageIndex: 1 });
    await session.createViewport();
    expect(session.createNativeEditableSession(vi.fn())).toBeNull();
    expect(session.capabilities.has('annotation-write')).toBe(false);
    expect(session).toMatchObject({
      annotationCapabilities: { readOnlyReason: { code } },
      editingCapabilities: {
        mutation: { available: false, reason: { code } },
        create: {
          highlight: { available: false, reason: { code } },
          ink: { available: false, reason: { code } },
          'free-text': { available: false, reason: { code } },
        },
      },
    });
  });

  it.each([
    [Object.assign(new Error('cancelled'), { name: 'AbortError' }), 'DocumentCancelledError'],
    [
      Object.assign(new Error('password needed'), { name: 'PasswordException', code: 1 }),
      'DocumentPasswordError',
    ],
    [
      Object.assign(new Error('password wrong'), { name: 'PasswordException', code: 2 }),
      'DocumentPasswordError',
    ],
    [
      Object.assign(new Error('bad bytes'), { name: 'InvalidPDFException' }),
      'InvalidDocumentError',
    ],
    [new Error('worker failed'), 'DocumentOpenError'],
  ])('maps %s without collapsing the typed cause', async (cause, expectedName) => {
    const { adapter } = adapterFixture({ loadFailure: cause });

    const opening = adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000));

    await expect(opening).rejects.toMatchObject({
      name: expectedName,
      path: 'Guide.pdf',
      cause,
    });
  });

  it('maps vault failures to a typed document open error', async () => {
    const fixture = adapterFixture({});
    const cause = new Error('disk read failed');
    fixture.vault.readBinary = vi.fn(async () => {
      throw cause;
    });

    await expect(
      fixture.adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000)),
    ).rejects.toEqual(expect.objectContaining({ name: 'DocumentOpenError', cause }));
  });

  it('aborts promptly during PDF.js loading and destroys the loading task', async () => {
    const pending = deferred<PDFDocumentProxy>();
    const fixture = adapterFixture({ loadingPromise: pending.promise });
    const controller = new AbortController();

    const opening = fixture.adapter.open(file('Guide.pdf'), controller.signal);
    await vi.waitFor(() => {
      expect(fixture.getDocument).toHaveBeenCalledOnce();
    });
    controller.abort();

    await expect(opening).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    expect(fixture.destroy).toHaveBeenCalledOnce();
    pending.resolve(pdf());
  });

  it('aborts promptly during annotation capability resolution and destroys the loading task', async () => {
    const permissions = deferred<Set<number> | null>();
    const fixture = adapterFixture({
      pdf: pdf({ getPermissions: vi.fn(() => permissions.promise) }),
    });
    const controller = new AbortController();

    const opening = fixture.adapter.open(file('Guide.pdf'), controller.signal);
    await vi.waitFor(() => {
      expect(fixture.getDocument).toHaveBeenCalledOnce();
    });
    controller.abort();

    await expect(opening).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    expect(fixture.destroy).toHaveBeenCalledOnce();
    permissions.resolve(null);
  });

  it('destroys instead of transferring ownership when abort wins session construction', async () => {
    const controller = new AbortController();
    const document = pdf();
    Object.defineProperty(document, 'fingerprints', {
      configurable: true,
      get: () => {
        controller.abort();
        return ['fingerprint', null];
      },
    });
    const fixture = adapterFixture({ pdf: document });

    await expect(fixture.adapter.open(file('Guide.pdf'), controller.signal)).rejects.toMatchObject({
      name: 'DocumentCancelledError',
    });
    expect(fixture.destroy).toHaveBeenCalledOnce();
  });

  it('preserves a non-Error PDF.js loading rejection as the typed cause', async () => {
    const { adapter } = adapterFixture({ loadFailure: 'raw loading rejection' });

    await expect(adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000))).rejects.toMatchObject(
      { name: 'DocumentOpenError', cause: 'raw loading rejection' },
    );
  });

  it.each([new Error('permission worker failed'), 'raw permission rejection'])(
    'preserves an annotation capability rejection as the typed cause: %s',
    async (cause) => {
      const fixture = adapterFixture({
        pdf: pdf({ getPermissions: vi.fn(() => rejectedWith<Set<number> | null>(cause)) }),
      });

      await expect(
        fixture.adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000)),
      ).rejects.toMatchObject({ name: 'DocumentOpenError', cause });
      expect(fixture.destroy).toHaveBeenCalledOnce();
    },
  );

  it('destroys once when signatures reject during capability resolution', async () => {
    const cause = new Error('signature worker failed');
    const fixture = adapterFixture({
      pdf: pdf({ getSignatures: vi.fn(() => rejectedWith<object[] | null>(cause)) }),
    });

    await expect(
      fixture.adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000)),
    ).rejects.toMatchObject({ name: 'DocumentOpenError', cause });
    expect(fixture.destroy).toHaveBeenCalledOnce();
  });

  it('keeps capability failure primary when owned loading-task destruction rejects', async () => {
    const cause = new Error('permission worker failed');
    const destroyFailure = new Error('destroy failed');
    const fixture = adapterFixture({
      destroyFailure,
      pdf: pdf({ getPermissions: vi.fn(() => rejectedWith<Set<number> | null>(cause)) }),
    });

    await expect(
      fixture.adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000)),
    ).rejects.toMatchObject({ name: 'DocumentOpenError', cause });
    expect(fixture.destroy).toHaveBeenCalledOnce();
  });

  it('keeps cancellation primary when destroying an aborted loading task also fails', async () => {
    const pending = deferred<PDFDocumentProxy>();
    const fixture = adapterFixture({ loadingPromise: pending.promise });
    fixture.destroy.mockRejectedValueOnce(new Error('destroy failed'));
    const controller = new AbortController();

    const opening = fixture.adapter.open(file('Guide.pdf'), controller.signal);
    await vi.waitFor(() => {
      expect(fixture.getDocument).toHaveBeenCalledOnce();
    });
    controller.abort('non-error abort reason');

    await expect(opening).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    pending.resolve(pdf());
  });

  it('cancels and destroys loading when abort wins the settlement window', async () => {
    const pending = deferred<PDFDocumentProxy>();
    const fixture = adapterFixture({ loadingPromise: pending.promise });
    const controller = new AbortController();

    const opening = fixture.adapter.open(file('Guide.pdf'), controller.signal);
    await vi.waitFor(() => {
      expect(fixture.getDocument).toHaveBeenCalledOnce();
    });
    pending.resolve(pdf());
    queueMicrotask(() => {
      controller.abort();
    });

    await expect(opening).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    expect(fixture.destroy).toHaveBeenCalledOnce();
  });

  it('rejects an already-aborted open as a typed cancellation', async () => {
    const fixture = adapterFixture({});
    const signal = AbortSignal.abort();

    await expect(fixture.adapter.open(file('Guide.pdf'), signal)).rejects.toMatchObject({
      name: 'DocumentCancelledError',
    });
    expect(fixture.vault.readBinary).not.toHaveBeenCalled();
  });

  it('uses concise retry guidance without exposing the upstream error message', async () => {
    const secret = new Error('secret PDF bytes appeared here');
    const { adapter } = adapterFixture({ loadFailure: secret });

    const opening = adapter.open(file('Guide.pdf'), AbortSignal.timeout(1_000));

    await expect(opening).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof DocumentOpenError &&
        error.message === 'Could not open this PDF. Try again.' &&
        !error.message.includes(secret.message)
      );
    });
  });
});

it.each([true, false])(
  'offers OCR for writable desktop sessions only (desktop=%s)',
  async (desktop) => {
    const { adapter } = adapterFixture({ desktop });
    const session = await adapter.open(file('Test.pdf'), new AbortController().signal);
    expect(session.capabilities.has('ocr')).toBe(desktop);
    expect(session.ocr !== undefined).toBe(desktop);
    await session.close();
  },
);
