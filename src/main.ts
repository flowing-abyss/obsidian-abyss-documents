import { EditorView } from '@codemirror/view';
import {
  FileView,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  WorkspaceLeaf,
  type TFile,
  type Vault,
  type ViewState,
  type Workspace,
} from 'obsidian';
import { ComicAdapter } from './adapters/foliate/cbz-session.js';
import { EpubAdapter, Fb2Adapter, MobiAdapter } from './adapters/foliate/session.js';
import { HtmlAdapter } from './adapters/html/session.js';
import { PdfDocumentAdapter } from './adapters/pdf/pdf-adapter.js';
import { installPdfEditorDocumentMetrics, PdfRuntimeLoader } from './adapters/pdf/pdf-runtime.js';
import { createPdfDocumentViewport } from './adapters/pdf/pdf-viewport.js';
import { baseTokenFor, PdfWriteBoundary } from './adapters/pdf/pdf-write-boundary.js';
import { TxtAdapter } from './adapters/txt/session.js';
import { AnnotationCache } from './annotation-cache.js';
import { AnnotationExportFlow } from './annotation-export.js';
import { DocumentAdapterRegistry } from './document-core/document-adapter.js';
import type { ReadingPreferences } from './document-core/reading.js';
import {
  DocumentSaveCoordinator,
  tokensEqual,
  type BaseToken,
} from './document-core/save-coordinator.js';
import * as desktopOcr from './ocr/desktop-ocr.js';
import { runOcr, type OcrContext, type OcrServices } from './ocr/ocr-job.js';
import { DEFAULT_DATA, PluginDataStore, type PluginData } from './plugin-data.js';
import {
  beginPluginActivation,
  endPluginActivation,
  markReaderPerformance,
} from './reader-performance.js';
import {
  AnnotationTransferService,
  parseAnnotationHref,
  SavedAttachmentError,
} from './reader/annotation-transfer.js';
import {
  AbyssDocumentView,
  ANNOTATION_LINK_RESOLVED_EVENT,
  DOCUMENT_VIEW_TYPE,
  type AbyssDocumentViewServices,
} from './reader/document-view.js';
import { LinkSuggestionService } from './reader/link-suggestions.js';
import { OcrModal } from './reader/ocr-modal.js';
import { ownerWindow, type ReaderOwnerWindow } from './reader/owner-dom.js';
import { ReaderController, type ReaderProfileState } from './reader/reader-controller.js';
import { ReaderPreferencesModal } from './reader/reader-preferences.js';
import { ReaderShell } from './reader/reader-shell.js';
import { DEFAULT_CUSTOM_PROFILE } from './reader/reading-profiles.js';
import { SaveConflictModal } from './reader/save-conflict-modal.js';
import { SaveFailureNoticeBoundary } from './reader/save-failure-boundary.js';
import { SaveRecoveryModal } from './reader/save-recovery-modal.js';
import { DEFAULT_TRANSLATION } from './reader/translation-languages.js';
import { createTranslator } from './reader/translation.js';
import type { WritableAnnotationTool } from './settings.js';
import { createTextButton } from './ui/text-button.js';

export const PLUGIN_ID = 'abyss-documents';

// Obsidian chooses the core PDF type before opening a file. Route the state
// before it creates that view, including new tabs and history navigation.
function routePdfOpens(redirect: (leaf: WorkspaceLeaf, state: ViewState) => ViewState): () => void {
  let route: typeof redirect | null = redirect;
  const prototype = WorkspaceLeaf.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve the original method for cleanup and forward each leaf as its receiver.
  const previous = prototype.setViewState;
  function open(this: WorkspaceLeaf, state: ViewState, ...rest: unknown[]): Promise<void> {
    return previous.call(
      this,
      state.type === 'pdf' && route !== null ? route(this, state) : state,
      ...rest,
    );
  }
  Reflect.set(prototype, 'setViewState', open);
  return () => {
    // A later wrapper may still call through ours. Leave it intact and inert.
    route = null;
    if (prototype.setViewState === open) Reflect.set(prototype, 'setViewState', previous);
  };
}

