import { EPUB } from 'foliate-js/epub.js';
import type { PluginManifest, TFile } from 'obsidian';
import { App, TFile as MockFile, WorkspaceLeaf } from 'obsidian-test-mocks/obsidian';
import { expect, it, onTestFinished, vi } from 'vitest';
import { EpubArchive } from './adapters/foliate/epub-archive.js';
import { positionData } from './adapters/foliate/epub-position.js';
import { openEpubPreview } from './adapters/foliate/epub-preview.js';
import { sampleBook } from './adapters/foliate/fixture.test-support.js';
import { PdfRuntimeLoader, type PdfRuntime } from './adapters/pdf/pdf-runtime.js';
import AbyssDocumentsPlugin from './main.js';
import { DOCUMENT_VIEW_TYPE } from './reader/document-view.js';

type Preview =
  | { kind: 'pdf'; pdf: unknown; TextLayer: unknown }
  | {
      kind: 'epub';
      sections: string[];
      initialSection: number;
      chapter(index: number): Promise<string>;
    };
interface Provider {
  open(file: TFile, signal: AbortSignal): Promise<Preview>;
}

function discover(owner: Document): Provider | undefined {
  let service: Provider | undefined;
  owner.dispatchEvent(
    new CustomEvent('abyss-documents:preview-v1', {
      detail: (provider: Provider) => {
        service = provider;
      },
    }),
  );
  return service;
}

function fixture(path = 'Book.pdf', data = new Uint8Array()) {
  const app = App.createConfigured__({ files: { [path]: '' } });
  const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), {
    id: 'abyss-documents',
    version: 'test',
  } as PluginManifest);
  const source = app.vault.getAbstractFileByPath(path);
  if (!(source instanceof MockFile)) throw new Error('Missing fixture');
  const file = source.asOriginalType2__();
  const read = vi
    .spyOn(plugin.app.vault, 'readBinary')
    .mockResolvedValue(Uint8Array.from(data).buffer);
  const load = vi.spyOn(PdfRuntimeLoader.prototype, 'load');
  const settings = vi.spyOn(plugin, 'loadData');
  plugin.load();
  onTestFinished(() => {
    plugin.unload();
  });
  const service = discover(plugin.app.workspace.containerEl.ownerDocument);
  if (service === undefined) throw new Error('Expected the document preview service');
  return { app, plugin, service, file, read, load, settings, request: new AbortController() };
}

it('reads sanitized EPUB paragraphs from the saved section without mounting a reader', async () => {
  const archive = new EpubArchive(
    sampleBook(
      'Opening',
      'reflowable',
      '<h2>Night</h2><p>Stars <em>and</em> sky.<script>hidden</script></p><p hidden="">secret</p><p>Moon<br/>rise</p>',
    ),
  );
  const bytes = archive.replace(
    new Map([['META-INF/metadata.xml', positionData(null).encode('epubcfi(/6/4)')]]),
  );
  const { service, file, request, settings, read, load } = fixture(
    'Night.EPUB',
    Uint8Array.from(bytes),
  );
  const preview = await service.open(file, request.signal);
  if (preview.kind !== 'epub') throw new Error('Expected an EPUB');
  expect(preview.sections).toEqual(['a.xhtml', 'b.xhtml']);
  expect(preview.initialSection).toBe(1);
  expect(await preview.chapter(1)).toBe('Night\n\nStars and sky.\n\nMoon\n\nrise');
  expect(await preview.chapter(0)).toBe('Opening');
  await expect(preview.chapter(2)).rejects.toThrow(RangeError);
  request.abort();
  await expect(preview.chapter(0)).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).toHaveBeenCalledOnce();
  expect(load).not.toHaveBeenCalled();
  expect(settings).not.toHaveBeenCalled();
});

it.each(['missing', 'stale'])(
  'offers the first section in pop-outs with a %s position and closes on unload',
  async (position) => {
    const bytes =
      position === 'missing'
        ? sampleBook()
        : new EpubArchive(sampleBook()).replace(
            new Map([['META-INF/metadata.xml', positionData(null).encode('epubcfi(/6/800)')]]),
          );
    const { plugin, file, request } = fixture('Night.epub', Uint8Array.from(bytes));
    const owner = document.implementation.createHTMLDocument();
    plugin.app.workspace.trigger('window-open', {}, { document: owner });
    const service = discover(owner);
    if (service === undefined) throw new Error('Missing preview in secondary window');
    const book = await service.open(file, request.signal);
    if (book.kind !== 'epub') throw new Error('Expected an EPUB');
    expect(book.initialSection).toBe(0);
    plugin.unload();
    expect(discover(owner)).toBeUndefined();
    await expect(book.chapter(0)).rejects.toMatchObject({ name: 'AbortError' });
  },
);

