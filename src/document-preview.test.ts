import { strToU8, zipSync } from 'fflate';
import { EPUB } from 'foliate-js/epub.js';
import type { PluginManifest } from 'obsidian';
import { App, TFile as MockFile, WorkspaceLeaf } from 'obsidian-test-mocks/obsidian';
import { expect, it, onTestFinished, vi } from 'vitest';
import { EpubArchive } from './adapters/foliate/epub-archive.js';
import { positionData } from './adapters/foliate/epub-position.js';
import { openEpubPreview } from './adapters/foliate/epub-preview.js';
import { sampleBook } from './adapters/foliate/fixture.test-support.js';
import { PdfRuntimeLoader, type PdfRuntime } from './adapters/pdf/pdf-runtime.js';
import AbyssDocumentsPlugin from './main.js';
import { DOCUMENT_VIEW_TYPE } from './reader/document-view.js';

type Provider = Parameters<DocumentEventMap['abyss-documents:preview-v1']['detail']>[0];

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

const passage = {
  source: 'b.xhtml',
  section: 1,
  heading: 'Night',
  version: 'v1',
  kind: 'literal',
  exact: 'blue light',
  start: 4,
  end: 14,
  prefix: '🧭 again ',
  suffix: '.',
} as const;

it('locates the selected EPUB passage by spine ID, without reparsing the chapter', async () => {
  const body = `<p>blue light.</p><p>${'o'.repeat(15000)}🧭 again <i>blue</i> light.</p>`;
  const bytes = sampleBook('Opening', 'reflowable', body);
  const { service, file, request, read } = fixture('Night.epub', Uint8Array.from(bytes));
  const book = await service.open(file, request.signal);
  if (book.kind !== 'epub') throw new Error('Expected epub');
  const text = await book.chapter(1);
  const start = text.lastIndexOf('blue light');
  expect(await book.resolve(0, passage)).toEqual({ text, section: 1, start, end: start + 10 });
  expect(await book.resolve(1, { ...passage, source: 'missing' })).toBeUndefined();
  expect(await book.resolve(1, { ...passage, exact: 'missing' })).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
});

it('reads native DOCX runs, table cells and footnotes as a read-only publication', async () => {
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const data = zipSync({
    'word/document.xml': strToU8(`<w:document xmlns:w="${ns}"><w:body>
    <w:p><w:r><w:t>blue light.</w:t></w:r></w:p>
    <w:p><w:r><w:t>🧭 again </w:t></w:r><w:r><w:t>blue</w:t></w:r><w:r><w:t> light.</w:t></w:r>
    <w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:del><w:r><w:t>deleted</w:t></w:r></w:del></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Station</w:t></w:r></w:p></w:tc>
    <w:tc><w:p><w:r><w:t>East</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`),
    'word/footnotes.xml': strToU8(
      `<w:footnotes xmlns:w="${ns}"><w:footnote w:id="1"><w:p><w:r><w:t>Footnote</w:t></w:r></w:p></w:footnote></w:footnotes>`,
    ),
  });
  const { service, file, request } = fixture('Report.docx', Uint8Array.from(data));
  expect(service.canOpen(file)).toBe(false);
  const preview = await service.open(file, request.signal);
  expect(service.canOpen(file)).toBe(true);
  if (preview.kind !== 'word' || !('chapter' in preview)) throw new Error('Expected local DOCX');
  const text = 'blue light.\n🧭 again blue light.\nStation\tEast\nFootnote';
  expect(await preview.chapter(0)).toEqual(text);
  const start = text.lastIndexOf('blue light');
  expect(await preview.resolve(0, { ...passage, section: 0, source: 'body' })).toEqual({
    text,
    start,
    end: start + 10,
    section: 0,
  });
  await expect(preview.chapter(1)).rejects.toThrow();
  request.abort();
  await expect(preview.chapter(0)).rejects.toThrow();
});

it.each(['doc', 'docx'])(
  'uses bounded OHS windows for %s and cancels outstanding reads on unload',
  async (ext) => {
    const { service, plugin, file, request, read } = fixture(`Report.${ext}`);
    await expect(service.open(file, request.signal)).rejects.toThrow();
    const source = { read: vi.fn(async (start: number) => ({ text: 'data', start, total: 45 })) };
    const preview = await service.open(file, request.signal, source);
    expect(service.canOpen(file)).toBe(false);
    if (preview.kind !== 'word' || !('read' in preview)) throw new Error('Expected OHS document');
    expect(await preview.read(18, 4)).toMatchObject({ text: 'data', start: 18, total: 45 });
    await expect(preview.read(0, 32769)).rejects.toThrow();
    if (ext === 'doc') expect(read).not.toHaveBeenCalled();
    const pending = preview.read(2, 4);
    plugin.unload();
    await expect(pending).rejects.toThrow();
    await expect(preview.read(0, 4)).rejects.toThrow();
    expect(service.signal.aborted).toBe(true);
  },
);