class CorePdfLeafHandoff {
  private active = true;
  private lifecycleGeneration = 0;
  private readonly handoffsInFlight = new Set<WorkspaceLeaf>();
  private timer: number | null = null;
  private pendingAnnotationLink: {
    path: string;
    subpath: string;
    capturedAt: number;
    sourceLeaf: WorkspaceLeaf | null;
    targetLeaf: WorkspaceLeaf | null;
  } | null = null;
  private pendingAnnotationLinkTimer: number | null = null;

  constructor(private readonly plugin: AbyssDocumentsPlugin) {}

  register(): void {
    const workspace = this.plugin.app.workspace;
    this.plugin.register(
      routePdfOpens((leaf, state) => {
        const file = state.state?.['file'];
        if (
          typeof file !== 'string' ||
          !file.toLowerCase().endsWith('.pdf') ||
          nullableLeafView(leaf)?.app.workspace !== workspace
        )
          return state;
        const subpath = this.annotationLinkFor(file, leaf);
        markReaderPerformance('pdf-handoff-start');
        return {
          ...state,
          type: DOCUMENT_VIEW_TYPE,
          ...(subpath === undefined ? {} : { state: { ...state.state, subpath } }),
        };
      }),
    );
    this.registerAnnotationLinkCapture(workspace.containerEl.ownerDocument);
    this.registerAnnotationLinkResolution(workspace.containerEl.ownerDocument);
    this.plugin.registerEvent(
      workspace.on('window-open', (_workspaceWindow, ownerWindow) => {
        this.registerAnnotationLinkCapture(ownerWindow.document);
        this.registerAnnotationLinkResolution(ownerWindow.document);
      }),
    );
    this.plugin.registerEvent(workspace.on('active-leaf-change', this.schedule));
    this.plugin.registerEvent(workspace.on('file-open', this.schedule));
    this.plugin.registerEvent(workspace.on('layout-change', this.schedule));
    markReaderPerformance('pdf-handoff-ready');
    workspace.onLayoutReady(this.schedule);
    this.plugin.register(this.dispose);
  }

  private readonly dispose = (): void => {
    markReaderPerformance('pdf-handoff-cleanup');
    this.active = false;
    this.lifecycleGeneration += 1;
    if (this.timer !== null) window.clearTimeout(this.timer);
    if (this.pendingAnnotationLinkTimer !== null)
      window.clearTimeout(this.pendingAnnotationLinkTimer);
    this.timer = null;
    this.pendingAnnotationLinkTimer = null;
    this.handoffsInFlight.clear();
    this.pendingAnnotationLink = null;
  };

  private registerAnnotationLinkCapture(ownerDocument: Document): void {
    this.plugin.registerDomEvent(ownerDocument, 'click', this.captureAnnotationLink, {
      capture: true,
    });
  }

  private registerAnnotationLinkResolution(ownerDocument: Document): void {
    this.plugin.registerDomEvent(
      ownerDocument,
      ANNOTATION_LINK_RESOLVED_EVENT,
      (event) => {
        this.acknowledgeAnnotationLink(event, ownerDocument);
      },
      { capture: true },
    );
  }

  private readonly captureAnnotationLink = (event: MouseEvent): void => {
    const target = canonicalAnnotationLink(event);
    if (target === null) return;
    const sourceLeaf = findContainingLeaf(this.plugin.app.workspace, target.link);
    const containingView = sourceLeaf === null ? null : nullableLeafView(sourceLeaf);
    const sourcePath =
      containingView instanceof MarkdownView && containingView.file !== null
        ? containingView.file.path
        : (this.plugin.app.workspace.getActiveFile()?.path ?? '');
    const file = this.plugin.app.metadataCache.getFirstLinkpathDest(target.linkpath, sourcePath);
    if (file?.extension.toLocaleLowerCase() !== 'pdf') return;
    const pending = {
      path: file.path,
      subpath: target.subpath,
      capturedAt: Date.now(),
      sourceLeaf: expectedLinkLeaf(event, sourceLeaf),
      targetLeaf: null,
    };
    this.pendingAnnotationLink = pending;
    if (this.pendingAnnotationLinkTimer !== null)
      window.clearTimeout(this.pendingAnnotationLinkTimer);
    this.pendingAnnotationLinkTimer = window.setTimeout(() => {
      if (this.pendingAnnotationLink === pending) this.pendingAnnotationLink = null;
      this.pendingAnnotationLinkTimer = null;
    }, 5_000);
  };

