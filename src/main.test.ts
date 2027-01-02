import { EditorView } from '@codemirror/view';
import type { Command, PluginManifest, TFile } from 'obsidian';
import {
  App,
  Menu,
  FileView as MockFileView,
  MarkdownView as MockMarkdownView,
  TFile as MockTFile,
  View as MockView,
  Notice,
  Scope,
  ToggleComponent,
  WorkspaceLeaf,
} from 'obsidian-test-mocks/obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CbzArchive } from './adapters/foliate/cbz-archive.js';
import { comicImage, comicZip } from './adapters/foliate/cbz-fixture.test-support.js';
import { ComicViewport } from './adapters/foliate/cbz-viewport.js';
import { PdfDocumentAdapter } from './adapters/pdf/pdf-adapter.js';
import { PdfRuntimeLoader } from './adapters/pdf/pdf-runtime.js';
import { AnnotationCache } from './annotation-cache.js';
import type { DocumentAnnotation } from './document-core/annotations.js';
import type { DocumentSession, DocumentViewport } from './document-core/document.js';
import { DocumentSaveCoordinator } from './document-core/save-coordinator.js';
import AbyssDocumentsPlugin from './main.js';
import type { OcrContext, OcrJob } from './ocr/ocr-job.js';
import * as ocrJobs from './ocr/ocr-job.js';
import { DEFAULT_DATA, type PluginData } from './plugin-data.js';
import { readerPerformanceSnapshot } from './reader-performance.js';
import {
  AnnotationTransferService,
  applyAnnotationTransfer,
} from './reader/annotation-transfer.js';
import {
  AbyssDocumentView,
  DOCUMENT_VIEW_TYPE,
  type ReaderViewController,
} from './reader/document-view.js';
import { LinkSuggestionService } from './reader/link-suggestions.js';
import { OcrModal } from './reader/ocr-modal.js';
import { ReaderController } from './reader/reader-controller.js';
import { ReaderPreferencesModal } from './reader/reader-preferences.js';
import type { ReaderShell } from './reader/reader-shell.js';
import { BUILTIN_PROFILES } from './reader/reading-profiles.js';
import { SaveConflictModal, type SaveConflictAction } from './reader/save-conflict-modal.js';
import { SaveRecoveryModal } from './reader/save-recovery-modal.js';

const manifest: PluginManifest = {
  id: 'abyss-documents',
  name: 'Abyss Documents',
  author: 'test',
  version: '0.0.0-test',
  minAppVersion: '1.7.2',
  description: 'Test manifest',
};

function createPlugin(): AbyssDocumentsPlugin {
  const app = App.createConfigured__();
  return new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
}

function readerStartup() {
  const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
  const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
  const registerView = vi.spyOn(plugin, 'registerView');
  const load = vi.spyOn(plugin, 'loadData').mockResolvedValue(null);
  const createView = () => {
    const creator = registerView.mock.calls.find(([type]) => type === DOCUMENT_VIEW_TYPE)?.[1];
    if (creator === undefined) throw new Error('Expected the document view creator.');
    const view = creator(WorkspaceLeaf.create2__(app).asOriginalType3__());
    if (!(view instanceof AbyssDocumentView)) throw new Error('Expected an Abyss document view.');
    return view;
  };
  const open = (view: AbyssDocumentView) =>
    view.setState({ file: pdfFile(app).path }, { history: false });
  return { app, plugin, load, createView, open };
}

function registeredCommands(plugin: AbyssDocumentsPlugin): Map<string, Command> {
  return (plugin as unknown as { commands__: Map<string, Command> }).commands__;
}

function pdfFile(app: App, path = 'Books/Guide.pdf'): TFile {
  const source = app.vault.getAbstractFileByPath(path);
  if (!(source instanceof MockTFile)) throw new Error(`Expected a test file at ${path}.`);
  return source.asOriginalType2__();
}

function resolvingViewController(): ReaderViewController {
  return {
    annotationSaveLifecycleSnapshot: () => null,
    close: vi.fn(async () => undefined),
    open: vi.fn(async () => undefined),
    refreshReadingSettings: vi.fn(),
    resolveAnnotationLink: vi.fn(async () => true),
    saveDocument: vi.fn(async () => undefined),
    searchDocument: vi.fn(),
    showOutline: vi.fn(),
  };
}

function documentSession(fingerprint: string) {
  const setLayout = vi.fn();
  const setReadingColors = vi.fn();
  const viewport: DocumentViewport = {
    imagesInverted: false,
    pageCount: 3,
    mount: vi.fn(async () => undefined),
    goTo: vi.fn(async () => undefined),
    setScale: vi.fn(),
    stepScale: vi.fn(),
    setLayout,
    setReadingColors,
    search: vi.fn(),
    searchAgain: vi.fn(),
    selectSearchHit: vi.fn(async () => undefined),
    onEvent: vi.fn(() => () => undefined),
    focus: vi.fn(),
    destroy: vi.fn(async () => undefined),
  };
  const session: DocumentSession = {
    descriptor: {
      path: 'Books/Guide.pdf',
      name: 'Guide.pdf',
      fingerprint,
      pageCount: 3,
    },
    capabilities: new Set([
      'page-navigation',
      'zoom',
      'page-layout',
      'reading-colors',
      'outline',
      'text-search',
    ]),
    getOutline: vi.fn(async () => []),
    createViewport: vi.fn(async () => viewport),
    close: vi.fn(async () => undefined),
  };
  return { session, viewport, setLayout, setReadingColors };
}

function resolved(colors: (typeof BUILTIN_PROFILES)[keyof typeof BUILTIN_PROFILES]) {
  return {
    pageColors: { background: colors.background, foreground: colors.foreground },
    brightness: colors.brightness,
    contrast: colors.contrast,
    imageDim: colors.imageDim,
  };
}

function capturedMenuItems() {
  const entries: Array<{ click: () => void; title: string }> = [];
  vi.spyOn(Menu.prototype, 'addItem').mockImplementation(function (
    this: Menu,
    callback: Parameters<Menu['addItem']>[0],
  ) {
    const entry: { click: () => void; title: string } = {
      click: () => undefined,
      title: '',
    };
    const item = {
      onClick(handler: () => void) {
        entry.click = handler;
        return item;
      },
      setDisabled() {
        return item;
      },
      setChecked() {
        return item;
      },
      setIcon() {
        return item;
      },
      setIsLabel() {
        return item;
      },
      setSection() {
        return item;
      },
      setTitle(title: string | DocumentFragment) {
        entry.title = typeof title === 'string' ? title : title.textContent;
        return item;
      },
    };
    callback(item as never);
    entries.push(entry);
    return this;
  });
  return entries;
}

async function loadedReader(data: PluginData, createdSession: ReturnType<typeof documentSession>) {
  const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
  const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
  vi.spyOn(plugin, 'loadData').mockResolvedValue(data);
  const saveData = vi.spyOn(plugin, 'saveData');
  vi.spyOn(PdfDocumentAdapter.prototype, 'open').mockResolvedValue(createdSession.session);
  const registerView = vi.spyOn(plugin, 'registerView');
  await plugin.onload();
  const creator = registerView.mock.calls.find(([type]) => type === DOCUMENT_VIEW_TYPE)?.[1];
  if (creator === undefined) throw new Error('Expected the document view creator.');
  const view = creator(WorkspaceLeaf.create2__(app).asOriginalType3__());
  if (!(view instanceof AbyssDocumentView)) throw new Error('Expected an Abyss document view.');
  await view.setState({ file: pdfFile(app).path }, { history: false });
  return { plugin, saveData, view };
}

function readerTransfer(view: AbyssDocumentView) {
  const { annotationTransfer } = (
    view as unknown as {
      controller: { services: { annotationTransfer?: AnnotationTransferService } };
    }
  ).controller.services;
  if (annotationTransfer === undefined || view.file === null)
    throw new Error('Expected annotation transfer.');
  return { transfer: annotationTransfer, file: view.file };
}