it('releases the EPUB when a preview is cancelled during manifest loading', async () => {
  const request = new AbortController();
  const release = vi.spyOn(EPUB.prototype, 'destroy');
  const opening = openEpubPreview(Uint8Array.from(sampleBook()).buffer, request.signal);
  request.abort();
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(release).toHaveBeenCalledOnce();
});

it('borrows an existing PDF in its own leaf and leaves its lifetime alone', async () => {
  const { app, plugin, service, file, request, load, read } = fixture();
  const leaf = WorkspaceLeaf.create2__(app).asOriginalType3__();
  const view = Object.assign(leaf.view, { file });
  const root = view.containerEl.createDiv({ attr: { 'data-document-viewport': '' } });
  const pdf = { numPages: 12, destroy: vi.fn() };
  class TextLayer {}
  load.mockResolvedValue({ pdfjsLib: { TextLayer } } as unknown as PdfRuntime);
  root.addEventListener('hybrid-search:borrow-pdf-v1', (event) => {
    (event as CustomEvent<(value: unknown) => void>).detail(pdf);
  });
  const other = WorkspaceLeaf.create2__(app).asOriginalType3__();
  const loading = WorkspaceLeaf.create2__(app).asOriginalType3__();
  Object.assign(loading.view, { file });
  const closing = WorkspaceLeaf.create2__(app).asOriginalType3__();
  Object.assign(closing.view, { file });
  closing.view.containerEl.createDiv({ attr: { 'data-document-viewport': '' } });
  vi.spyOn(plugin.app.workspace, 'getLeavesOfType').mockImplementation((type) =>
    type === DOCUMENT_VIEW_TYPE ? [other, loading, closing, leaf] : [],
  );
  expect(await service.open(file, request.signal)).toEqual({ kind: 'pdf', pdf, TextLayer });
  request.abort();
  expect(read).not.toHaveBeenCalled();
  expect(pdf.destroy).not.toHaveBeenCalled();
});

it('opens a lazy PDF only once per request and releases the worker on cancellation', async () => {
  const { service, file, load, request, plugin } = fixture();
  const pdf = { numPages: 3 };
  const destroy = vi.fn(async () => {});
  const getDocument = vi.fn(() => ({ promise: Promise.resolve(pdf), destroy }));
  class TextLayer {}
  load.mockResolvedValue({ pdfjsLib: { getDocument, TextLayer } } as unknown as PdfRuntime);
  expect(await service.open(file, request.signal)).toEqual({ kind: 'pdf', pdf, TextLayer });
  expect(getDocument).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ disableAutoFetch: true, useWorkerFetch: false }),
  );
  expect(destroy).not.toHaveBeenCalled();
  request.abort();
  plugin.unload();
  expect(destroy).toHaveBeenCalledOnce();
});

it('releases failed PDF previews without waiting for plugin unload', async () => {
  const { service, file, load, request } = fixture();
  const cleanup = new Error('Already closed');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const destroy = vi.fn().mockRejectedValue(cleanup);
  const getDocument = () => ({ promise: Promise.reject(new Error('Invalid PDF')), destroy });
  load.mockResolvedValue({ pdfjsLib: { getDocument } } as unknown as PdfRuntime);
  await expect(service.open(file, request.signal)).rejects.toThrow('Invalid PDF');
  expect(log).toHaveBeenCalledWith(expect.stringContaining('close PDF preview'), {
    cause: cleanup,
  });
  expect(destroy).toHaveBeenCalledOnce();
  request.abort();
  expect(destroy).toHaveBeenCalledOnce();
});

it('does not read unsupported files or start work after cancellation', async () => {
  const { service, file, request, read } = fixture('Note.md');
  await expect(service.open(file, request.signal)).rejects.toThrow();
  request.abort();
  await expect(service.open(file, request.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled();
});