  private acknowledgeAnnotationLink(event: Event, ownerDocument: Document): void {
    const pending = this.pendingAnnotationLink;
    if (pending === null) return;
    const acknowledgement = annotationLinkAcknowledgement(event, ownerWindow(ownerDocument.body));
    if (acknowledgement?.path !== pending.path || acknowledgement.subpath !== pending.subpath)
      return;
    const leaf = findContainingLeaf(this.plugin.app.workspace, acknowledgement.target);
    if (leaf === null || leaf !== pending.targetLeaf) return;
    this.pendingAnnotationLink = null;
    if (this.pendingAnnotationLinkTimer !== null)
      window.clearTimeout(this.pendingAnnotationLinkTimer);
    this.pendingAnnotationLinkTimer = null;
  }

  private annotationLinkFor(path: string, leaf: WorkspaceLeaf): string | undefined {
    const pending = this.pendingAnnotationLink;
    if (pending === null) return undefined;
    if (Date.now() - pending.capturedAt > 5_000) {
      this.pendingAnnotationLink = null;
      return undefined;
    }
    if (pending.path !== path || (pending.sourceLeaf !== null && pending.sourceLeaf !== leaf))
      return undefined;
    pending.targetLeaf = leaf;
    return pending.subpath;
  }

  private readonly schedule = (): void => {
    if (!this.active || this.timer !== null) return;
    markReaderPerformance('pdf-handoff-scheduled');
    this.timer = window.setTimeout(this.scan, 0);
  };

  private readonly scan = (): void => {
    this.timer = null;
    if (!this.active) return;
    markReaderPerformance('pdf-handoff-scan');
    for (const leaf of this.plugin.app.workspace.getLeavesOfType('pdf')) this.handoff(leaf);
  };

  private handoff(leaf: WorkspaceLeaf): void {
    if (this.handoffsInFlight.has(leaf)) return;
    const viewState = leaf.getViewState();
    const filePath = corePdfPath(leaf);
    if (viewState.type !== 'pdf' || filePath === undefined) return;
    const originalView = nullableLeafView(leaf);
    const originalEphemeralState = originalView?.getEphemeralState();
    const annotationSubpath = this.annotationLinkFor(filePath, leaf);
    const originalViewState = { ...viewState, state: { ...viewState.state } };
    const handoffViewState = {
      ...viewState,
      state: {
        ...viewState.state,
        file: filePath,
        ...(annotationSubpath === undefined ? {} : { subpath: annotationSubpath }),
      },
      type: DOCUMENT_VIEW_TYPE,
    };
    markReaderPerformance('pdf-handoff-start');
    this.handoffsInFlight.add(leaf);
    const lifecycleGeneration = this.lifecycleGeneration;
    void leaf
      .setViewState(handoffViewState)
      .then(async () => {
        if (lifecycleGeneration === this.lifecycleGeneration) {
          if (originalView !== null) setLeafEphemeralState(leaf, originalEphemeralState);
          return;
        }
        if (!isCompletedHandoffState(leaf.getViewState(), filePath)) return;
        await leaf.setViewState(originalViewState);
        if (originalView !== null) setLeafEphemeralState(leaf, originalEphemeralState);
      })
      .catch((error: unknown) => {
        if (!this.active || lifecycleGeneration !== this.lifecycleGeneration) return;
        console.error(`[${PLUGIN_ID}] Could not open PDF in the document reader`, {
          cause: error,
          path: filePath,
        });
      })
      .finally(() => {
        if (lifecycleGeneration === this.lifecycleGeneration) this.handoffsInFlight.delete(leaf);
      });
  }
}