describe('AbyssDocumentsPlugin', () => {
  // Some fixtures exercise onload alone. Isolate their leaf wrappers from subsequent tests.
  const original = Object.getOwnPropertyDescriptor(WorkspaceLeaf.prototype, 'setViewState');
  afterEach(() => {
    if (original !== undefined)
      Object.defineProperty(WorkspaceLeaf.prototype, 'setViewState', original);
  });

  it('explains why a deferred drop failed when the destination note closed', async () => {
    const reader = await loadedReader(DEFAULT_DATA, documentSession('drop'));
    const { transfer, file } = readerTransfer(reader.view);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = new EditorView({ parent: document.body });
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (key: string, value: string) => data.set(key, value),
      getData: (key: string) => data.get(key) ?? '',
    } as unknown as DataTransfer;
    const resolve = vi.fn<() => Promise<DocumentAnnotation>>();
    try {
      vi.spyOn(view, 'posAtCoords').mockReturnValue(0);
      transfer.deferDrop(dataTransfer, document, {
        file,
        resolve,
        renderArea: undefined,
      });
      reader.plugin.app.workspace.trigger(
        'editor-drop',
        { target: view.contentDOM, dataTransfer, preventDefault: vi.fn(), clientX: 1, clientY: 2 },
        {},
        { file: null },
      );
      await vi.waitFor(() => {
        expect(notice).toHaveBeenCalledWith(
          'Could not insert annotation from Books/Guide.pdf. Open a Markdown note.',
          undefined,
        );
      });
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      transfer.clearDrop();
      view.destroy();
    }
  });

  it('contains annotation transfer failures without exposing card action buttons', async () => {
    const reader = await loadedReader(DEFAULT_DATA, documentSession('transfer'));
    const { transfer, file } = readerTransfer(reader.view);
    const item = {
      ...({} as DocumentAnnotation),
      identity: { kind: 'stable' as const, id: 'committed-one' as never },
      type: 'highlight' as const,
      anchor: {
        kind: 'fixed-page' as const,
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left' as const,
        geometry: { kind: 'point' as const, point: { x: 0, y: 0 } },
      },
      color: null,
      selectedText: 'Quote',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: [],
      links: [],
    };
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => transfer.build(item, file)).not.toThrow();
    await transfer.copyAnnotationLink(item, file);

    expect(notice).toHaveBeenCalledWith(
      'Could not copy annotation committed-one from Books/Guide.pdf.',
      undefined,
    );
    expect(log).toHaveBeenCalledWith(
      '[abyss-documents] Failed to transfer PDF annotation',
      expect.objectContaining({ action: 'copy', annotation: 'committed-one' }),
    );
    expect(reader.view.contentEl.querySelector('[data-action="copy-annotation-link"]')).toBeNull();
  });
  it('wires cached comment suggestions into the active reader PDF source path', async () => {
    const suggest = vi
      .spyOn(LinkSuggestionService.prototype, 'suggest')
      .mockReturnValue([
        { display: 'Concept', path: 'Notes/Concept.md', insertion: '[[Concept]]' },
      ]);
    const reader = await loadedReader(DEFAULT_DATA, documentSession('suggestions'));
    const controller = (reader.view as unknown as { controller: { shell: ReaderShell | null } })
      .controller;
    const shell = controller.shell;
    if (shell === null) throw new Error('Expected the active reader shell.');
    const annotation = {
      ...({} as DocumentAnnotation),
      capabilities: { comment: { available: true } } as DocumentAnnotation['capabilities'],
      color: '#ffd400',
      comment: '',
      identity: { id: 'suggestion-test' as never, kind: 'stable' as const },
      links: [],
      tags: [],
    };
    shell.openAnnotationEditor({
      onCreate: vi.fn(),
      onClose: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      palette: DEFAULT_DATA.palette,
      position: { x: 0, y: 0 },
      target: { annotation, kind: 'annotation' },
    });
    const comment = shell.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment input.');
    comment.value = '[[con';
    comment.setSelectionRange(comment.value.length, comment.value.length);
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(suggest).toHaveBeenCalledWith('link', 'con', 'Books/Guide.pdf');
    expect(shell.root.querySelector('[role="listbox"]')?.textContent).toContain('Concept');
  });
  it('defers wiki suggestion subscriptions until the first reader and registers them only once', async () => {
    const app = App.createConfigured__({ files: { 'Notes/Concept.md': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const registerView = vi.spyOn(plugin, 'registerView');
    const invalidate = vi.spyOn(LinkSuggestionService.prototype, 'invalidate');
    await plugin.onload();
    app.metadataCache.trigger('resolved');
    expect(invalidate).not.toHaveBeenCalled();
    const create = registerView.mock.calls.find(([type]) => type === DOCUMENT_VIEW_TYPE)?.[1];
    if (create === undefined) throw new Error('Expected the document view creator.');
    create(WorkspaceLeaf.create2__(app).asOriginalType3__());
    create(WorkspaceLeaf.create2__(app).asOriginalType3__());
    invalidate.mockClear();
    app.metadataCache.trigger('resolved');
    expect(invalidate).toHaveBeenCalledOnce();
    invalidate.mockClear();
    const markdown = app.vault.getAbstractFileByPath('Notes/Concept.md');
    if (markdown === null) throw new Error('Expected Markdown fixture.');

    app.vault.trigger('create', markdown);
    app.vault.trigger('delete', markdown);
    app.vault.trigger('rename', markdown, 'Notes/Old.md');
    app.metadataCache.trigger('changed', markdown, '', {});
    app.metadataCache.trigger('resolved');

    expect(invalidate.mock.calls.length).toBeGreaterThanOrEqual(5);
  });
  it('invalidates PDF snapshots for modify, delete, and rename after the first reader opens', async () => {
    const app = App.createConfigured__({
      files: { 'Books/Guide.pdf': '', 'Books/Renamed.pdf': '', 'Notes/Guide.md': '' },
    });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const invalidate = vi.spyOn(AnnotationCache.prototype, 'invalidate');
    const registerView = vi.spyOn(plugin, 'registerView');
    await plugin.onload();
    const pdf = pdfFile(app);
    app.vault.trigger('modify', pdf);
    expect(invalidate).not.toHaveBeenCalled();
    const create = registerView.mock.calls.find(([type]) => type === DOCUMENT_VIEW_TYPE)?.[1];
    if (create === undefined) throw new Error('Expected the document view creator.');
    create(WorkspaceLeaf.create2__(app).asOriginalType3__());
    const renamed = pdfFile(app, 'Books/Renamed.pdf');
    const markdown = app.vault.getAbstractFileByPath('Notes/Guide.md');
    if (markdown === null) throw new Error('Expected markdown fixture.');

    app.vault.trigger('modify', markdown);
    app.vault.trigger('modify', pdf);
    app.vault.trigger('delete', pdf);
    app.vault.trigger('rename', renamed, 'Books/Guide.pdf');

    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(4);
    });
    expect(invalidate.mock.calls.map(([path]) => path)).toEqual([
      'Books/Guide.pdf',
      'Books/Guide.pdf',
      'Books/Guide.pdf',
      'Books/Renamed.pdf',
    ]);
  });
  it('loads defaults without eagerly creating a PDF runtime', async () => {
    const loadRuntime = vi.spyOn(PdfRuntimeLoader.prototype, 'load');
    const createObjectURL = vi.fn();
    const createWorker = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    vi.stubGlobal('Worker', createWorker);
    const plugin = createPlugin();
    await plugin.onload();

    expect(plugin.data).toEqual(DEFAULT_DATA);
    expect(loadRuntime).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(createWorker).not.toHaveBeenCalled();
    expect(readerPerformanceSnapshot()).toMatchObject({
      counters: { pdfRuntimeLoads: 0, pdfWorkDuringPluginOnload: 0 },
    });

    plugin.onunload();
  });

  it('registers the deferred PDF FileView and runtime cleanup without loading PDF.js', async () => {
    const app = App.createConfigured__();
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const registerView = vi.spyOn(plugin, 'registerView');
    const registerExtensions = vi.spyOn(plugin, 'registerExtensions');
    const register = vi.spyOn(plugin, 'register');
    const loadRuntime = vi.spyOn(PdfRuntimeLoader.prototype, 'load');
    const disposeRuntime = vi.spyOn(PdfRuntimeLoader.prototype, 'dispose');
    const clearDrop = vi.spyOn(AnnotationTransferService.prototype, 'clearDrop');

    await plugin.onload();

    expect(registerExtensions).toHaveBeenCalledWith(['epub'], DOCUMENT_VIEW_TYPE);
    for (const ext of ['fb2', 'mobi', 'prc', 'azw3', 'cbz', 'cbr', 'html', 'htm', 'txt', 'docx'])
      expect(registerExtensions).toHaveBeenCalledWith([ext], DOCUMENT_VIEW_TYPE);
    const registration = registerView.mock.calls.find(([type]) => type === DOCUMENT_VIEW_TYPE);
    expect(registration).toBeDefined();
    const creator = registration?.[1];
    if (creator === undefined) throw new Error('Expected the document view creator.');
    const leaf = WorkspaceLeaf.create2__(app);
    expect(creator(leaf.asOriginalType3__())).toBeInstanceOf(AbyssDocumentView);
    expect(loadRuntime).not.toHaveBeenCalled();

    for (const [cleanup] of [...register.mock.calls].reverse()) cleanup();
    expect(disposeRuntime).toHaveBeenCalledOnce();
    expect(clearDrop).toHaveBeenCalledOnce();
  });

  it('registers FB2 even if another plugin already handles EPUB', async () => {
    const app = App.createConfigured__();
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const extensions = vi.spyOn(plugin, 'registerExtensions').mockImplementation((items) => {
      if (items.includes('epub') || items.includes('cbz')) throw new Error('Already registered');
    });
    await plugin.onload();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('EPUB'), expect.any(Error));
    expect(extensions).toHaveBeenCalledWith(['fb2'], DOCUMENT_VIEW_TYPE);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('CBZ'), expect.any(Error));
    expect(extensions).toHaveBeenCalledWith(['cbr'], DOCUMENT_VIEW_TYPE);
    plugin.onunload();
  });

  it('opens a PDF directly, preserves the caller state and releases routing on unload', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const open = vi.spyOn(WorkspaceLeaf.prototype, 'setViewState').mockResolvedValue(undefined);
    await plugin.onload();
    const leaf = app.workspace.getLeaf(true);
    const requested = { type: 'pdf', active: true, state: { file: 'Books/Guide.PDF', page: 6 } };
    const ephemeral = { subpath: '#page=6&annotation=1R' };
    await leaf.setViewState(requested, ephemeral);
    expect(open).toHaveBeenLastCalledWith({ ...requested, type: DOCUMENT_VIEW_TYPE }, ephemeral);
    expect(requested.type).toBe('pdf');
    for (const state of [
      { type: 'pdf' },
      { type: 'markdown', state: requested.state },
      { type: 'pdf', state: { file: 'Other.md' } },
    ]) {
      await leaf.setViewState(state, ephemeral);
      expect(open).toHaveBeenLastCalledWith(state, ephemeral);
    }
    const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
    for (const cleanup of [...cleanups].reverse()) cleanup();
    await leaf.setViewState(requested, ephemeral);
    expect(open).toHaveBeenLastCalledWith(requested, ephemeral);
  });

  it('hands a PDF opened by the core view to the registered document view', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
    app.workspace.trigger('file-open', pdfFile(app));
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(setViewState).toHaveBeenCalledOnce();
  });

  it('hands off a PDF view whose file path is available only through public state', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    class StateOnlyPdfView extends MockView {
      override getViewType(): string {
        return 'pdf';
      }
      override getDisplayText(): string {
        return 'PDF';
      }
    }
    const view = new StateOnlyPdfView(leaf);
    await view.setState({ file: 'Books/Guide.pdf' }, { history: false });
    Object.defineProperty(leaf, 'view', { configurable: true, value: view, writable: true });
    const setViewState = vi.spyOn(leaf, 'setViewState');

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
  });

  it('uses the live PDF file when a FileView omits its path from public state', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    class CorePdfFileView extends MockFileView {
      override getViewType(): string {
        return 'pdf';
      }
      override getDisplayText(): string {
        return 'PDF';
      }
      override getState(): Record<string, unknown> {
        return {};
      }
    }
    const view = new CorePdfFileView(leaf);
    view.file = MockTFile.fromOriginalType2__(pdfFile(app));
    Object.defineProperty(leaf, 'view', { configurable: true, value: view, writable: true });
    const setViewState = vi.spyOn(leaf, 'setViewState');

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
  });

  it('preserves a public annotation subpath across the core PDF handoff', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    const ephemeral = {
      subpath: '#page=2&annotation=12R',
    };
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    vi.spyOn(leaf.view, 'getEphemeralState').mockReturnValue(ephemeral);
    const applyViewState = leaf.setViewState.bind(leaf);
    const setEphemeralState = vi.fn();
    vi.spyOn(leaf, 'setViewState').mockImplementation(async (state) => {
      await applyViewState(state);
      if (state.type !== DOCUMENT_VIEW_TYPE) return;
      vi.spyOn(leaf.view, 'setEphemeralState').mockImplementation(setEphemeralState);
    });

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(leaf.getViewState().type).toBe(DOCUMENT_VIEW_TYPE);
    });
    expect(setEphemeralState).toHaveBeenCalledWith(ephemeral);
  });

  it('carries a canonical internal annotation-link click into the matching PDF handoff', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');
    const subpath = '#page=2&annotation=12R';
    const sourceContainer = leaf.view.containerEl;
    document.body.append(sourceContainer);
    const link = sourceContainer.createEl('a');
    link.className = 'internal-link';
    link.dataset['href'] = `Books/Guide.pdf${subpath}`;
    vi.spyOn(leaf.view, 'getEphemeralState').mockReturnValue({});

    await plugin.onload();
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf', subpath },
      });
    });
    sourceContainer.remove();
  });

  it.each([
    ['cm-hmd-internal-link', '[[Моя книга (2023).pdf#page=2&annotation=9R|Книга, p. 2]]'],
    ['cm-link', '[Книга, p. 2](Моя%20книга%20(2023).pdf#page=2&annotation=9R)'],
  ])(
    'retains the clicked %s destination even when the editor only shows its alias',
    async (style, link) => {
      const path = 'Моя книга (2023).pdf';
      const app = App.createConfigured__({ files: { [path]: '' } });
      const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
      const leaf = app.workspace.getLeaf(false);
      await leaf.setViewState({ type: 'pdf', state: { file: path } });
      const setState = vi.spyOn(leaf, 'setViewState');
      document.body.append(leaf.view.containerEl);
      const editor = new EditorView({
        parent: leaf.view.containerEl,
        doc: `[[Моя книга (2023).pdf#page=2&annotation=7R|Книга, p. 2]]\n${link}`,
      });
      const line = editor.contentDOM.querySelector<HTMLElement>('.cm-line:last-child');
      if (line === null) throw new Error('Missing editor line');
      line.classList.add(style);
      try {
        await plugin.onload();
        line.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        app.workspace.trigger('layout-change');
        await vi.waitFor(() => {
          expect(setState).toHaveBeenCalledWith({
            type: DOCUMENT_VIEW_TYPE,
            state: { file: path, subpath: '#page=2&annotation=9R' },
          });
        });
      } finally {
        editor.destroy();
        leaf.view.containerEl.remove();
      }
    },
  );

  it('drops reader callouts at the pointer and leaves unrelated or handled drops alone', async () => {
    const { app, plugin, createView } = readerStartup();
    await plugin.onload();
    createView();
    const view = new EditorView({ parent: document.body, doc: 'Heading\n\nBody' });
    try {
      const coords = vi.spyOn(view, 'posAtCoords').mockReturnValue(9);
      const replaceRange = vi.fn();
      const lines = ['Heading', '', 'Body'];
      const editor = {
        offsetToPos: (pos: number) => ({ line: 2, ch: pos - 9 }),
        getLine: (line: number) => lines[line] ?? '',
        lineCount: () => lines.length,
        replaceRange,
      };
      const markdown = '> [!quote]+ Idea\n> > Quote';
      const data = new Map<string, string>([['text/plain', markdown]]);
      const drop = (handled = false) => {
        const event = {
          clientX: 45,
          clientY: 76,
          target: view.contentDOM,
          dataTransfer: { getData: (type: string) => data.get(type) ?? '' },
          defaultPrevented: handled,
          preventDefault: vi.fn(),
        };
        app.workspace.trigger('editor-drop', event, editor, {});
        return event.preventDefault;
      };
      expect(drop()).not.toHaveBeenCalled();
      applyAnnotationTransfer(
        { setData: (type, value) => data.set(type, value) },
        { plain: markdown, markdown, href: '#page=1&annotation=7R' },
      );
      expect(drop(true)).not.toHaveBeenCalled();
      expect(replaceRange).not.toHaveBeenCalled();
      expect(drop()).toHaveBeenCalledOnce();
      expect(coords).toHaveBeenCalledWith({ x: 45, y: 76 }, false);
      expect(replaceRange).toHaveBeenCalledWith(`${markdown}\n\n`, { line: 2, ch: 0 });
      lines.splice(0, lines.length, '> [!quote]', '> previous', '', 'Body');
      drop();
      expect(replaceRange).toHaveBeenLastCalledWith(`\n${markdown}\n`, { line: 2, ch: 0 });
      lines.splice(2, 2, '> final');
      coords.mockReturnValue(16);
      drop();
      expect(replaceRange).toHaveBeenLastCalledWith(`\n\n${markdown}`, { line: 2, ch: 7 });
    } finally {
      view.destroy();
    }
  });

  it('keeps the annotation destination when a modified click opens another tab', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '', 'Source.md': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const source = app.workspace.getLeaf(false);
    await source.setViewState({ type: 'markdown', state: { file: 'Source.md' } });
    document.body.append(source.view.containerEl);
    const link = source.view.containerEl.createEl('a', { cls: 'internal-link' });
    link.dataset['href'] = 'Books/Guide.pdf#page=2&annotation=12R';
    const setState = vi.spyOn(WorkspaceLeaf.prototype, 'setViewState').mockResolvedValue(undefined);
    await plugin.onload();
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }));
    const destination = app.workspace.getLeaf(true);
    await destination.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });

    await vi.waitFor(() => {
      expect(setState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf', subpath: '#page=2&annotation=12R' },
      });
    });
    source.view.containerEl.remove();
  });

  it('consumes an exact annotation-link intent after the document view resolves it', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');
    const subpath = '#page=2&annotation=12R';
    const sourceContainer = leaf.view.containerEl;
    document.body.append(sourceContainer);
    const link = sourceContainer.createEl('a');
    link.className = 'internal-link';
    link.dataset['href'] = `Books/Guide.pdf${subpath}`;
    vi.spyOn(leaf.view, 'getEphemeralState').mockReturnValue({});

    await plugin.onload();
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf', subpath },
      });
    });

    sourceContainer.dispatchEvent(
      new CustomEvent('abyss-documents:annotation-link-resolved', {
        bubbles: true,
        detail: { path: 'Books/Guide.pdf', subpath: `${subpath}-stale` },
      }),
    );
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      const handoffs = setViewState.mock.calls.filter(
        ([state]) => state.type === DOCUMENT_VIEW_TYPE,
      );
      expect(handoffs).toHaveLength(2);
      expect(handoffs[1]?.[0]).toEqual({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf', subpath },
      });
    });

    const foreignLeaf = WorkspaceLeaf.create2__(app).asOriginalType3__();
    const foreignView = new AbyssDocumentView(foreignLeaf, {
      createController: resolvingViewController,
    });
    Object.defineProperty(foreignLeaf, 'view', {
      configurable: true,
      value: foreignView,
      writable: true,
    });
    document.body.append(foreignView.containerEl);
    await foreignView.setState({ file: 'Books/Guide.pdf', subpath }, { history: false });

    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      const handoffs = setViewState.mock.calls.filter(
        ([state]) => state.type === DOCUMENT_VIEW_TYPE,
      );
      expect(handoffs).toHaveLength(3);
      expect(handoffs[2]?.[0]).toEqual({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf', subpath },
      });
    });

    const intendedView = new AbyssDocumentView(leaf.asOriginalType3__(), {
      createController: resolvingViewController,
    });
    Object.defineProperty(leaf, 'view', {
      configurable: true,
      value: intendedView,
      writable: true,
    });
    document.body.append(intendedView.containerEl);
    await intendedView.setState({ file: 'Books/Guide.pdf', subpath }, { history: false });
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      const handoffs = setViewState.mock.calls.filter(
        ([state]) => state.type === DOCUMENT_VIEW_TYPE,
      );
      expect(handoffs).toHaveLength(4);
      expect(handoffs[3]?.[0]).toEqual({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
    foreignView.containerEl.remove();
    intendedView.containerEl.remove();
    sourceContainer.remove();
  });

  it('ignores non-primary, malformed, and non-PDF internal-link clicks', async () => {
    const app = App.createConfigured__({
      files: { 'Books/Guide.pdf': '', 'Notes/Guide.md': '' },
    });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');
    const link = document.body.createEl('a');
    link.className = 'internal-link';

    await plugin.onload();
    link.dataset['href'] = 'Books/Guide.pdf#page=2&annotation=12R';
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 1 }));
    document.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    link.dataset['href'] = 'Books/Guide.pdf#page=2&annotation=';
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    link.dataset['href'] = 'Notes/Guide.md#page=2&annotation=12R';
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
    link.remove();
  });

  it('resolves a relative annotation link from its containing Markdown leaf, not the active file', async () => {
    const app = App.createConfigured__({
      files: {
        'Books/Guide.pdf': '',
        'Notes/Active.md': '',
        'Notes/Source.md': '',
      },
    });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const sourceLeaf = app.workspace.getLeaf(false);
    const sourceView = MockMarkdownView.create2__(sourceLeaf);
    const sourceFile = app.vault.getAbstractFileByPath('Notes/Source.md');
    if (!(sourceFile instanceof MockTFile)) throw new Error('Expected source note fixture.');
    sourceView.file = sourceFile;
    Object.defineProperty(sourceLeaf, 'view', { configurable: true, value: sourceView });
    document.body.append(sourceView.containerEl);
    const link = sourceView.containerEl.createEl('a');
    link.className = 'internal-link';
    link.dataset['href'] = '../Books/Guide.pdf#page=2&annotation=12R';
    const resolve = vi.spyOn(app.metadataCache, 'getFirstLinkpathDest');
    await app.workspace.getLeaf(true).setViewState({
      type: 'markdown',
      state: { file: 'Notes/Active.md' },
    });

    await plugin.onload();
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));

    expect(resolve).toHaveBeenCalledWith('../Books/Guide.pdf', 'Notes/Source.md');
    sourceView.containerEl.remove();
  });

  it.each([
    ['foreign fragment', 'Books/Guide.pdf#heading', false],
    ['missing target', 'Books/Missing.pdf#page=2&annotation=12R', false],
    ['stale intent', 'Books/Guide.pdf#page=2&annotation=12R', true],
  ])('does not carry a %s into a later PDF handoff', async (_case, href, stale) => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');
    const link = document.body.createEl('a');
    link.className = 'internal-link';
    link.dataset['href'] = href;

    await plugin.onload();
    let nowMs = 0;
    const now = stale ? vi.spyOn(Date, 'now').mockImplementation(() => nowMs) : null;
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    nowMs = 5_001;
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
    now?.mockRestore();
    link.remove();
  });

  it('unregisters annotation-link capture during plugin cleanup', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const resolve = vi.spyOn(app.metadataCache, 'getFirstLinkpathDest');
    const link = document.body.createEl('a');
    link.className = 'internal-link';
    link.dataset['href'] = 'Books/Guide.pdf#page=2&annotation=12R';

    await plugin.onload();
    const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
    for (const cleanup of [...cleanups].reverse()) cleanup();
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));

    expect(resolve).not.toHaveBeenCalled();
    link.remove();
  });

  it('hands an already-open core PDF over after the workspace layout becomes ready', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');

    await plugin.onload();
    app.workspace.setLayoutReady__();

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledWith({
        type: DOCUMENT_VIEW_TYPE,
        state: { file: 'Books/Guide.pdf' },
      });
    });
  });

  it('coalesces active-leaf, file-open, and layout-change ordering into one PDF handoff', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const setViewState = vi.spyOn(leaf, 'setViewState');

    await plugin.onload();
    app.workspace.trigger('active-leaf-change', leaf.asOriginalType3__());
    app.workspace.trigger('file-open', pdfFile(app));
    app.workspace.trigger('layout-change');

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledOnce();
    });
  });

  it('logs a local diagnostic and releases the leaf when the core PDF handoff fails', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const cause = new Error('view rejected');
    const setViewState = vi.spyOn(leaf, 'setViewState').mockRejectedValueOnce(cause);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));

    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith(
        '[abyss-documents] Could not open PDF in the document reader',
        { cause, path: 'Books/Guide.pdf' },
      );
    });
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledTimes(2);
    });
  });

  it('cancels a scheduled handoff during plugin cleanup and ignores later workspace events', async () => {
    vi.useFakeTimers();
    try {
      const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
      const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
      const leaf = app.workspace.getLeaf(false);
      await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
      const setViewState = vi.spyOn(leaf, 'setViewState');

      await plugin.onload();
      app.workspace.trigger('file-open', pdfFile(app));
      const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
      for (const cleanup of [...cleanups].reverse()) cleanup();
      for (const cleanup of [...cleanups].reverse()) cleanup();
      app.workspace.trigger('layout-change');
      await vi.runAllTimersAsync();

      expect(setViewState).not.toHaveBeenCalled();
      expect(readerPerformanceSnapshot().marks).toContainEqual(
        expect.objectContaining({ name: 'pdf-handoff-cleanup' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start a second handoff while the same leaf is still in flight', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    let settleHandoff: (() => void) | undefined;
    const pendingHandoff = new Promise<void>((resolve) => {
      settleHandoff = resolve;
    });
    const setViewState = vi.spyOn(leaf, 'setViewState').mockReturnValue(pendingHandoff);

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledOnce();
    });
    app.workspace.trigger('layout-change');
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(setViewState).toHaveBeenCalledOnce();
    settleHandoff?.();
    await pendingHandoff;
  });

  it('ignores an in-flight core PDF handoff that settles after plugin cleanup', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    let rejectHandoff: ((cause: Error) => void) | undefined;
    const pendingHandoff = new Promise<void>((_resolve, reject) => {
      rejectHandoff = reject;
    });
    const setViewState = vi.spyOn(leaf, 'setViewState').mockReturnValue(pendingHandoff);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledOnce();
    });
    const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
    for (const cleanup of [...cleanups].reverse()) cleanup();
    rejectHandoff?.(new Error('leaf destroyed during unload'));
    await expect(pendingHandoff).rejects.toThrow('leaf destroyed during unload');
    await Promise.resolve();

    expect(log).not.toHaveBeenCalled();
  });

  it('restores the original core PDF state when an in-flight handoff fulfills after cleanup', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf', page: 4 } });
    const applyViewState = leaf.setViewState.bind(leaf);
    let settleHandoff: (() => void) | undefined;
    const pendingHandoff = new Promise<void>((resolve) => {
      settleHandoff = resolve;
    });
    const setViewState = vi.spyOn(leaf, 'setViewState').mockImplementation(async (state) => {
      if (state.type === DOCUMENT_VIEW_TYPE) await pendingHandoff;
      await applyViewState(state);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledOnce();
    });
    const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
    for (const cleanup of [...cleanups].reverse()) cleanup();
    settleHandoff?.();

    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledTimes(2);
    });
    expect(leaf.getViewState()).toEqual({
      type: 'pdf',
      state: { file: 'Books/Guide.pdf', page: 4 },
    });
    expect(log).not.toHaveBeenCalled();
  });

  it('does not replace a newer leaf state when a stale handoff fulfills after cleanup', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '', 'Notes/Newer.md': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const applyViewState = leaf.setViewState.bind(leaf);
    let settleHandoff: (() => void) | undefined;
    const pendingHandoff = new Promise<void>((resolve) => {
      settleHandoff = resolve;
    });
    const setViewState = vi.spyOn(leaf, 'setViewState').mockReturnValue(pendingHandoff);

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledOnce();
    });
    const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
    for (const cleanup of [...cleanups].reverse()) cleanup();
    await applyViewState({ type: 'markdown', state: { file: 'Notes/Newer.md' } });
    settleHandoff?.();
    await pendingHandoff;
    await Promise.resolve();

    expect(leaf.getViewState()).toEqual({
      type: 'markdown',
      state: { file: 'Notes/Newer.md' },
    });
    expect(setViewState).toHaveBeenCalledOnce();
  });

  it('contains a failed stale-state restore without logging after cleanup', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    await leaf.setViewState({ type: 'pdf', state: { file: 'Books/Guide.pdf' } });
    const applyViewState = leaf.setViewState.bind(leaf);
    let settleHandoff: (() => void) | undefined;
    const pendingHandoff = new Promise<void>((resolve) => {
      settleHandoff = resolve;
    });
    const setViewState = vi
      .spyOn(leaf, 'setViewState')
      .mockImplementationOnce(async (state) => {
        await pendingHandoff;
        await applyViewState(state);
      })
      .mockRejectedValueOnce(new Error('leaf unavailable during restore'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await plugin.onload();
    app.workspace.trigger('file-open', pdfFile(app));
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledOnce();
    });
    const cleanups = (plugin as unknown as { cleanups__: Array<() => unknown> }).cleanups__;
    for (const cleanup of [...cleanups].reverse()) cleanup();
    settleHandoff?.();
    await vi.waitFor(() => {
      expect(setViewState).toHaveBeenCalledTimes(2);
    });
    await Promise.resolve();

    expect(log).not.toHaveBeenCalled();
  });

  it('ignores non-PDF view states and missing or non-PDF file paths', async () => {
    const app = App.createConfigured__({ files: { 'Books/Guide.pdf': '' } });
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const leaf = app.workspace.getLeaf(false);
    const getLeaves = vi.spyOn(app.workspace, 'getLeavesOfType').mockReturnValue([leaf]);
    const setViewState = vi.spyOn(leaf, 'setViewState');
    const getViewState = vi.spyOn(leaf, 'getViewState');
    await plugin.onload();

    for (const state of [
      { type: 'markdown', state: { file: 'Books/Guide.pdf' } },
      { type: 'pdf', state: {} },
      { type: 'pdf', state: { file: 'Books/Guide.md' } },
    ] as const) {
      setViewState.mockClear();
      getViewState.mockReturnValueOnce(state);
      app.workspace.trigger('layout-change');
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      expect(setViewState).not.toHaveBeenCalled();
    }
    expect(getLeaves).toHaveBeenCalled();
  });

  it('keeps the command palette and Settings empty even after opening a reader', async () => {
    const { plugin, createView } = readerStartup();
    const settings = vi.spyOn(plugin, 'addSettingTab');
    const commands = vi.spyOn(plugin, 'addCommand');
    await plugin.onload();
    createView();
    expect(commands).not.toHaveBeenCalled();
    expect(registeredCommands(plugin).size).toBe(0);
    expect(settings).not.toHaveBeenCalled();
  });

  it('shares one save coordinator across reader views without loading PDF.js', async () => {
    const { plugin, createView } = readerStartup();
    const loadRuntime = vi.spyOn(PdfRuntimeLoader.prototype, 'load');

    await plugin.onload();

    const coordinator = (view: AbyssDocumentView) =>
      (view as unknown as { controller: { saveCoordinator: DocumentSaveCoordinator } }).controller
        .saveCoordinator;
    const first = coordinator(createView());
    expect(first).toBeInstanceOf(DocumentSaveCoordinator);
    expect(coordinator(createView())).toBe(first);
    expect(loadRuntime).not.toHaveBeenCalled();
  });

  it('defers settings I/O, shares the first read and ignores a view closed while waiting', async () => {
    const { app, plugin, load, createView, open } = readerStartup();
    const mount = vi
      .spyOn(PdfDocumentAdapter.prototype, 'open')
      .mockImplementation(async () => documentSession('one').session);
    await plugin.onload();
    const first = createView();
    const second = createView();
    expect(load).not.toHaveBeenCalled();
    let finish: ((data: PluginData) => void) | undefined;
    load.mockReturnValue(
      new Promise<PluginData>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = [open(first), open(second)];
    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledOnce();
    });
    expect(
      readerPerformanceSnapshot().marks.filter(({ name }) => name === 'reader-intent'),
    ).toHaveLength(2);
    expect(mount).not.toHaveBeenCalled();
    const closing = first.onUnloadFile(pdfFile(app));
    finish?.({ ...DEFAULT_DATA, profile: 'dark' });
    await Promise.all([...pending, closing]);
    expect(mount).toHaveBeenCalledOnce();
    expect(first.contentEl.querySelector('[data-region="document"]')).toBeNull();
    expect(second.contentEl.querySelector('[data-region="document"]')).not.toBeNull();
    expect(plugin.data.profile).toBe('dark');
    await open(createView());
    expect(load).toHaveBeenCalledOnce();
  });

  it('retries failed settings reads at the reader boundary without writing defaults', async () => {
    const { plugin, load, createView } = readerStartup();
    const mount = vi
      .spyOn(PdfDocumentAdapter.prototype, 'open')
      .mockResolvedValue(documentSession('one').session);
    const resolve = vi
      .spyOn(ReaderController.prototype, 'resolveAnnotationLink')
      .mockResolvedValue(true);
    const save = vi.spyOn(plugin, 'saveData');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await plugin.onload();
    load.mockRejectedValueOnce(new Error('Read failed'));
    const view = createView();
    await view.setState(
      { file: 'Books/Guide.pdf', subpath: '#page=2&annotation=12R' },
      { history: false },
    );
    expect(mount).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(view.contentEl.textContent).toContain('Could not read the reader settings.');
    view.contentEl.querySelector<HTMLButtonElement>('[data-action="retry"]')?.click();
    await vi.waitFor(() => {
      expect(resolve).toHaveBeenCalledExactlyOnceWith({ id: '12R', page: 2 });
    });
    expect(mount).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
  });

  it('wires conflict and destructive recovery confirmations through native modals', async () => {
    const app = App.createConfigured__();
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const registerView = vi.spyOn(plugin, 'registerView');
    const openConflict = vi.spyOn(SaveConflictModal.prototype, 'open').mockImplementation(() => {});
    vi.spyOn(SaveConflictModal.prototype, 'waitForChoice').mockResolvedValue('cancel');
    const openRecovery = vi.spyOn(SaveRecoveryModal.prototype, 'open').mockImplementation(() => {});
    vi.spyOn(SaveRecoveryModal.prototype, 'waitForChoice').mockResolvedValue(false);
    await plugin.onload();
    const creator = registerView.mock.calls.find(([type]) => type === DOCUMENT_VIEW_TYPE)?.[1];
    if (creator === undefined) throw new Error('Expected the document view creator.');
    const view = creator(WorkspaceLeaf.create2__(app).asOriginalType3__());
    const controller = (
      view as unknown as {
        controller: {
          services: {
            resolveSaveConflict(path: string): Promise<SaveConflictAction>;
            confirmSaveRecovery(path: string): Promise<boolean>;
          };
        };
      }
    ).controller;

    await expect(controller.services.resolveSaveConflict('Books/Guide.pdf')).resolves.toBe(
      'cancel',
    );
    await expect(controller.services.confirmSaveRecovery('Guide.pdf')).resolves.toBe(false);
    expect(openConflict).toHaveBeenCalledOnce();
    expect(openRecovery).toHaveBeenCalledOnce();
  });

  it('keeps preferences in the reader and leaves the plugin settings list empty', async () => {
    const plugin = createPlugin();
    const register = vi.spyOn(plugin, 'addSettingTab');
    await plugin.onload();
    expect(register).not.toHaveBeenCalled();
  });

  it('loads absent data silently with reader defaults', async () => {
    const { plugin, createView, open } = readerStartup();
    vi.spyOn(PdfDocumentAdapter.prototype, 'open').mockResolvedValue(
      documentSession('one').session,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await plugin.onload();
    await open(createView());
    expect(plugin.data).toBe(DEFAULT_DATA);
    expect(notice).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('opens Customize tools with the last saved pins after closing during autosave', async () => {
    const entries = capturedMenuItems();
    const session = documentSession('tools');
    Object.assign(session.session, { capabilities: new Set(['annotation-write']) });
    Object.assign(session.viewport, { annotationEditor: { setMarkupColor: vi.fn() } });
    const reader = await loadedReader(DEFAULT_DATA, session);
    let finish!: () => void;
    reader.saveData.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const dialogs: ReaderPreferencesModal[] = [];
    vi.spyOn(ReaderPreferencesModal.prototype, 'open').mockImplementation(function (
      this: ReaderPreferencesModal,
    ) {
      document.body.append(this.containerEl);
      this.onOpen();
      dialogs.push(this);
    });
    reader.view.contentEl.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    const customize = entries.find((entry) => entry.title === 'Customize tools…');
    if (customize === undefined) throw new Error('Missing Customize tools');
    customize.click();
    await vi.waitFor(() => {
      expect(dialogs).toHaveLength(1);
    });
    dialogs[0]?.contentEl.querySelector<HTMLInputElement>('[data-tool=ink]')?.click();
    dialogs[0]?.onClose();
    customize.click();
    finish();
    await vi.waitFor(() => {
      expect(dialogs).toHaveLength(2);
    });
    const reopened = dialogs[1]?.contentEl;
    expect(reopened?.querySelector<HTMLInputElement>('[data-tool=ink]')?.checked).toBe(false);
    reopened?.querySelector<HTMLInputElement>('[data-tool=area]')?.click();
    dialogs[1]?.onClose();
    await vi.waitFor(() => {
      expect(reader.plugin.data.tools).toEqual(['highlight', 'freetext']);
    });
    if (reader.view.file !== null) await reader.view.onUnloadFile(reader.view.file);
  });

  it('waits for a delayed opt-in before reopening translation settings', async () => {
    const entries = capturedMenuItems();
    const session = documentSession('translation');
    Object.assign(session.session, {
      capabilities: new Set(['text-selection']),
      annotationCapabilities: { canCopyText: true, readOnlyReason: null },
    });
    Object.assign(session.viewport, { selectionObserver: { onSelection: () => () => undefined } });
    const reader = await loadedReader(DEFAULT_DATA, session);
    const refresh = vi.spyOn(reader.view, 'refreshReadingSettings');
    vi.spyOn(reader.plugin.app.workspace, 'getLeavesOfType').mockReturnValue([
      { view: reader.view },
    ] as unknown as ReturnType<typeof reader.plugin.app.workspace.getLeavesOfType>);
    const toggles = vi.spyOn(ToggleComponent.prototype, 'constructor3__');
    const dialogs: ReaderPreferencesModal[] = [];
    vi.spyOn(ReaderPreferencesModal.prototype, 'open').mockImplementation(function (
      this: ReaderPreferencesModal,
    ) {
      this.onOpen();
      dialogs.push(this);
    });
    let finish!: () => void;
    reader.saveData.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    reader.view.contentEl.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    const menu = entries.find((entry) => entry.title === 'Translation…');
    if (menu === undefined) throw new Error('Missing translation settings');
    menu.click();
    await vi.waitFor(() => {
      expect(dialogs).toHaveLength(1);
    });
    const toggle = toggles.mock.contexts[0];
    if (!(toggle instanceof ToggleComponent)) throw new Error('Missing switch');
    toggle.onClick();
    dialogs[0]?.contentEl.querySelector<HTMLButtonElement>('[data-action=save]')?.click();
    dialogs[0]?.onClose();
    menu.click();
    await vi.waitFor(() => {
      expect(reader.saveData).toHaveBeenCalledOnce();
    });
    expect(dialogs).toHaveLength(1);
    finish();
    await vi.waitFor(() => {
      expect(dialogs).toHaveLength(2);
    });
    const reopened = toggles.mock.contexts[1];
    if (!(reopened instanceof ToggleComponent)) throw new Error('Missing switch');
    expect(reopened.getValue()).toBe(true);
    expect(refresh).toHaveBeenCalledWith('translation');
    dialogs[1]?.onClose();
    if (reader.view.file !== null) await reader.view.onUnloadFile(reader.view.file);
  });
  it('applies a custom paper choice through the reader and refreshes other leaves', async () => {
    const entries = capturedMenuItems();
    const session = documentSession('theme');
    vi.spyOn(ReaderPreferencesModal.prototype, 'open').mockImplementation(function (
      this: ReaderPreferencesModal,
    ) {
      document.body.append(this.containerEl);
      this.onOpen();
    });
    const reader = await loadedReader(DEFAULT_DATA, session);
    const refresh = vi.spyOn(reader.view, 'refreshReadingSettings');
    vi.spyOn(reader.plugin.app.workspace, 'getLeavesOfType').mockReturnValue([
      { view: reader.view },
      { view: {} },
    ] as unknown as ReturnType<typeof reader.plugin.app.workspace.getLeavesOfType>);
    reader.view.contentEl.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    expect(entries.find((item) => item.title === 'Annotation colors…')).toBeUndefined();
    entries.find((item) => item.title === 'Custom…')?.click();
    const paper = document.querySelector<HTMLInputElement>(
      '.abyss-documents-settings [aria-label="Paper"]',
    );
    if (paper === null) throw new Error('Missing paper color');
    paper.value = '#abcdef';
    document
      .querySelector<HTMLButtonElement>('.abyss-documents-settings [data-action="save"]')
      ?.click();
    await vi.waitFor(() => {
      expect(reader.plugin.data.profile).toBe('custom');
    });
    expect(reader.plugin.data.custom.background).toBe('#abcdef');
    expect(refresh).toHaveBeenCalledWith();
    expect(refresh).toHaveBeenCalledWith('profile');
    expect(session.setReadingColors).toHaveBeenLastCalledWith(
      expect.objectContaining({ pageColors: reader.plugin.data.custom }),
    );
    if (reader.view.file !== null) await reader.view.onUnloadFile(reader.view.file);
  });

  it('shares profile, layout and image inversion across open and new readers without echoing writes', async () => {
    const { app, plugin, createView, open } = readerStartup();
    const [first, second, third] = [
      documentSession('a'),
      documentSession('b'),
      documentSession('c'),
    ] as const;
    vi.spyOn(PdfDocumentAdapter.prototype, 'open')
      .mockResolvedValueOnce(first.session)
      .mockResolvedValueOnce(second.session)
      .mockResolvedValueOnce(third.session);
    const save = vi.spyOn(plugin, 'saveData');
    const menus = capturedMenuItems();
    await plugin.onload();
    const source = createView();
    const peer = createView();
    await open(source);
    await open(peer);
    vi.spyOn(app.workspace, 'getLeavesOfType').mockReturnValue([
      { view: source },
      { view: peer },
    ] as unknown as ReturnType<typeof app.workspace.getLeavesOfType>);
    source.contentEl.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    for (const choice of ['Sepia', 'Two pages', 'Invert images']) {
      const item = menus.find((entry) => entry.title === choice);
      if (item === undefined) throw new Error(`Missing reader choice ${choice}`);
      item.click();
    }
    await vi.waitFor(() => {
      expect(second.viewport.imagesInverted).toBe(true);
    });
    const fresh = createView();
    await open(fresh);
    for (const reader of [first, second, third]) {
      expect(reader.setReadingColors).toHaveBeenLastCalledWith(resolved(BUILTIN_PROFILES.sepia));
      expect(reader.setLayout).toHaveBeenLastCalledWith({
        pages: 'facing',
        scrolling: 'continuous',
      });
      expect(reader.viewport.imagesInverted).toBe(true);
    }
    expect(save).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(save.mock.calls)).not.toContain('ByFingerprint');
    for (const view of [source, peer, fresh])
      if (view.file !== null) await view.onUnloadFile(view.file);
  });

  it('resynchronizes tabs with the last saved choice if a rapid second change fails', async () => {
    const { app, plugin, createView, open } = readerStartup();
    const first = documentSession('first');
    const second = documentSession('second');
    vi.spyOn(PdfDocumentAdapter.prototype, 'open')
      .mockResolvedValueOnce(first.session)
      .mockResolvedValueOnce(second.session);
    const save = vi
      .spyOn(plugin, 'saveData')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk full'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const menus = capturedMenuItems();
    await plugin.onload();
    const source = createView();
    const peer = createView();
    await open(source);
    await open(peer);
    vi.spyOn(app.workspace, 'getLeavesOfType').mockReturnValue([
      { view: source },
      { view: peer },
    ] as unknown as ReturnType<typeof app.workspace.getLeavesOfType>);
    source.contentEl.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    menus.find((entry) => entry.title === 'Sepia')?.click();
    menus.find((entry) => entry.title === 'Dark')?.click();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledOnce();
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(plugin.data.profile).toBe('sepia');
    for (const reader of [first, second])
      expect(reader.setReadingColors).toHaveBeenLastCalledWith(resolved(BUILTIN_PROFILES.sepia));
    for (const view of [source, peer]) if (view.file !== null) await view.onUnloadFile(view.file);
  });

  it('restores image inversion and saves an explicit off choice separately from document colors', async () => {
    const session = documentSession('book');
    const menus = capturedMenuItems();
    const reader = await loadedReader({ ...DEFAULT_DATA, invertImages: true }, session);
    expect(session.viewport.imagesInverted).toBe(true);
    reader.view.contentEl.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    menus.find((item) => item.title === 'Invert images')?.click();
    expect(session.viewport.imagesInverted).toBe(false);
    await vi.waitFor(() => {
      expect(reader.plugin.data.invertImages).toBe(false);
    });
    if (reader.view.file !== null) await reader.view.onUnloadFile(reader.view.file);
  });
  it('restores and saves shared profiles through the loaded plugin data store', async () => {
    const fingerprint = 'stable-fingerprint';
    const data: PluginData = {
      ...DEFAULT_DATA,
      profile: 'dark',
    };
    const session = documentSession(fingerprint);
    const entries = capturedMenuItems();
    const reader = await loadedReader(data, session);

    expect(session.setReadingColors).toHaveBeenLastCalledWith(resolved(BUILTIN_PROFILES.dark));
    const profile = reader.view.contentEl.querySelector<HTMLButtonElement>(
      '[data-control="overflow"]',
    );
    if (profile === null) throw new Error('Expected More options.');
    profile.click();
    entries.find((entry) => entry.title === 'Light')?.click();
    await vi.waitFor(() => {
      expect(reader.saveData).toHaveBeenCalledOnce();
    });

    expect(reader.plugin.data.profile).toBe('light');
    expect(reader.saveData.mock.calls[0]?.[0]).toMatchObject({
      profile: 'light',
    });
    if (reader.view.file !== null) await reader.view.onUnloadFile(reader.view.file);
  });

  it('does not import global preferences or previous view data', async () => {
    const { plugin, createView, load, open } = readerStartup();
    vi.spyOn(PdfDocumentAdapter.prototype, 'open').mockResolvedValue(
      documentSession('one').session,
    );
    load.mockResolvedValue({
      schemaVersion: 2,
      settings: { reading: { defaultProfile: 'dark' } },
      view: { profileByFingerprint: { test: 'dark' } },
    });
    const save = vi.spyOn(plugin, 'saveData');
    await plugin.onload();
    await open(createView());
    expect(plugin.data).toEqual(DEFAULT_DATA);
    expect(save).not.toHaveBeenCalled();
  });

  it('restores and saves shared layouts through the loaded plugin data store', async () => {
    const fingerprint = 'layout-fingerprint';
    const remembered = { pages: 'facing', scrolling: 'page-by-page' } as const;
    const data: PluginData = {
      ...DEFAULT_DATA,
      layout: remembered,
    };
    const session = documentSession(fingerprint);
    const entries = capturedMenuItems();
    const reader = await loadedReader(data, session);

    expect(session.setLayout).toHaveBeenCalledWith(remembered);
    const layout = reader.view.contentEl.querySelector<HTMLButtonElement>(
      '[data-control="overflow"]',
    );
    if (layout === null) throw new Error('Expected More options.');
    layout.click();
    entries.find((entry) => entry.title === 'Single page')?.click();
    await vi.waitFor(() => {
      expect(reader.saveData).toHaveBeenCalledOnce();
    });

    expect(reader.plugin.data.layout).toEqual({
      pages: 'single',
      scrolling: 'page-by-page',
    });
    expect(reader.saveData.mock.calls[0]?.[0]).toMatchObject({
      layout: { pages: 'single', scrolling: 'page-by-page' },
    });
    if (reader.view.file !== null) await reader.view.onUnloadFile(reader.view.file);
  });
});

