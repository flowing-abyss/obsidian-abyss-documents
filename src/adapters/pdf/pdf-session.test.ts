import type { TFile } from 'obsidian';
import { App, TFile as MockTFile } from 'obsidian-test-mocks/obsidian';
import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentAnnotation } from '../../document-core/annotations.js';
import type { DocumentViewport } from '../../document-core/document.js';
import { DocumentPasswordError } from '../../document-core/errors.js';
import type { BaseToken } from '../../document-core/save-coordinator.js';
import type { PdfAnnotationCapabilities } from './pdf-annotation-capabilities.js';
import type { PdfAnnotationEditor } from './pdf-annotation-editor.js';
import type { PdfRuntime } from './pdf-runtime.js';
import { PdfDocumentSession, type PdfViewportFactory } from './pdf-session.js';
import type { PdfTextSearch } from './pdf-text-search.js';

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

function file(path: string): TFile {
  const app = App.createConfigured__({ files: { [path]: '' } });
  const source = app.vault.getAbstractFileByPath(path);
  if (!(source instanceof MockTFile)) throw new Error(`Expected a test file at ${path}.`);
  return source.asOriginalType2__();
}

function pdf(overrides: Partial<PDFDocumentProxy> = {}): PDFDocumentProxy {
  return {
    fingerprints: ['primary-fingerprint', 'modified-fingerprint'],
    numPages: 3,
    getOutline: vi.fn(async () => [
      {
        title: 'Chapter 1',
        dest: [{ num: 7, gen: 0 }, { name: 'Fit' }],
        items: [],
      },
    ]),
    getDestination: vi.fn(async () => null),
    getPageIndex: vi.fn(async () => 2),
    getPage: vi.fn(async () => ({
      getTextContent: vi.fn(async () => ({ items: [], styles: {}, lang: null })),
    })),
    cleanup: vi.fn(async () => undefined),
    loadingTask: { destroy: vi.fn(async () => undefined) },
    ...overrides,
  } as unknown as PDFDocumentProxy;
}

function viewport(): DocumentViewport {
  return {
    pageCount: 3,
    mount: vi.fn(async () => undefined),
    goTo: vi.fn(async () => undefined),
    setScale: vi.fn(),
    stepScale: vi.fn(),
    setLayout: vi.fn(),
    setReadingColors: vi.fn(),
    search: vi.fn(),
    searchAgain: vi.fn(),
    selectSearchHit: vi.fn(async () => undefined),
    onEvent: vi.fn(() => () => undefined),
    focus: vi.fn(),
    destroy: vi.fn(async () => undefined),
  };
}

function outlineNode(dest: string): Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number] {
  return {
    title: 'Chapter 1',
    bold: false,
    italic: false,
    color: new Uint8ClampedArray([0, 0, 0]),
    dest,
    url: null,
    unsafeUrl: undefined,
    newWindow: undefined,
    count: undefined,
    items: [],
  };
}

function sessionFixture(overrides: Partial<PDFDocumentProxy> = {}) {
  const cleanup = vi.fn(async () => undefined);
  const destroy = vi.fn(async () => undefined);
  const document = pdf({
    cleanup,
    loadingTask: { destroy } as unknown as PDFDocumentProxy['loadingTask'],
    ...overrides,
  });
  const createdViewport = viewport();
  const viewportFactory = vi.fn(
    async (
      _pdf: PDFDocumentProxy,
      _pdfjsViewer: PdfRuntime['pdfjsViewer'],
      _search: PdfTextSearch,
      _context: Parameters<PdfViewportFactory>[3],
    ) => createdViewport,
  ) satisfies PdfViewportFactory;
  const pdfjsViewer = {} as PdfRuntime['pdfjsViewer'];
  const annotationCapabilities = {
    editing: {} as never,
    readOnlyReason: null,
    types: {} as never,
  } satisfies PdfAnnotationCapabilities;
  const session = new PdfDocumentSession(file('Books/Guide.pdf'), document, pdfjsViewer, {
    annotationCapabilities,
    viewportFactory,
  });
  return {
    annotationCapabilities,
    cleanup,
    createdViewport,
    destroy,
    document,
    pdfjsViewer,
    session,
    viewportFactory,
  };
}