function annotationLinkAcknowledgement(
  event: Event,
  owner: ReaderOwnerWindow,
): { path: string; subpath: string; target: Element } | null {
  const detail = (event as CustomEvent<unknown>).detail as {
    path?: unknown;
    subpath?: unknown;
  } | null;
  if (
    typeof detail?.path !== 'string' ||
    typeof detail.subpath !== 'string' ||
    !(event.target instanceof owner.Element)
  )
    return null;
  return { path: detail.path, subpath: detail.subpath, target: event.target };
}

function expectedLinkLeaf(event: MouseEvent, source: WorkspaceLeaf | null): WorkspaceLeaf | null {
  return event.metaKey || event.ctrlKey || source?.getViewState().pinned === true ? null : source;
}

// In Live Preview the DOM may hold only the alias. Read the clicked link from
// the current editor buffer, including changes that haven't reached the cache.
function editorLinkHref(link: HTMLElement): string | undefined {
  const view = EditorView.findFromDOM(link);
  if (view?.contentDOM.contains(link) !== true) return undefined;
  const position = view.posAtDOM(link);
  const line = view.state.doc.lineAt(position);
  const offset = position - line.from;
  const text = line.text;
  if (link.classList.contains('cm-hmd-internal-link')) {
    const start = text.lastIndexOf('[[', offset);
    const end = text.indexOf(']]', start + 2);
    if (start < 0 || end < offset) return undefined;
    return text.slice(start + 2, end).split('|', 1)[0];
  }
  return markdownLinkHref(text, offset);
}

function markdownLinkHref(text: string, offset: number): string | undefined {
  const start = text.indexOf('](', offset);
  if (start < 0) return undefined;
  // Obsidian leaves balanced parentheses in PDF names such as "Book (2023).pdf".
  let depth = 1;
  let end = start + 2;
  for (; end < text.length; end++) {
    if (text[end] === '(') depth++;
    if (text[end] === ')') depth--;
    if (depth === 0) break;
  }
  if (depth !== 0) return undefined;
  try {
    return decodeURIComponent(text.slice(start + 2, end));
  } catch {
    return undefined;
  }
}

function canonicalAnnotationLink(
  event: MouseEvent,
): { link: HTMLElement; linkpath: string; subpath: string } | null {
  if (event.button !== 0) return null;
  const target = event.target as { closest?: Element['closest'] } | null;
  const link = target?.closest?.<HTMLElement>(
    'a.internal-link[data-href], .cm-hmd-internal-link, .cm-link',
  );
  if (link == null) return null;
  const href = link.dataset['href'] ?? editorLinkHref(link);
  if (href === undefined) return null;
  const hashOffset = href.indexOf('#');
  if (hashOffset <= 0) return null;
  const subpath = href.slice(hashOffset);
  if (parseAnnotationHref(subpath) === null) return null;
  return { link, linkpath: href.slice(0, hashOffset), subpath };
}

function setLeafEphemeralState(leaf: WorkspaceLeaf, state: unknown): void {
  const view = nullableLeafView(leaf);
  view?.setEphemeralState(state);
}

function nullableLeafView(leaf: WorkspaceLeaf): WorkspaceLeaf['view'] | null {
  return (leaf as unknown as { view: WorkspaceLeaf['view'] | null }).view;
}

function leafContains(leaf: WorkspaceLeaf, element: Element): boolean {
  const view = (leaf as unknown as { view: { containerEl?: HTMLElement } | null }).view;
  return view?.containerEl?.contains(element) === true;
}

function findContainingLeaf(
  workspace: Pick<Workspace, 'iterateAllLeaves'>,
  element: Element,
): WorkspaceLeaf | null {
  let result: WorkspaceLeaf | null = null;
  workspace.iterateAllLeaves((leaf) => {
    if (leafContains(leaf, element)) result = leaf;
  });
  return result;
}

function isCompletedHandoffState(
  viewState: ReturnType<WorkspaceLeaf['getViewState']>,
  expectedFile: string,
): boolean {
  return viewState.type === DOCUMENT_VIEW_TYPE && viewState.state?.['file'] === expectedFile;
}

function corePdfPath(leaf: WorkspaceLeaf): string | undefined {
  const viewState = leaf.getViewState();
  const stateFile =
    typeof viewState.state?.['file'] === 'string' ? viewState.state['file'] : undefined;
  const filePath = leaf.view instanceof FileView ? (leaf.view.file?.path ?? stateFile) : stateFile;
  return filePath?.toLocaleLowerCase().endsWith('.pdf') === true ? filePath : undefined;
}