it('opens OCR from the invoking reader and targets its leaf for the result', async () => {
  const { plugin, view } = await loadedReader(DEFAULT_DATA, documentSession('ocr'));
  const open = vi.spyOn(OcrModal.prototype, 'open').mockImplementation(() => {});
  const services = (
    view as unknown as { controller: { services: { openOcr: (context: OcrContext) => void } } }
  ).controller.services;
  const context = { pageIndex: 1, signal: new AbortController().signal } as OcrContext;
  services.openOcr(context);
  expect(open).toHaveBeenCalledOnce();
  const dialog = open.mock.contexts[0] as { run: (job: OcrJob) => Promise<boolean> };
  const run = vi.spyOn(ocrJobs, 'runOcr').mockResolvedValue(true);
  await dialog.run({} as OcrJob);
  const publication = run.mock.calls[0]?.[0];
  const file = pdfFile(plugin.app as unknown as App);
  const openFile = vi.spyOn(view.leaf, 'openFile').mockResolvedValue(undefined);
  await publication?.open(file);
  expect(openFile).toHaveBeenCalledWith(file);
  plugin.unload();
});

async function comicReader(pageHeights = [800, 800], viewportHeight = 300) {
  const path = 'Books/Panels.cbz';
  const app = App.createConfigured__({ files: { [path]: '', 'Books/Panels (recovered).cbz': '' } });
  const file = pdfFile(app, path);
  const original = comicZip(
    pageHeights.map((height, index) => {
      const data = comicImage.slice();
      const dimensions = new DataView(data.buffer);
      dimensions.setUint32(16, 400);
      dimensions.setUint32(20, height);
      return { name: `${index + 1}.png`, data };
    }),
  );
  const state = {
    bytes: original.slice(),
    copy: new Uint8Array(),
    afterWrite: (_data: ArrayBuffer) => {},
  };
  Object.defineProperty(file.stat, 'size', { get: () => state.bytes.byteLength });
  const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
  const registered = vi.spyOn(plugin, 'registerView');
  vi.spyOn(plugin, 'loadData').mockResolvedValue(null);
  const read = vi
    .spyOn(plugin.app.vault, 'readBinary')
    .mockImplementation(async (f) =>
      f === file ? state.bytes.slice().buffer : state.copy.slice().buffer,
    );
  const write = vi.spyOn(plugin.app.vault, 'modifyBinary').mockImplementation(async (f, data) => {
    expect(f).toBe(file);
    state.bytes = new Uint8Array(data).slice();
    state.afterWrite(data);
  });
  const create = vi
    .spyOn(plugin.app.vault, 'createBinary')
    .mockImplementation(async (name, data) => {
      state.copy = new Uint8Array(data).slice();
      return { ...file, path: name, stat: { ...file.stat, size: state.copy.byteLength } };
    });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(viewportHeight);
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() });
  Object.assign(HTMLImageElement.prototype, { decode: vi.fn(async () => undefined) });
  Object.assign(HTMLCanvasElement.prototype, { getContext: () => ({ drawImage: vi.fn() }) });
  plugin.load();
  const open = async () => {
    const make = registered.mock.calls.find(([id]) => id === DOCUMENT_VIEW_TYPE)?.[1];
    const view = make?.(WorkspaceLeaf.create2__(app).asOriginalType3__());
    if (!(view instanceof AbyssDocumentView)) throw new Error('Missing document view');
    view.load();
    await view.setState({ file: path }, { history: false });
    const root = () => {
      const el = view.contentEl.querySelector<HTMLElement>('[data-document-viewport]');
      if (el === null) throw new Error(view.contentEl.textContent);
      return el;
    };
    const controller = (view as unknown as { controller: ReaderController }).controller;
    return {
      view,
      root,
      controller,
      close: async () => {
        await view.onUnloadFile(file);
        view.unload();
      },
    };
  };
  return { original, state, file, read, write, create, open, plugin };
}