describe('PdfDocumentSession', () => {
  it('lists PDF annotations through the public page mapper', async () => {
    const getAnnotations = vi.fn(async () => [
      { annotationType: 1, id: 'note', rect: [0, 0, 1, 1] },
    ]);
    const { session } = sessionFixture({
      numPages: 1,
      getPage: vi.fn(async () => ({ getAnnotations, view: [0, 0, 600, 800] })) as never,
    });
    const batches: unknown[] = [];
    await session.listAnnotations(new AbortController().signal, (batch) => batches.push(...batch));
    expect(batches).toHaveLength(1);
  });

  it('emits readable pages but rejects an incomplete list before it can be cached', async () => {
    const cause = new Error('annotation worker failed');
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { session } = sessionFixture({
      numPages: 3,
      getPage: vi.fn(async (pageNumber: number) => {
        if (pageNumber === 2) throw cause;
        return {
          getAnnotations: vi.fn(async () => [
            { annotationType: 9, id: `highlight-${String(pageNumber)}`, rect: [0, 0, 1, 1] },
          ]),
          view: [0, 0, 600, 800],
        };
      }) as never,
    });
    const annotations: DocumentAnnotation[] = [];

    await expect(
      session.listAnnotations(new AbortController().signal, (batch) => {
        annotations.push(...batch);
      }),
    ).rejects.toThrow(/page 2/u);

    expect(annotations.map(({ identity }) => identity)).toEqual([
      { kind: 'stable', id: 'highlight-1', linkId: null },
      { kind: 'stable', id: 'highlight-3', linkId: null },
    ]);
    expect(diagnostic).toHaveBeenCalledWith('[abyss-documents] Could not read PDF annotations', {
      pageNumber: 2,
      cause,
    });
  });

  it('maps owned annotation cancellation at the session boundary', async () => {
    const { session } = sessionFixture();

    const controller = new AbortController();
    controller.abort();
    await expect(session.listAnnotations(controller.signal, () => undefined)).rejects.toMatchObject(
      { name: 'DocumentCancelledError' },
    );
  });

  it('rejects annotation listing after the session closes', async () => {
    const { session } = sessionFixture();
    await session.close();
    await expect(
      session.listAnnotations(new AbortController().signal, () => undefined),
    ).rejects.toMatchObject({ name: 'DocumentCancelledError' });
  });
  it('exposes the PDF descriptor and native annotation writer capability', () => {
    const { session } = sessionFixture();

    expect(session.descriptor).toEqual({
      path: 'Books/Guide.pdf',
      name: 'Guide.pdf',
      fingerprint: 'primary-fingerprint',
      pageCount: 3,
    });
    expect(session.capabilities).toEqual(
      new Set([
        'page-previews',
        'page-navigation',
        'zoom',
        'page-layout',
        'reading-colors',
        'outline',
        'text-search',
        'text-selection',
        'selection-translation',
        'existing-annotations',
        'annotation-write',
      ]),
    );
  });

  it('falls back to the source path fingerprint and omits writing for a read-only PDF', () => {
    const fixture = sessionFixture({ fingerprints: [] });
    const annotationCapabilities: PdfAnnotationCapabilities = {
      ...fixture.annotationCapabilities,
      readOnlyReason: {
        code: 'permission-restricted',
        message: 'This PDF is locked.',
      },
    };
    const configured = new PdfDocumentSession(
      file('Books/Guide.pdf'),
      fixture.document,
      fixture.pdfjsViewer,
      { annotationCapabilities, viewportFactory: fixture.viewportFactory },
    );

    expect(configured.descriptor.fingerprint).toBe('Books/Guide.pdf');
    expect(configured.capabilities.has('annotation-write')).toBe(false);
  });

  it('maps outline destinations through the public PDF.js APIs', async () => {
    const { session } = sessionFixture();

    await expect(session.getOutline()).resolves.toEqual([
      { id: 'outline-0', label: 'Chapter 1', target: { pageIndex: 2 }, children: [] },
    ]);
  });

  it('enriches outline failures without collapsing the cause', async () => {
    const cause = new Error('outline worker failed');
    const { session } = sessionFixture({
      getOutline: vi.fn(async () => {
        throw cause;
      }),
    });

    await expect(session.getOutline()).rejects.toMatchObject({
      name: 'DocumentOpenError',
      path: 'Books/Guide.pdf',
      cause,
    });
  });

  it('cancels an outline whose destination resolves after the session closes', async () => {
    const destination = deferred<unknown[] | null>();
    const getDestination = vi.fn(() => destination.promise);
    const { session } = sessionFixture({
      getDestination,
      getOutline: vi.fn(async () => [outlineNode('chapter-one')]),
    });

    const reading = session.getOutline();
    await vi.waitFor(() => {
      expect(getDestination).toHaveBeenCalledOnce();
    });
    await session.close();
    destination.resolve([{ num: 7, gen: 0 }, { name: 'Fit' }]);

    await expect(reading).rejects.toMatchObject({ name: 'DocumentCancelledError' });
  });

  it('maps a PDF.js destination abort to an owned cancellation', async () => {
    const cause = Object.assign(new Error('worker stopped'), { name: 'AbortException' });
    const { session } = sessionFixture({
      getDestination: vi.fn(async () => {
        throw cause;
      }),
      getOutline: vi.fn(async () => [outlineNode('chapter-one')]),
    });

    await expect(session.getOutline()).rejects.toMatchObject({
      name: 'DocumentCancelledError',
      cause,
    });
  });

  it('passes one session-owned text search service to every created viewport', async () => {
    const { annotationCapabilities, document, pdfjsViewer, session, viewportFactory } =
      sessionFixture();

    await session.createViewport();
    await session.createViewport();

    expect(viewportFactory).toHaveBeenCalledTimes(2);
    expect(viewportFactory.mock.calls[0]?.[0]).toBe(document);
    expect(viewportFactory.mock.calls[0]?.[1]).toBe(pdfjsViewer);
    expect(viewportFactory.mock.calls[0]?.[2]).toBe(viewportFactory.mock.calls[1]?.[2]);
    expect(viewportFactory.mock.calls[0]?.[3]).toMatchObject({
      annotationCapabilities,
      sourcePath: 'Books/Guide.pdf',
    });
  });

  it('keeps comment suggestion services out of the PDF viewport context', async () => {
    const fixture = sessionFixture();
    const linkSuggestions = { suggest: vi.fn(() => []) };
    const annotationAccess = {
      annotationCapabilities: fixture.annotationCapabilities,
      viewportFactory: fixture.viewportFactory,
      linkSuggestions,
    } as unknown as ConstructorParameters<typeof PdfDocumentSession>[3];
    const configured = new PdfDocumentSession(
      file('Books/Guide.pdf'),
      fixture.document,
      fixture.pdfjsViewer,
      annotationAccess,
    );
    await configured.createViewport();
    expect(fixture.viewportFactory.mock.calls[0]?.[3]).toEqual({
      annotationCapabilities: fixture.annotationCapabilities,
      sourcePath: 'Books/Guide.pdf',
    });
  });

  it('maps a viewport factory failure through the session boundary', async () => {
    const cause = new Error('viewer construction failed');
    const { session, viewportFactory } = sessionFixture();
    viewportFactory.mockRejectedValue(cause);

    await expect(session.createViewport()).rejects.toMatchObject({
      name: 'DocumentOpenError',
      path: 'Books/Guide.pdf',
      cause,
    });
  });

  it('preserves an owned viewport factory failure unchanged', async () => {
    const cause = new DocumentPasswordError(
      'Books/Guide.pdf',
      'This PDF requires a password. Try again and enter the password.',
    );
    const { session, viewportFactory } = sessionFixture();
    viewportFactory.mockRejectedValue(cause);

    await expect(session.createViewport()).rejects.toBe(cause);
  });

  it('maps a PDF.js viewport factory abort to an owned cancellation', async () => {
    const cause = Object.assign(new Error('viewer worker stopped'), { name: 'AbortException' });
    const { session, viewportFactory } = sessionFixture();
    viewportFactory.mockRejectedValue(cause);

    await expect(session.createViewport()).rejects.toMatchObject({
      name: 'DocumentCancelledError',
      cause,
    });
  });

  it('returns cancellation when close wins a pending viewport factory rejection', async () => {
    const pending = deferred<DocumentViewport>();
    const cause = new Error('late factory failure');
    const { session, viewportFactory } = sessionFixture();
    viewportFactory.mockReturnValue(pending.promise);

    const creating = session.createViewport();
    await vi.waitFor(() => {
      expect(viewportFactory).toHaveBeenCalledOnce();
    });
    await session.close();
    pending.reject(cause);

    await expect(creating).rejects.toMatchObject({
      name: 'DocumentCancelledError',
      cause,
    });
  });

  it('keeps cancellation primary when a late viewport rejects destruction', async () => {
    const pending = deferred<DocumentViewport>();
    const destroyCause = new Error('late viewport destroy failed');
    const lateViewport = viewport();
    lateViewport.destroy = vi.fn(async () => {
      throw destroyCause;
    });
    const { session, viewportFactory } = sessionFixture();
    viewportFactory.mockReturnValue(pending.promise);

    const creating = session.createViewport();
    await vi.waitFor(() => {
      expect(viewportFactory).toHaveBeenCalledOnce();
    });
    await session.close();
    pending.resolve(lateViewport);

    await expect(creating).rejects.toMatchObject({
      name: 'DocumentCancelledError',
      cause: destroyCause,
    });
  });

  it('cancels and clears the session search service on close', async () => {
    const { session, viewportFactory } = sessionFixture();
    await session.createViewport();
    const search = viewportFactory.mock.calls[0]?.[2];
    if (search === undefined) throw new Error('Expected the session to create a text search.');
    const scanning = search.search('missing', new AbortController().signal, () => {});

    await session.close();

    await expect(scanning).rejects.toMatchObject({ name: 'AbortError' });
    expect(search.cachedPageCount).toBe(0);
  });

  it('cancels a pending render through destroy exactly once without running cleanup first', async () => {
    const cleanup = vi.fn(async () => {
      throw new Error('startCleanup: Page 1 is currently rendering.');
    });
    const { destroy, session } = sessionFixture({ cleanup });

    await Promise.all([session.close(), session.close()]);
    await session.close();

    expect(cleanup).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('reports the original error if the PDF loading task cannot be destroyed', async () => {
    const cause = new Error('destroy failed');
    const { destroy, session } = sessionFixture();
    destroy.mockRejectedValueOnce(cause);

    await expect(session.close()).rejects.toMatchObject({
      cause,
      name: 'DocumentOpenError',
      path: 'Books/Guide.pdf',
    });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('rejects work after close as a typed cancellation', async () => {
    const { session, viewportFactory } = sessionFixture();
    await session.close();

    await expect(session.getOutline()).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    await expect(session.createViewport()).rejects.toMatchObject({
      name: 'DocumentCancelledError',
    });
    expect(viewportFactory).not.toHaveBeenCalled();
  });

  it('creates one native editable session only after an editor viewport exists', async () => {
    const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    const nativeEditor = {
      onDirty: vi.fn(() => () => undefined),
      save: vi.fn(async () => new Uint8Array([1])),
    } as unknown as PdfAnnotationEditor;
    const createdViewport = viewport() as DocumentViewport & {
      readonly annotationEditor: PdfAnnotationEditor;
    };
    Object.assign(createdViewport, { annotationEditor: nativeEditor });
    const fixture = sessionFixture();
    fixture.viewportFactory.mockResolvedValue(createdViewport);
    const configured = new PdfDocumentSession(
      file('Books/Guide.pdf'),
      fixture.document,
      fixture.pdfjsViewer,
      {
        annotationCapabilities: fixture.annotationCapabilities,
        viewportFactory: fixture.viewportFactory,
        openedBaseToken: baseToken,
      },
    );

    expect(configured.annotationCacheKey).toContain(baseToken.sha256);
    expect(configured.descriptor.fingerprint).toBe('primary-fingerprint');
    expect(configured.createNativeEditableSession(vi.fn())).toBeNull();
    await configured.createViewport();
    const first = configured.createNativeEditableSession(vi.fn());
    expect(first).not.toBeNull();
    expect(configured.createNativeEditableSession(vi.fn())).toBe(first);
    await configured.close();
  });

  it('does not create a native editable session for a viewport without a qualified editor', async () => {
    const baseToken: BaseToken = { sha256: 'b'.repeat(64), byteSize: 4, mtime: 10 };
    const fixture = sessionFixture();
    const configured = new PdfDocumentSession(
      file('Books/Guide.pdf'),
      fixture.document,
      fixture.pdfjsViewer,
      {
        annotationCapabilities: fixture.annotationCapabilities,
        viewportFactory: fixture.viewportFactory,
        openedBaseToken: baseToken,
      },
    );

    await configured.createViewport();
    expect(configured.createNativeEditableSession(vi.fn())).toBeNull();
    await configured.close();
  });
});

it('leaves cleanup of visible PDF pages to the viewer after rendering a thumbnail', async () => {
  const page = {
    cleanup: vi.fn(),
    getViewport: () => ({ width: 300, height: 450 }),
    render: () => ({ promise: Promise.resolve() }),
  };
  const { session, createdViewport } = sessionFixture({ getPage: async () => page as never });
  const previewRendered = vi.fn();
  Object.assign(createdViewport, { previewRendered });
  await session.createViewport();
  await session.renderPagePreview(
    2,
    document.createElement('canvas'),
    new AbortController().signal,
  );
  expect(previewRendered).toHaveBeenCalledExactlyOnceWith(3, page);
  expect(page.cleanup).not.toHaveBeenCalled();
});

it('bounds a rotated page preview and cancels its PDF render on eviction', async () => {
  const cancel = vi.fn();
  const render = vi.fn(() => ({ promise: Promise.resolve(), cancel }));
  const cleanup = vi.fn();
  const { session } = sessionFixture({
    getPage: async () =>
      ({
        cleanup,
        getViewport: ({ scale }: { scale: number }) => ({
          width: 1600 * scale,
          height: 800 * scale,
        }),
        render,
      }) as never,
  });
  expect(session.capabilities.has('page-previews')).toBe(true);
  const canvas = document.createElement('canvas');
  const abort = new AbortController();
  const result = session.renderPagePreview(1, canvas, abort.signal);
  await Promise.resolve();
  abort.abort();
  await result;
  expect(cleanup).toHaveBeenCalledOnce();
  expect(canvas.width).toBeLessThanOrEqual(448);
  expect(canvas.height * 2).toBe(canvas.width);
  expect(cancel).toHaveBeenCalledOnce();
});