export default class AbyssDocumentsPlugin extends Plugin {
  private store: PluginDataStore | null = null;

  get data(): PluginData {
    return this.store?.snapshot ?? DEFAULT_DATA;
  }

  override onload(): Promise<void> | void {
    beginPluginActivation(this.manifest.version);
    try {
      let services: AbyssDocumentViewServices | undefined;
      this.registerView(DOCUMENT_VIEW_TYPE, (leaf) => {
        services ??= this.createReaderServices();
        return new AbyssDocumentView(leaf, services);
      });
      for (const extension of [
        'epub',
        'fb2',
        ...MobiAdapter.extensions,
        ...HtmlAdapter.extensions,
        ...ComicAdapter.extensions,
        TxtAdapter.extension,
      ]) {
        try {
          this.registerExtensions([extension], DOCUMENT_VIEW_TYPE);
        } catch (cause) {
          const label = extension.toUpperCase();
          console.error(`[abyss-documents] Cannot register ${label}`, cause);
          new Notice(`Could not register ${label}. Check for another reader handling these files.`);
        }
      }
      // Obsidian owns PDF registration, including pre-existing tabs.
      new CorePdfLeafHandoff(this).register();
      this.registerReaderCommands();
    } finally {
      endPluginActivation();
    }
  }

  private createRegistry(pdfAdapter: PdfDocumentAdapter): DocumentAdapterRegistry {
    return new DocumentAdapterRegistry([
      pdfAdapter,
      new EpubAdapter(this.app.vault),
      new Fb2Adapter(this.app.vault),
      new MobiAdapter(this.app.vault),
      new HtmlAdapter(this.app.vault),
      new ComicAdapter(this.app.vault),
      new TxtAdapter(this.app.vault),
    ]);
  }

  private createReaderServices(): AbyssDocumentViewServices {
    const annotationCache = new AnnotationCache();
    this.registerAnnotationCacheInvalidation(annotationCache);
    this.register(installPdfEditorDocumentMetrics(this.app.workspace.containerEl.ownerDocument));
    const store = new PluginDataStore(this);
    this.store = store;
    const linkSuggestions = new LinkSuggestionService(
      this.app.vault,
      this.app.metadataCache,
      this.app.fileManager,
    );
    this.registerLinkSuggestionInvalidation(linkSuggestions);
    const runtimeLoader = new PdfRuntimeLoader();
    const pdfAdapter = new PdfDocumentAdapter(
      this.app.vault,
      runtimeLoader,
      createPdfDocumentViewport,
      { lazyPages: Platform.isMobile, desktop: Platform.isDesktopApp },
    );
    const registry = this.createRegistry(pdfAdapter);
    const saveBoundary = new PdfWriteBoundary(this.app.vault);
    const verify = pdfAdapter.verifySavedBytes.bind(pdfAdapter);
    const saveCoordinator = new DocumentSaveCoordinator(saveBoundary, verify);
    const ocrStorage = { queue: saveCoordinator, boundary: saveBoundary, verify };
    const annotationTransfer = this.createAnnotationIntegration();
    const annotationExporter = this.createExporter();
    const profileState = this.createReaderState(store);
    const editPreferences = this.preferenceEditor(store);
    const translation = {
      translate: createTranslator(),
      settings: () => store.snapshot.translation ?? DEFAULT_TRANSLATION,
    };
    const saveFailureBoundary = new SaveFailureNoticeBoundary();
    const recovery = new RecoveryCopies(this);
    this.register(() => {
      this.store = null;
      runtimeLoader.dispose();
    });
    return {
      displayName: TxtAdapter.displayName,
      createController: (leaf) =>
        new ReaderController(
          registry,
          (host, onIntent, shellContext) =>
            new ReaderShell(host, onIntent, {
              annotationSuggestions: linkSuggestions,
              sourcePath: shellContext.sourcePath,
            }),
          profileState,
          {
            annotationCache,
            annotationExporter,
            openOcr: this.ocrAction(leaf, ocrStorage),
            editPreferences,
            translation,
            annotationTransfer,
            saveFailureBoundary,
            offerRecoveryCopy: recovery.offer,
            saveTextCopy: recovery.saveDraft,
            offerTextCopy: recovery.offerDraft,
            saveCoordinator,
            resolveSaveConflict: (path, rebase) => {
              const modal = new SaveConflictModal(this.app, path.split('/').pop() ?? path, rebase);
              const choice = modal.waitForChoice();
              modal.open();
              return choice;
            },
            confirmSaveRecovery: (path) => {
              const modal = new SaveRecoveryModal(this.app, path.split('/').pop() ?? path);
              const choice = modal.waitForChoice();
              modal.open();
              return choice;
            },
          },
        ),
    };
  }