describe('portable comic progress', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function scroll(root: HTMLElement, top: number): void {
    root.scrollTop = top;
    root.dispatchEvent(new Event('scroll'));
  }

  it('saves after five seconds of rest and throttles a fast repeat from verified completion', async () => {
    const { write, open, plugin } = await comicReader();
    const reader = await open();
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).not.toHaveBeenCalled();
    scroll(reader.root(), 100);
    await vi.advanceTimersByTimeAsync(4_000);
    scroll(reader.root(), 200);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reader.controller.annotationSaveLifecycleSnapshot()?.inFlight).toBe(false);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await reader.controller.saveDocument(false);
    expect(write).toHaveBeenCalledOnce();
    scroll(reader.root(), 350);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(reader.controller.annotationSaveLifecycleSnapshot()?.inFlight).toBe(false);
    expect(write).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await reader.controller.saveDocument(false);
    expect(write).toHaveBeenCalledTimes(2);
    scroll(reader.root(), 130);
    scroll(reader.root(), 350);
    await vi.advanceTimersByTimeAsync(10_000);
    await reader.close();
    expect(write).toHaveBeenCalledTimes(2);
    plugin.unload();
  });

  it('bounds continuous motion from the first unsaved scroll and cancels pending timers on close', async () => {
    const { write, open, plugin } = await comicReader();
    const reader = await open();
    vi.useFakeTimers();
    for (let i = 1; i <= 8; i++) {
      scroll(reader.root(), 100 * i);
      if (i < 8) await vi.advanceTimersByTimeAsync(4_000);
    }
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reader.controller.annotationSaveLifecycleSnapshot()?.inFlight).toBe(false);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await reader.controller.saveDocument(false);
    expect(write).toHaveBeenCalledOnce();
    scroll(reader.root(), 978);
    await reader.close();
    await vi.advanceTimersByTimeAsync(180_000);
    const reopened = await open();
    expect(reopened.root().scrollTop).toBeCloseTo(978, 1);
    await reopened.close();
    expect(write).toHaveBeenCalledTimes(2);
    plugin.unload();
  });

  function blockWrite({ write, state }: Awaited<ReturnType<typeof comicReader>>) {
    let release!: () => void;
    let start!: () => void;
    let fail!: (cause: Error) => void;
    const entered = new Promise<void>((resolve) => {
      start = resolve;
    });
    const resume = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    write.mockImplementationOnce(async (_file, data) => {
      start();
      await resume;
      state.bytes = new Uint8Array(data).slice();
    });
    return { entered, release, fail };
  }

  it('coalesces during a slow save and waits three verified durations before repeating', async () => {
    const comic = await comicReader();
    const { write, open, plugin } = comic;
    const reader = await open();
    const gate = blockWrite(comic);
    vi.useFakeTimers();
    scroll(reader.root(), 100);
    const saving = reader.controller.saveDocument();
    await gate.entered;
    scroll(reader.root(), 200);
    await vi.advanceTimersByTimeAsync(31_000);
    scroll(reader.root(), 978);
    await vi.advanceTimersByTimeAsync(1_000);
    gate.release();
    await saving;
    expect(write).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(95_999);
    expect(reader.controller.annotationSaveLifecycleSnapshot()?.inFlight).toBe(false);
    expect(write).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await reader.controller.saveDocument(false);
    expect(write).toHaveBeenCalledTimes(2);
    await reader.close();
    const reopened = await open();
    expect(reopened.root().scrollTop).toBeCloseTo(978, 1);
    await reopened.close();
    expect(write).toHaveBeenCalledTimes(2);
    plugin.unload();
  });

  it.each(['hide', 'switch', 'save', 'open another file', 'close'])(
    'flushes just the latest anchor if %s arrives during a write',
    async (action) => {
      const comic = await comicReader();
      const { write, open, plugin } = comic;
      const reader = await open();
      const gate = blockWrite(comic);
      vi.useFakeTimers();
      const { workspace } = plugin.app;
      workspace.trigger('active-leaf-change', reader.view.leaf);
      scroll(reader.root(), 100);
      const saving = reader.controller.saveDocument();
      await gate.entered;
      scroll(reader.root(), 230);
      let actionDone: Promise<void> | undefined;
      if (action === 'hide') {
        const owner = reader.root().doc;
        vi.spyOn(owner, 'hidden', 'get').mockReturnValue(true);
        owner.dispatchEvent(new Event('visibilitychange'));
      } else if (action === 'switch') workspace.trigger('active-leaf-change', null);
      else if (action === 'save') actionDone = reader.controller.saveDocument();
      else if (action === 'open another file') {
        const next = plugin.app.vault.getFileByPath('Books/Panels (recovered).cbz');
        if (next === null) throw new Error('Missing second file');
        comic.state.copy = comic.original.slice();
        next.stat.size = comic.state.copy.byteLength;
        actionDone = reader.controller.open(next, reader.view.contentEl);
      } else actionDone = reader.close();
      await vi.advanceTimersByTimeAsync(0);
      scroll(reader.root(), 978);
      gate.release();
      await Promise.all([saving, actionDone]);
      expect(write).toHaveBeenCalledTimes(2);
      if (action !== 'close') await reader.close();
      const reopened = await open();
      expect(reopened.root().scrollTop).toBeCloseTo(978, 1);
      await reopened.close();
      expect(write).toHaveBeenCalledTimes(2);
      plugin.unload();
    },
  );

  it('does not requeue a forced follow-up against a failed base or retry it on close', async () => {
    const comic = await comicReader();
    const { write, open, plugin } = comic;
    const reader = await open();
    const gate = blockWrite(comic);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    scroll(reader.root(), 100);
    const saving = reader.controller.saveDocument();
    await gate.entered;
    scroll(reader.root(), 200);
    reader.controller.checkpointReadingPosition();
    gate.fail(new Error('Cannot write'));
    await saving;
    await vi.advanceTimersByTimeAsync(180_000);
    await reader.close();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('reading position'),
      expect.anything(),
    );
    expect(write).toHaveBeenCalledOnce();
    plugin.unload();
  });

  it('allows a new motion after a failed automatic write without a repeat penalty or busy retry', async () => {
    const { write, open, plugin } = await comicReader();
    const reader = await open();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    write.mockRejectedValueOnce(new Error('Cannot write'));
    scroll(reader.root(), 100);
    await vi.advanceTimersByTimeAsync(5_000);
    await reader.controller.saveDocument(false);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('reading position'),
      expect.anything(),
    );
    expect(write).toHaveBeenCalledOnce();
    scroll(reader.root(), 200);
    await vi.advanceTimersByTimeAsync(5_000);
    await reader.controller.saveDocument(false);
    expect(write).toHaveBeenCalledTimes(2);
    await reader.close();
    plugin.unload();
  });

  async function finishReplacement(...views: AbyssDocumentView[]) {
    await vi.waitFor(
      () => {
        for (const view of views)
          expect(view.contentEl.querySelectorAll('[data-document-viewport]')).toHaveLength(2);
      },
      { interval: 5 },
    );
    await vi.advanceTimersByTimeAsync(2_000);
  }

  async function markedComic(bytes: Uint8Array, pageIndex: number) {
    const archive = await CbzArchive.open(bytes);
    const marked = archive.write({
      pageIndex,
      x: 0.5,
      y: 0,
      viewX: 0.5,
      viewY: 0,
      scale: 'page-width',
    });
    archive.destroy();
    return marked;
  }

  it.each(['inactive', 'hidden', 'active'])(
    'handles a same-stat vault replacement while %s even if the tab returns during debounce',
    async (activity) => {
      const { original, write, open, plugin, state, file } = await comicReader([800, 800, 800]);
      state.bytes = await markedComic(original, 1);
      const reader = await open();
      const { workspace, vault } = plugin.app;
      const owner = reader.root().doc;
      const hidden = vi.spyOn(owner, 'hidden', 'get').mockReturnValue(false);
      workspace.trigger('active-leaf-change', reader.view.leaf);
      if (activity === 'inactive') workspace.trigger('active-leaf-change', null);
      if (activity === 'hidden') {
        hidden.mockReturnValue(true);
        owner.dispatchEvent(new Event('visibilitychange'));
      }
      const root = reader.root();
      vi.useFakeTimers();
      const size = file.stat.size;
      state.bytes = await markedComic(original, 2);
      expect(file.stat.size).toBe(size);
      vault.trigger('modify', file);
      hidden.mockReturnValue(false);
      workspace.trigger('active-leaf-change', reader.view.leaf);
      await vi.advanceTimersByTimeAsync(300);
      await finishReplacement(reader.view);
      expect(reader.root()).not.toBe(root);
      expect(reader.root().scrollTop).toBeCloseTo(activity === 'active' ? 808 : 1616, 1);
      workspace.trigger('active-leaf-change', null);
      await reader.close();
      expect(write).not.toHaveBeenCalled();
      plugin.unload();
    },
  );

  it('keeps the original idle deadline for a scroll carried over a verified peer reload', async () => {
    const comic = await comicReader();
    const { write, open, plugin } = comic;
    const first = await open();
    const second = await open();
    const gate = blockWrite(comic);
    vi.useFakeTimers();
    scroll(first.root(), 100);
    const saving = first.controller.saveDocument();
    await gate.entered;
    scroll(second.root(), 978);
    await vi.advanceTimersByTimeAsync(3_000);
    gate.release();
    await saving;
    expect(second.root().scrollTop).toBeCloseTo(978, 1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(second.controller.annotationSaveLifecycleSnapshot()?.inFlight).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await second.controller.saveDocument(false);
    expect(write).toHaveBeenCalledTimes(2);
    await first.close();
    await second.close();
    plugin.unload();
  });

  async function peerReaders() {
    const comic = await comicReader([800, 800, 800]);
    const { read, open, state, original } = comic;
    state.bytes = await markedComic(original, 0);
    const writer = await open();
    const peer = await open();
    const root = peer.root();
    async function saveWithPeerRead(onRead: () => void, beforeRead?: () => void) {
      const gate = blockWrite(comic);
      scroll(writer.root(), 100);
      const saving = writer.controller.saveDocument();
      await gate.entered;
      beforeRead?.();
      // The writer reads back its own bytes before the peer opens the file.
      read.mockImplementationOnce(async () => state.bytes.slice().buffer);
      read.mockImplementationOnce(async () => {
        onRead();
        return state.bytes.slice().buffer;
      });
      gate.release();
      await saving;
    }
    return { ...comic, writer, peer, root, saveWithPeerRead };
  }

  it('refuses to write a pending scroll against an external marker read in place of a peer save', async () => {
    const { write, plugin, state, original, writer, peer, root, saveWithPeerRead } =
      await peerReaders();
    const incoming = await markedComic(original, 2);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    await saveWithPeerRead(
      () => {
        state.bytes = incoming;
      },
      () => {
        scroll(root, 978);
      },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await peer.controller.saveDocument(false);
    expect(write).toHaveBeenCalledOnce();
    expect(peer.root()).toBe(root);
    expect(peer.root().scrollTop).toBeCloseTo(978, 1);
    expect(peer.view.contentEl.dataset['saveConflict']).toBe('true');
    await peer.controller.saveDocument();
    await writer.close();
    await peer.close();
    expect(write).toHaveBeenCalledOnce();
    expect(state.bytes).toEqual(incoming);
    plugin.unload();
  });

  it('keeps the live reader and retries a failed peer read with its pending scroll', async () => {
    const { write, open, plugin, writer, peer, root, saveWithPeerRead } = await peerReaders();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await saveWithPeerRead(
      () => {
        throw new Error('Cannot read');
      },
      () => {
        scroll(root, 978);
      },
    );
    expect(peer.view.contentEl.querySelector('[data-document-viewport]')).toBe(root);
    expect(root.scrollTop).toBeCloseTo(978, 1);
    expect(peer.view.contentEl.dataset['saveConflict']).toBe('true');
    const message = notice.mock.calls.find(([value]) => value instanceof DocumentFragment)?.[0];
    if (!(message instanceof DocumentFragment)) throw new Error('Missing retry action');
    message.querySelector<HTMLButtonElement>('[data-action="retry-save"]')?.click();
    await vi.waitFor(() => {
      expect(peer.view.contentEl.dataset['saveConflict']).toBeUndefined();
    });
    expect(peer.root().scrollTop).toBeCloseTo(978, 1);
    await writer.close();
    await peer.close();
    expect(write).toHaveBeenCalledTimes(2);
    const reopened = await open();
    expect(reopened.root().scrollTop).toBeCloseTo(978, 1);
    await reopened.close();
    plugin.unload();
  });

  it('carries motion during a verified peer read into the saved position', async () => {
    const { write, open, plugin, writer, peer, root, saveWithPeerRead } = await peerReaders();
    await saveWithPeerRead(() => {
      scroll(root, 978);
    });
    expect(peer.root().scrollTop).toBeCloseTo(978, 1);
    await writer.close();
    await peer.close();
    expect(write).toHaveBeenCalledTimes(2);
    const reopened = await open();
    expect(reopened.root().scrollTop).toBeCloseTo(978, 1);
    await reopened.close();
    plugin.unload();
  });

  it('leaves the mounted reader alone on a late unchanged notification after a save', async () => {
    const { write, open, plugin, file } = await comicReader();
    const reader = await open();
    const root = reader.root();
    scroll(root, 978);
    await reader.controller.saveDocument();
    await reader.controller.refreshChangedFile(file);
    expect(reader.root()).toBe(root);
    await reader.close();
    expect(write).toHaveBeenCalledOnce();
    plugin.unload();
  });

  it('adopts a verified peer marker in an idle tab without rereading the notification or echoing it', async () => {
    const { read, write, open, plugin, state, file } = await comicReader();
    const active = await open();
    const idle = await open();
    const { workspace, vault } = plugin.app;
    workspace.trigger('active-leaf-change', active.view.leaf);
    state.afterWrite = () => {
      vault.trigger('modify', file);
    };
    vi.useFakeTimers();
    scroll(active.root(), 978);
    await active.controller.saveDocument();
    expect(idle.root().scrollTop).toBeCloseTo(978, 1);
    read.mockClear();
    await vi.advanceTimersByTimeAsync(500);
    workspace.trigger('active-leaf-change', idle.view.leaf);
    await active.close();
    await idle.close();
    expect(write).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    plugin.unload();
  });

  it('checks a second same-stat notification during readback verification', async () => {
    const { read, write, open, plugin, state, file, original } = await comicReader([800, 800, 800]);
    const incoming = await markedComic(original, 2);
    const reader = await open();
    const { vault, workspace } = plugin.app;
    workspace.trigger('active-leaf-change', null);
    state.afterWrite = () => {
      vault.trigger('modify', file);
      read.mockImplementationOnce(async () => {
        const readback = state.bytes.slice().buffer;
        state.bytes = incoming;
        vault.trigger('modify', file);
        return readback;
      });
    };
    vi.useFakeTimers();
    scroll(reader.root(), 978);
    await reader.controller.saveDocument();
    read.mockClear();
    await vi.advanceTimersByTimeAsync(300);
    expect(read).toHaveBeenCalledOnce();
    await finishReplacement(reader.view);
    expect(reader.root().scrollTop).toBeCloseTo(1616, 1);
    await reader.close();
    expect(write).toHaveBeenCalledOnce();
    expect(state.bytes).toEqual(incoming);
    plugin.unload();
  });

  it.each(['changed mtime', 'same stat'])(
    'consumes a newer external marker arriving inside a peer remount with %s',
    async (metadata) => {
      const { write, open, plugin, state, file, original } = await comicReader([800, 800, 800]);
      const incoming = await markedComic(original, 2);
      const idle = await open();
      const active = await open();
      const { workspace, vault } = plugin.app;
      workspace.trigger('active-leaf-change', active.view.leaf);
      state.afterWrite = () => {
        vault.trigger('modify', file);
      };
      const mount = vi.spyOn(ComicViewport.prototype, 'mount');
      mount.mockImplementationOnce(async function (this: ComicViewport, host) {
        mount.mockRestore();
        await this.mount(host);
        state.bytes = incoming;
        if (metadata === 'changed mtime') file.stat.mtime += 1000;
        vault.trigger('modify', file);
      });
      vi.useFakeTimers();
      scroll(active.root(), 978);
      await active.controller.saveDocument();
      expect(idle.root().scrollTop).toBeCloseTo(978, 1);
      await vi.advanceTimersByTimeAsync(300);
      await finishReplacement(idle.view, active.view);
      expect(idle.root().scrollTop).toBeCloseTo(1616, 1);
      expect(active.root().scrollTop).toBeCloseTo(978, 1);
      await active.close();
      await idle.close();
      expect(write).toHaveBeenCalledOnce();
      expect(state.bytes).toEqual(incoming);
      plugin.unload();
    },
  );

  it.each(['before', 'during'])(
    'retains motion %s a failed hidden flush and queued external refresh',
    async (when) => {
      const comic = await comicReader([800, 800, 800]);
      const { read, write, open, plugin, state, file, original } = comic;
      const incoming = await markedComic(original, 2);
      const reader = await open();
      const root = reader.root();
      const gate = blockWrite(comic);
      const refresh = vi.spyOn(reader.controller, 'refreshChangedFile');
      const notice = vi.spyOn(Notice.prototype, 'constructor__');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.useFakeTimers();
      plugin.app.workspace.trigger('active-leaf-change', reader.view.leaf);
      scroll(root, when === 'before' ? 978 : 100);
      const saving = reader.controller.saveDocument();
      await gate.entered;
      if (when === 'during') scroll(root, 978);
      vi.spyOn(root.doc, 'hidden', 'get').mockReturnValue(true);
      root.doc.dispatchEvent(new Event('visibilitychange'));
      state.bytes = incoming;
      plugin.app.vault.trigger('modify', file);
      gate.fail(new Error('The file changed'));
      await saving;
      read.mockClear();
      await vi.advanceTimersByTimeAsync(300);
      expect(refresh).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
      await refresh.mock.results[0]?.value;
      expect(reader.root().scrollTop).toBeCloseTo(978, 1);
      await reader.close();
      expect(state.bytes).toEqual(incoming);
      expect(write).toHaveBeenCalledOnce();
      expect(
        notice.mock.calls.filter(([message]) => message instanceof DocumentFragment),
      ).toHaveLength(1);
      plugin.unload();
    },
  );

  it.each(['before', 'during'])(
    'retries the latest motion %s a failed write only on explicit save',
    async (when) => {
      const comic = await comicReader();
      const { write, open, plugin } = comic;
      const reader = await open();
      const gate = blockWrite(comic);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.useFakeTimers();
      scroll(reader.root(), when === 'before' ? 978 : 100);
      const saving = reader.controller.saveDocument();
      await gate.entered;
      if (when === 'during') scroll(reader.root(), 978);
      gate.fail(new Error('Cannot write'));
      await saving;
      reader.controller.checkpointReadingPosition();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(write).toHaveBeenCalledOnce();
      await reader.controller.saveDocument();
      expect(write).toHaveBeenCalledTimes(2);
      await reader.close();
      const reopened = await open();
      expect(reopened.root().scrollTop).toBeCloseTo(978, 1);
      await reopened.close();
      expect(write).toHaveBeenCalledTimes(2);
      plugin.unload();
    },
  );

  it.each(['event', 'pending scroll'])(
    'keeps a local %s surfaced while parsing an incoming book and never overwrites the conflict',
    async (movement) => {
      const { read, write, open, plugin, original, state, file } = await comicReader();
      const reader = await open();
      const root = reader.root();
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      state.bytes = await markedComic(original, 1);
      read.mockImplementationOnce(async () => {
        root.scrollTop = 320;
        if (movement === 'event') root.dispatchEvent(new Event('scroll'));
        return state.bytes.slice().buffer;
      });
      await reader.controller.refreshChangedFile(file);
      expect(reader.root()).toBe(root);
      expect(root.scrollTop).toBe(320);
      await reader.close();
      expect(write).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('reading position'),
        expect.anything(),
      );
      plugin.unload();
    },
  );

  it('rejects a stale same-stat candidate as soon as the next vault event arrives', async () => {
    const { read, write, open, plugin, original, state, file } = await comicReader([800, 800, 800]);
    state.bytes = await markedComic(original, 0);
    const first = await markedComic(state.bytes, 1);
    const latest = await markedComic(state.bytes, 2);
    const reader = await open();
    const { vault, workspace } = plugin.app;
    workspace.trigger('active-leaf-change', null);
    read.mockImplementationOnce(async () => {
      state.bytes = latest;
      vault.trigger('modify', file);
      return first.slice().buffer;
    });
    const root = reader.root();
    const refresh = vi.spyOn(reader.controller, 'refreshChangedFile');
    vi.useFakeTimers();
    vault.trigger('modify', file);
    await vi.advanceTimersByTimeAsync(300);
    await refresh.mock.results[0]?.value;
    expect(reader.root()).toBe(root);
    await vi.advanceTimersByTimeAsync(300);
    await finishReplacement(reader.view);
    expect(reader.root().scrollTop).toBeCloseTo(1616, 1);
    await reader.close();
    expect(write).not.toHaveBeenCalled();
    plugin.unload();
  });
});