  private createExporter(): AnnotationExportFlow {
    return new AnnotationExportFlow({
      app: this.app,
      vault: this.app.vault,
      fileManager: this.app.fileManager,
      template: () => this.data.annotationFormat,
      palette: () => this.data.palette,
    });
  }

  private ocrAction(
    leaf: WorkspaceLeaf,
    storage: Pick<OcrServices, 'queue' | 'boundary' | 'verify'>,
  ): (context: OcrContext) => void {
    const services = {
      ...storage,
      vault: this.app.vault,
      open: (file: TFile) => leaf.openFile(file),
    };
    return (context) => {
      new OcrModal(this.app, context, desktopOcr, (job) => runOcr(services, context, job)).open();
    };
  }

  private registerReaderCommands(): void {
    const commands = [
      {
        tab: 'outline',
        id: 'show-outline',
        name: 'Show document outline',
        run: (view: AbyssDocumentView) => {
          view.showOutline();
        },
      },
      {
        tab: 'search',
        id: 'search-document',
        name: 'Search document',
        run: (view: AbyssDocumentView) => {
          view.searchDocument();
        },
      },
    ] as const;
    for (const command of commands) {
      this.addCommand({
        id: command.id,
        name: command.name,
        checkCallback: (checking) => {
          const view = this.app.workspace.getActiveViewOfType(AbyssDocumentView);
          if (view?.supportsTab(command.tab) !== true) return false;
          if (!checking) command.run(view);
          return true;
        },
      });
    }
  }

  private createAnnotationIntegration(): AnnotationTransferService {
    const transfer = new AnnotationTransferService({
      fileManager: this.app.fileManager,
      workspace: this.app.workspace,
      clipboard: { writeText: async (value) => navigator.clipboard.writeText(value) },
      template: () => this.data.annotationFormat,
      palette: () => this.data.palette,
      onFailure: (failure) => {
        const verb = failure.action === 'copy' ? 'copy' : 'insert';
        const details =
          failure.cause instanceof SavedAttachmentError ||
          (failure.annotation === '' && failure.cause instanceof Error)
            ? ` ${failure.cause.message}`
            : '';
        const id = failure.annotation === '' ? '' : ` ${failure.annotation}`;
        new Notice(`Could not ${verb} annotation${id} from ${failure.file}.${details}`);
        console.error('[abyss-documents] Failed to transfer PDF annotation', failure);
      },
    });
    this.registerEvent(this.app.workspace.on('editor-drop', transfer.drop));
    this.register(() => {
      transfer.clearDrop();
    });
    return transfer;
  }

  private registerAnnotationCacheInvalidation(cache: AnnotationCache): void {
    const invalidate = (path: string): void => {
      if (!/\.(?:pdf|epub|fb2|mobi|prc|azw3|html?)$/iu.test(path)) return;
      void cache.invalidate(path).catch((cause: unknown) => {
        console.error('[abyss-documents] Failed to invalidate PDF annotation cache', {
          path,
          cause,
        });
      });
    };
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        invalidate(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        invalidate(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        invalidate(oldPath);
        invalidate(file.path);
      }),
    );
  }

  private registerLinkSuggestionInvalidation(suggestions: LinkSuggestionService): void {
    const invalidate = (): void => {
      suggestions.invalidate();
    };
    this.registerEvent(this.app.vault.on('create', invalidate));
    this.registerEvent(this.app.vault.on('delete', invalidate));
    this.registerEvent(this.app.vault.on('rename', invalidate));
    this.registerEvent(this.app.metadataCache.on('changed', invalidate));
    this.registerEvent(this.app.metadataCache.on('resolved', invalidate));
  }

  private preferenceEditor(store: PluginDataStore) {
    let current: ReaderPreferencesModal | null = null;
    let revision = 0;
    const dismiss = (): void => current?.close();
    this.register(dismiss);
    return async (
      section: 'palette' | 'custom' | 'tools' | 'annotationFormat' | 'translation',
      available: readonly WritableAnnotationTool[],
    ): Promise<boolean> => {
      const request = ++revision;
      dismiss();
      if (section === 'tools' || section === 'translation') {
        await store.waitForWrites();
        if (request !== revision || this.store !== store) return false;
      }
      const modal = new ReaderPreferencesModal(
        this.app,
        section,
        { ...store.snapshot, available },
        async (change) => {
          await store.update((data) => ({ ...data, ...change }));
          for (const leaf of this.app.workspace.getLeavesOfType(DOCUMENT_VIEW_TYPE)) {
            if (!(leaf.view instanceof AbyssDocumentView)) continue;
            if (section === 'translation') leaf.view.refreshReadingSettings('translation');
            else leaf.view.refreshReadingSettings();
          }
        },
      );
      current = modal;
      try {
        modal.open();
        return await modal.waitForChoice();
      } finally {
        if (current === modal) current = null;
      }
    };
  }

  private createReaderState(store: PluginDataStore): ReaderProfileState {
    let ready: Promise<void> | undefined;
    const pending = new Map<keyof ReadingPreferences, Promise<void>>();
    const save = async <K extends keyof ReadingPreferences>(
      key: K,
      value: ReadingPreferences[K],
    ): Promise<void> => {
      const write = store.update((data) => ({ ...data, [key]: value }));
      pending.set(key, write);
      try {
        await write;
      } finally {
        // Publish only the latest committed choice, including after a failed write.
        if (pending.get(key) === write) {
          pending.delete(key);
          for (const leaf of this.app.workspace.getLeavesOfType(DOCUMENT_VIEW_TYPE)) {
            if (leaf.view instanceof AbyssDocumentView) leaf.view.refreshReadingSettings(key);
          }
        }
      }
    };
    return {
      ensureLoaded: () => {
        // Share the first read between tabs. A failed read must remain retryable.
        ready ??= store.load().then(
          () => undefined,
          (cause: unknown) => {
            ready = undefined;
            throw Object.assign(new Error('Could not read the reader settings.'), { cause });
          },
        );
        return ready;
      },
      get reading() {
        return { custom: { ...DEFAULT_CUSTOM_PROFILE, ...store.snapshot.custom } };
      },
      get annotations() {
        return { palette: store.snapshot.palette, tools: store.snapshot.tools };
      },
      get reflow() {
        return store.snapshot.reflow;
      },
      updateReflow: (value) => save('reflow', value),
      get profile() {
        return store.snapshot.profile;
      },
      get layout() {
        return store.snapshot.layout;
      },
      get invertImages() {
        return store.snapshot.invertImages;
      },
      updateProfile: (profile) => save('profile', profile),
      updateLayout: (layout) => save('layout', layout),
      updateImageInversion: (enabled) => save('invertImages', enabled),
    };
  }

  override onunload(): void {}
}

class RecoveryCopies {
  private readonly drafts = new Map<string, () => void>();
  private readonly offers = new Map<string, () => void>();
  private readonly closed = new AbortController();
  private readonly vault: Vault;
  constructor(plugin: Plugin) {
    this.vault = plugin.app.vault;
    plugin.addCommand({
      id: 'recover-text-drafts',
      name: 'Recover unsaved text',
      checkCallback: (checking) => {
        if (this.drafts.size === 0) return false;
        if (!checking) for (const show of [...this.drafts.values()]) show();
        return true;
      },
    });
    plugin.register(() => {
      this.destroy();
    });
  }

  destroy(): void {
    this.closed.abort();
    for (const cancel of this.offers.values()) cancel();
    this.drafts.clear();
  }