it('turns from the scrolled page after navigating to a short comic page', async () => {
  const { open, plugin } = await comicReader(
    [800, 200, 800, 800, 800, 800, 800, 800, 800, 800],
    600,
  );
  const reader = await open();
  const controls = reader.view.contentEl;
  const field = controls.querySelector<HTMLInputElement>('[data-control=page-field]');
  const next = controls.querySelector<HTMLButtonElement>('[data-control=next-page]');
  if (field === null || next === null) throw new Error('Missing page controls');
  try {
    field.value = '2';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const root = reader.root();
    expect(root.scrollTop).toBe(808);
    root.scrollTop = 5056;
    root.dispatchEvent(new Event('scroll'));
    expect(field.value).toBe('8');
    next.click();
    expect(field.value).toBe('9');
    next.click();
    expect(field.value).toBe('10');
  } finally {
    await reader.close();
    plugin.unload();
  }
});

it('opens and closes the registered comic reader with the real scheduler before scroll dispatch', async () => {
  const { state, write, open, plugin } = await comicReader();
  const first = await open();
  expect(first.controller.savesPositionOnly()).toBe(true);
  first.root().scrollTop = 978;
  await first.close();
  expect(write).toHaveBeenCalledOnce();
  expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
  const second = await open();
  expect(second.root().scrollTop).toBeCloseTo(978, 1);
  await second.close();
  expect(write).toHaveBeenCalledOnce();
  plugin.unload();
});