  readonly saveDraft = async (path: string, bytes: Uint8Array): Promise<void> => {
    await this.write(path, bytes, await baseTokenFor(bytes, 0), true);
  };

  readonly offerDraft = async (
    host: HTMLElement,
    path: string,
    bytes: Uint8Array,
  ): Promise<void> => {
    const token = await baseTokenFor(bytes, 0);
    this.show(host, path, bytes, { token, draft: true });
  };

  readonly offer = (
    host: HTMLElement,
    path: string,
    source: Uint8Array,
    token: BaseToken,
  ): void => {
    this.show(host, path, source, { token, draft: false });
  };

  private show(
    host: HTMLElement,
    path: string,
    source: Uint8Array,
    { token, draft }: { token: BaseToken; draft: boolean },
  ): void {
    const key = `${path}\0${token.sha256}`;
    if (this.closed.signal.aborted || this.offers.has(key)) return;
    const message = host.doc.createDocumentFragment();
    const save = createTextButton(host, 'recover-copy', 'Save recovery copy');
    const dismiss = createTextButton(host, 'dismiss-copy', 'Dismiss');
    message.append(
      draft
        ? `Unsaved edits to ${path} are in memory. Save a copy now or use “Recover unsaved text” before restarting Obsidian or unloading the plugin. `
        : `Could not verify the reading position in ${path}. Save the last verified version as a separate file? `,
      save,
      dismiss,
    );
    const notice = new Notice(message, 0);
    const finish = (): void => {
      save.onclick = dismiss.onclick = null;
      notice.hide();
      this.offers.delete(key);
    };
    // Obsidian can dismiss a notice independently of the action buttons.
    if (draft)
      this.drafts.set(key, () => {
        if (save.disabled) return;
        finish();
        this.show(activeDocument.body, path, source, { token, draft });
      });
    dismiss.onclick = draft
      ? () => {
          notice.hide();
        }
      : finish;
    save.onclick = (event) => {
      event.stopPropagation();
      save.disabled = dismiss.disabled = true;
      this.write(path, source, token, draft)
        .then(() => {
          this.drafts.delete(key);
          finish();
        })
        .catch((cause: unknown) => {
          if (this.closed.signal.aborted) return;
          save.disabled = dismiss.disabled = false;
          console.error('[abyss-documents] Could not save recovery copy', { path, cause });
          new Notice(`Could not save a recovery copy for ${path}.`);
        });
    };
    this.offers.set(key, finish);
  }

  private destination(original: string, draft: boolean): string {
    const path = draft && !original.toLowerCase().endsWith('.txt') ? `${original}.txt` : original;
    const dot = path.lastIndexOf('.');
    for (let n = 1; n < 1000; n++) {
      const suffix = n === 1 ? '' : ` ${n}`;
      const candidate = `${path.slice(0, dot)} (recovered${suffix})${path.slice(dot)}`;
      if (this.vault.getAbstractFileByPath(candidate) === null) return candidate;
    }
    throw new Error('No free recovery name.');
  }
  private async write(
    path: string,
    source: Uint8Array,
    token: BaseToken,
    draft = false,
  ): Promise<void> {
    const { signal } = this.closed;
    if (!tokensEqual(token, await baseTokenFor(source, token.mtime)))
      throw new Error('Recovery source changed.');
    signal.throwIfAborted();
    const destination = this.destination(path, draft);
    const copy = await this.vault.createBinary(destination, source.slice().buffer);
    signal.throwIfAborted();
    try {
      const bytes = new Uint8Array(await this.vault.readBinary(copy));
      if (copy.path !== destination || !tokensEqual(token, await baseTokenFor(bytes, token.mtime)))
        throw new Error('Recovery verification failed.');
      if (!signal.aborted) new Notice(`Saved recovery copy to ${destination}.`);
    } catch (cause) {
      if (draft) throw cause;
      console.error('[abyss-documents] Could not verify created recovery copy', {
        destination,
        cause,
      });
      if (!signal.aborted)
        new Notice(
          `Created ${destination}, but could not verify it. Check the copy before using it.`,
        );
    }
  }
}