it('preserves the latest movement in another comic pane across a verified reload', async () => {
  const { state, write, open, plugin } = await comicReader();
  const first = await open();
  const last = await open();
  first.root().scrollTop = 230;
  state.afterWrite = () => {
    last.root().scrollTop = 1012;
    last.root().dispatchEvent(new Event('scroll'));
  };
  await first.controller.saveDocument();
  expect(last.root().scrollTop).toBe(1012);
  state.afterWrite = () => {};
  await first.close();
  await last.close();
  expect(write).toHaveBeenCalledTimes(2);
  expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
  plugin.unload();
});

it.each(['before', 'during'])(
  'keeps foreign data changed %s write and offers a separate verified copy after close',
  async (when) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const { original, state, write, create, open, plugin } = await comicReader();
    const first = await open();
    first.root().scrollTop = 150;
    const foreign = original.slice();
    foreign[38] = 97;
    if (when === 'before') state.bytes = foreign;
    else
      state.afterWrite = () => {
        state.bytes = foreign;
      };
    await first.close();
    expect(write).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(state.bytes).toEqual(foreign);
    expect(create).not.toHaveBeenCalled();
    const offer = notice.mock.calls.find(([message]) => message instanceof DocumentFragment)?.[0];
    if (!(offer instanceof DocumentFragment)) throw new Error('Missing recovery action');
    const button = offer.querySelector('button');
    expect(button?.textContent).toBe('Save recovery copy');
    button?.click();
    button?.click();
    await vi.waitFor(() => {
      expect(create).toHaveBeenCalledOnce();
    });
    expect(create.mock.calls[0]?.[0]).toBe('Books/Panels (recovered 2).cbz');
    expect(state.copy).toEqual(original);
    expect(state.bytes).toEqual(foreign);
    plugin.unload();
  },
);

it.each(['dismiss', 'unload', 'reject', 'corrupt'])(
  'handles recovery %s without overwriting or leaving a stale button',
  async (mode) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const { state, write, create, open, plugin } = await comicReader();
    const first = await open();
    first.root().scrollTop = 150;
    state.bytes[38] = 97;
    await first.controller.saveDocument();
    await first.close();
    const messages = notice.mock.calls.filter(([message]) => message instanceof DocumentFragment);
    expect(messages).toHaveLength(1);
    const offer = messages[0]?.[0];
    if (!(offer instanceof DocumentFragment)) throw new Error('Missing recovery action');
    const save = offer.querySelector<HTMLButtonElement>('[data-action="recover-copy"]');
    const dismiss = offer.querySelector<HTMLButtonElement>('[data-action="dismiss-copy"]');
    if (mode === 'dismiss') dismiss?.click();
    if (mode === 'unload') plugin.unload();
    if (mode === 'reject') create.mockRejectedValueOnce(new Error('Already exists'));
    if (mode === 'corrupt') create.mockImplementationOnce(async (path) => ({ path }) as TFile);
    save?.click();
    if (mode === 'reject') {
      await vi.waitFor(() => {
        expect(save?.disabled).toBe(false);
      });
      expect(create).toHaveBeenCalledOnce();
      dismiss?.click();
    } else if (mode === 'corrupt') {
      await vi.waitFor(() => {
        expect(notice).toHaveBeenCalledWith(expect.stringContaining('could not verify'), undefined);
      });
    } else expect(create).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(save?.onclick).toBeNull();
    plugin.unload();
  },
);

it('does not overwrite a newer reading position when a passively zoomed peer closes last', async () => {
  const { write, state, open, plugin } = await comicReader();
  const first = await open();
  first.view.contentEl.querySelector<HTMLButtonElement>('[data-control=zoom-in]')?.click();
  await first.controller.saveDocument();
  expect((await CbzArchive.open(state.bytes)).position?.scale).toBeCloseTo(1.2);
  const next = await open();
  next.root().scrollTop = 1100;
  await next.controller.saveDocument();
  await next.close();
  await first.close();
  expect(write).toHaveBeenCalledTimes(2);
  expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
  plugin.unload();
});

it('binds Mod+S to comic progress while leaving Mod+F unavailable', async () => {
  const register = vi.spyOn(Scope.prototype, 'register');
  const { write, state, open, plugin } = await comicReader();
  const current = await open();
  const press = (key: string): unknown => {
    const callback = register.mock.calls.find(([, value]) => value === key)?.[2];
    if (callback === undefined) throw new Error('Missing scoped shortcut');
    return callback(new KeyboardEvent('keydown', { key, ctrlKey: true }), {} as never);
  };
  expect(press('f')).toBe(true);
  current.root().scrollTop = 990;
  expect(press('s')).toBe(false);
  await vi.waitFor(() => {
    expect(write).toHaveBeenCalledOnce();
  });
  expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
  await current.close();
  expect(write).toHaveBeenCalledOnce();
  plugin.unload();
});

it('stops position writes when an open comic is renamed to a read-only extension', async () => {
  const { write, file, open, plugin } = await comicReader();
  const current = await open();
  current.root().scrollTop = 978;
  Object.assign(file, { path: 'Books/Panels.cbr', extension: 'cbr' });
  current.controller.fileRenamed(file);
  expect(current.controller.canSaveDocument()).toBe(false);
  await current.close();
  expect(write).not.toHaveBeenCalled();
  plugin.unload();
});

describe('TXT reader in a vault', () => {
  async function fixture() {
    const path = 'Books/îá¬¿áóÑ½½¿ ì¿¬¬«½«. â«ßπñáα∞.TXT';
    const app = App.createConfigured__({ files: { [path]: '' } });
    const file = pdfFile(app, path);
    const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
    const registered = vi.spyOn(plugin, 'registerView');
    vi.spyOn(plugin, 'loadData').mockResolvedValue(null);
    const vault = plugin.app.vault;
    const state = {
      bytes: Uint8Array.of(207, 240, 232, 226, 229, 242, 13, 10, 49),
      copy: new Uint8Array(),
      corrupt: false,
    };
    Object.defineProperty(file.stat, 'size', { get: () => state.bytes.byteLength });
    const read = vi
      .spyOn(vault, 'readBinary')
      .mockImplementation(async (f) =>
        f === file ? state.bytes.slice().buffer : state.copy.slice().buffer,
      );
    const write = vi.spyOn(vault, 'modifyBinary').mockImplementation(async (f, data) => {
      expect(f).toBe(file);
      state.bytes = new Uint8Array(data).slice();
    });
    const create = vi.spyOn(vault, 'createBinary').mockImplementation(async (name, data) => {
      state.copy = state.corrupt ? new Uint8Array() : new Uint8Array(data).slice();
      return { ...file, path: name };
    });
    plugin.load();
    const open = async () => {
      const make = registered.mock.calls.find(([id]) => id === DOCUMENT_VIEW_TYPE)?.[1];
      const view = make?.(WorkspaceLeaf.create2__(app).asOriginalType3__());
      if (!(view instanceof AbyssDocumentView)) throw new Error('View unavailable');
      view.load();
      await view.setState({ file: path }, { history: false });
      const surface = view.contentEl.querySelector('.abyss-txt .cm-content');
      const cm = surface === null ? null : EditorView.findFromDOM(surface as HTMLElement);
      if (cm == null) throw new Error(`Missing text editor ${view.contentEl.textContent}`);
      const controller = (view as unknown as { controller: ReaderController }).controller;
      return {
        view,
        cm,
        controller,
        close: async () => {
          await view.onUnloadFile(file);
          view.unload();
        },
      };
    };
    return { path, file, state, read, write, create, plugin, open };
  }

  it('loads a legacy story without saving, then commits the edited UTF-8 bytes and reopens them', async () => {
    const r = await fixture();
    const first = await r.open();
    expect(first.view.getDisplayText()).toBe('Макиавелли Никколо. Государь');
    expect(first.cm.state.doc.toString()).toBe('Привет\n1');
    expect(first.view.supportsTab('search')).toBe(true);
    expect(first.view.supportsTab('outline')).toBe(false);
    await first.close();
    expect(r.write).not.toHaveBeenCalled();
    const second = await r.open();
    second.cm.dispatch({ changes: { from: 6, insert: ' 🌲' } });
    await second.close();
    expect(r.write).toHaveBeenCalledOnce();
    expect(new TextDecoder('utf-8', { fatal: true }).decode(r.state.bytes)).toBe('Привет 🌲\r\n1');
    const third = await r.open();
    expect(third.cm.state.doc.toString()).toBe('Привет 🌲\n1');
    await third.close();
    r.plugin.unload();
  });

  it.each(['written', 'unchanged'])('verifies a TXT moved during a write (%s)', async (result) => {
    const r = await fixture();
    const tab = await r.open();
    const next = 'Books/moved.txt';
    const vault = r.plugin.app.vault;
    vi.spyOn(vault, 'getFileByPath').mockImplementation((p) => (p === r.file.path ? r.file : null));
    r.write.mockImplementationOnce(async (file, data) => {
      Object.assign(file, { path: next, name: 'moved.txt' });
      if (result === 'written') r.state.bytes = new Uint8Array(data).slice();
      tab.controller.fileRenamed(file);
    });
    tab.cm.dispatch({ changes: { from: 6, insert: ' мир' } });
    await tab.controller.saveDocument();
    expect(r.write).toHaveBeenCalledTimes(result === 'written' ? 1 : 2);
    expect(new TextDecoder().decode(r.state.bytes)).toBe('Привет мир\r\n1');
    expect(tab.controller.annotationSaveLifecycleSnapshot()?.isDirty).toBe(false);
    await tab.close();
    r.plugin.unload();
  });

  it.each(['first read', 'retry', 'retry with changed mtime'])(
    'preserves a conflicting change on the %s',
    async (when) => {
      const r = await fixture();
      const tab = await r.open();
      const external = new Uint8Array(r.state.bytes.length).fill(65);
      const { read } = r;
      const replace = () => {
        Object.assign(r.state, { bytes: external });
        r.file.stat.mtime++;
      };
      if (when === 'first read') {
        read.mockImplementationOnce(async () => {
          replace();
          return external.slice().buffer;
        });
      } else {
        r.write.mockImplementationOnce(async () => {
          // Restoration checks the preimage, then the adapter reconciles it.
          read
            .mockResolvedValueOnce(r.state.bytes.slice().buffer)
            .mockResolvedValueOnce(r.state.bytes.slice().buffer)
            .mockImplementationOnce(async () => {
              if (when === 'retry') Object.assign(r.state, { bytes: external });
              else replace();
              return external.slice().buffer;
            });
          throw new Error('Locked');
        });
      }
      tab.cm.dispatch({ changes: { from: 6, insert: ' B' } });
      await expect(tab.controller.saveDocument()).rejects.toThrow();
      expect(new TextDecoder().decode(r.state.copy)).toBe('Привет B\r\n1');
      expect(r.state.bytes).toEqual(external);
      expect(r.write).toHaveBeenCalledTimes(when === 'first read' ? 0 : 1);
      await tab.close();
      r.plugin.unload();
    },
  );

  it('preserves both edits if the external write arrives before readback', async () => {
    const r = await fixture();
    const tab = await r.open();
    const external = Uint8Array.of(65, 66, 67);
    r.write.mockImplementationOnce(async () => {
      Object.assign(r.state, { bytes: external });
    });
    tab.cm.dispatch({ changes: { from: 6, insert: ' B' } });
    await expect(tab.controller.saveDocument()).rejects.toThrow();
    expect(new TextDecoder().decode(r.state.copy)).toBe('Привет B\r\n1');
    expect(r.state.bytes).toEqual(external);
    expect(r.write).toHaveBeenCalledOnce();
    await tab.close();
    r.plugin.unload();
  });

  it('lets a dirty second tab save its own draft automatically after the first tab writes', async () => {
    const r = await fixture();
    const first = await r.open();
    const second = await r.open();
    first.cm.dispatch({ changes: { from: 6, insert: ' A' } });
    second.cm.dispatch({ changes: { from: 6, insert: ' B' } });
    await first.controller.saveDocument();
    expect(second.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(false);
    await vi.waitFor(
      () => {
        expect(new TextDecoder().decode(r.state.copy)).toBe('Привет B\r\n1');
      },
      { timeout: 2500 },
    );
    expect(new TextDecoder().decode(r.state.bytes)).toBe('Привет A\r\n1');
    expect(r.write).toHaveBeenCalledOnce();
    await first.close();
    await second.close();
    r.plugin.unload();
  });

  it('retries a transient failure without prompting or creating copies', async () => {
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    const r = await fixture();
    const tab = await r.open();
    tab.cm.dispatch({ changes: { from: 6, insert: ' Мир' } });
    r.write.mockRejectedValueOnce(new Error('Busy'));
    await tab.close();
    expect(r.write).toHaveBeenCalledTimes(2);
    expect(new TextDecoder().decode(r.state.bytes)).toBe('Привет Мир\r\n1');
    expect(r.create).not.toHaveBeenCalled();
    expect(notices).not.toHaveBeenCalled();
    r.plugin.unload();
  });

  it('automatically saves the draft separately if closing cannot write to the original', async () => {
    const r = await fixture();
    const tab = await r.open();
    tab.cm.dispatch({ changes: { from: 6, insert: ' Мир' } });
    r.write.mockRejectedValue(new Error('Locked'));
    await tab.close();
    expect(r.create).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(r.state.copy)).toBe('Привет Мир\r\n1');
    expect(r.state.bytes[0]).toBe(207);
    r.plugin.unload();
  });

  it.each(['rename', 'disk full'])(
    'retains a draft after %s and a failed recovery readback',
    async (failure) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const notices = vi.spyOn(Notice.prototype, 'constructor__');
      const r = await fixture();
      const tab = await r.open();
      tab.cm.dispatch({ changes: { from: 6, insert: ' Мир' } });
      if (failure === 'rename') Object.assign(r.file, { path: 'Books/moved.md' });
      else r.write.mockRejectedValue(new Error('Disk full'));
      Object.assign(r.state, { corrupt: true });
      await tab.close();
      expect(r.write).toHaveBeenCalledTimes(failure === 'rename' ? 0 : 2);
      expect(r.create).toHaveBeenCalledOnce();
      expect(registeredCommands(r.plugin).size).toBe(0);
      const offer = notices.mock.calls
        .map(([m]) =>
          m instanceof DocumentFragment
            ? m.querySelector<HTMLButtonElement>('[data-action=recover-copy]')
            : null,
        )
        .find((m) => m !== null);
      if (offer == null) throw new Error('Missing draft offer');
      const dismiss = vi.fn();
      offer.parentNode?.addEventListener('click', dismiss);
      Object.assign(r.state, { corrupt: true });
      offer.click();
      expect(dismiss).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(offer.disabled).toBe(false);
      });
      Object.assign(r.state, { corrupt: false });
      window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() => {
        expect(r.create).toHaveBeenCalledTimes(3);
      });
      if (failure === 'rename')
        expect(r.create.mock.calls[0]?.[0]).toBe('Books/moved.md (recovered).txt');
      expect(new TextDecoder().decode(r.state.copy)).toBe('Привет Мир\r\n1');
      expect(r.state.bytes[0]).toBe(207);
      r.plugin.unload();
    },
  );
});

it('opens DOCX without Hybrid Search, reveals the second passage, and cannot edit or save it', async () => {
  const path = 'Stories/Stars.docx';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const file = pdfFile(app, path);
  const plugin = new AbyssDocumentsPlugin(app.asOriginalType__(), manifest);
  const registered = vi.spyOn(plugin, 'registerView');
  vi.spyOn(plugin, 'loadData').mockResolvedValue(null);
  const vault = plugin.app.vault;
  const { zipSync, strToU8 } = await import('fflate');
  const bytes = Uint8Array.from(
    zipSync({
      'word/document.xml': strToU8(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>night</w:t></w:r></w:p><w:p><w:r><w:t>🧭 again night!</w:t></w:r></w:p></w:body></w:document>',
      ),
    }),
  );
  file.stat.size = bytes.byteLength;
  vi.spyOn(vault, 'readBinary').mockResolvedValue(bytes.buffer);
  const write = vi.spyOn(vault, 'modifyBinary');
  const create = vi.spyOn(vault, 'createBinary');
  plugin.load();
  const make = registered.mock.calls.find(([id]) => id === DOCUMENT_VIEW_TYPE)?.[1];
  const view = make?.(WorkspaceLeaf.create2__(app).asOriginalType3__());
  if (!(view instanceof AbyssDocumentView)) throw new Error('View unavailable');
  view.load();
  try {
    await view.setState({ file: path }, { history: false });
    expect(view.supportsTab('search')).toBe(false);
    const surface = view.contentEl.querySelector<HTMLElement>('.cm-content');
    const cm = surface === null ? null : EditorView.findFromDOM(surface);
    if (cm == null) throw new Error('Missing DOCX text');
    expect(cm.state.readOnly).toBe(true);
    cm.dispatch({ changes: { from: 0, insert: 'accidental edit' } });
    expect(cm.state.doc.toString()).toBe('night\n🧭 again night!');
    view.setEphemeralState({
      hybridSearchPath: path,
      hybridSearchPassage: {
        section: 0,
        source: 'body',
        heading: '',
        version: '1',
        start: 0,
        end: 5,
        exact: 'night',
        prefix: '🧭 again ',
        suffix: '!',
        kind: 'literal',
      },
    });
    expect(surface?.querySelector('.cm-line:last-child .abyss-txt-current')?.textContent).toBe(
      'night',
    );
    await view.onUnloadFile(file);
    expect(write).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally {
    view.unload();
    plugin.unload();
  }
});
