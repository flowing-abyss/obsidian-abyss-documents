import { Menu, type TFile } from 'obsidian';
import {
  App,
  TFile as MockTFile,
  Notice,
  Scope,
  WorkspaceLeaf,
} from 'obsidian-test-mocks/obsidian';
import { describe, expect, it, vi } from 'vitest';
import { StaleAnnotationCacheReadError, type AnnotationCache } from '../annotation-cache.js';
import type {
  AnnotationEditor,
  AnnotationInteraction,
  AnnotationLogicalMode,
  AnnotationTool,
  SelectionAction,
  TextSelection,
} from '../document-core/annotation-interaction.js';
import type {
  AnnotationGeometry,
  AnnotationSink,
  DocumentAnnotation,
} from '../document-core/annotations.js';
import { asAnnotationId } from '../document-core/annotations.js';
import { DocumentAdapterRegistry } from '../document-core/document-adapter.js';
import type {
  DocumentAdapter,
  DocumentLocation,
  DocumentSession,
  DocumentViewport,
} from '../document-core/document.js';
import { DocumentOpenError } from '../document-core/errors.js';
import type { ReaderLayout, ReadingProfileId } from '../document-core/reading.js';
import {
  DocumentSaveCoordinator,
  NATIVE_RECOVERY_SOURCE,
  SaveConflictError,
  type BaseToken,
  type NativeDocumentSaveRequest,
  type NativeEditableSaveSession,
  type PreparedNativeSave,
  type VerifiedReloadListener,
} from '../document-core/save-coordinator.js';
import type { OcrContext } from '../ocr/ocr-job.js';
import {
  beginPluginActivation,
  endPluginActivation,
  readerPerformanceSnapshot,
} from '../reader-performance.js';
import { AnnotationProjection, type AnnotationProjectionRow } from './annotation-projection.js';
import type { AnnotationTransferService } from './annotation-transfer.js';
import { AbyssDocumentView } from './document-view.js';
import {
  ReaderController,
  type ReaderProfileState,
  type ShellFactory,
} from './reader-controller.js';
import type { ReaderShellIntent } from './reader-shell.js';
import { ReaderShell } from './reader-shell.js';
import { BUILTIN_PROFILES } from './reading-profiles.js';

function files(...paths: string[]): TFile[] {
  const app = App.createConfigured__({
    files: Object.fromEntries(paths.map((path) => [path, ''])),
  });
  return paths.map((path) => {
    const source = app.vault.getAbstractFileByPath(path);
    if (!(source instanceof MockTFile)) throw new Error(`Expected a test file at ${path}.`);
    return source.asOriginalType2__();
  });
}

function annotationRecord(
  id: string,
  pageIndex: number,
  geometry: AnnotationGeometry,
): DocumentAnnotation {
  return {
    identity: { kind: 'stable', id: asAnnotationId(id) },
    type: 'highlight',
    anchor: { kind: 'fixed-page', pageIndex, coordinateSpace: 'page-points-top-left', geometry },
    color: null,
    selectedText: id,
    author: '',
    createdAt: null,
    modifiedAt: null,
    comment: '',
    tags: [],
    links: [],
    capabilities: { comment: { available: true } } as DocumentAnnotation['capabilities'],
  };
}

function resolved(colors: (typeof BUILTIN_PROFILES)[keyof typeof BUILTIN_PROFILES]) {
  return {
    pageColors: { background: colors.background, foreground: colors.foreground },
    brightness: colors.brightness,
    contrast: colors.contrast,
    imageDim: colors.imageDim,
  };
}

function projectedAnnotationMatrix(controller: ReaderController) {
  const projection = (
    controller as unknown as {
      annotationProjection: { snapshot(): readonly AnnotationProjectionRow[] };
    }
  ).annotationProjection;
  return projection.snapshot().map((row) => ({
    key: row.key,
    nativeId: row.nativeId,
    provisionalId: row.provisionalId,
    color: row.annotation.color,
    comment: row.annotation.comment,
    writable: row.writable,
  }));
}

function openAnnotationContext(target: Element): void {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, key: 'F2', cancelable: true }),
  );
}

function captureMenuChoices(actions?: Map<string, () => void>) {
  const choices: Array<{ checked: boolean | null; title: string }> = [];
  vi.spyOn(Menu.prototype, 'addItem').mockImplementation(function (
    this: Menu,
    callback: Parameters<Menu['addItem']>[0],
  ) {
    const choice = { checked: null as boolean | null, title: '' };
    const item = {
      onClick(action: () => void) {
        actions?.set(choice.title, action);
        return item;
      },
      setChecked(checked: boolean | null) {
        choice.checked = checked;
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
        choice.title = typeof title === 'string' ? title : title.textContent;
        return item;
      },
    };
    callback(item as never);
    choices.push(choice);
    return this;
  });
  return choices;
}

function viewport(pageCount = 3) {
  const mount = vi.fn(async () => undefined);
  const destroy = vi.fn(async () => undefined);
  const goTo = vi.fn(async () => undefined);
  const focus = vi.fn();
  const search = vi.fn();
  const searchAgain = vi.fn();
  const selectSearchHit = vi.fn(async () => undefined);
  const setScale = vi.fn();
  const stepScale = vi.fn();
  const setLayout = vi.fn();
  const setReadingColors = vi.fn();
  let listener: Parameters<DocumentViewport['onEvent']>[0] | null = null;
  const unsubscribe = vi.fn();
  const value: DocumentViewport = {
    pageCount,
    mount,
    goTo,
    setScale,
    stepScale,
    setLayout,
    setReadingColors,
    search,
    searchAgain,
    selectSearchHit,
    onEvent: vi.fn((nextListener: Parameters<DocumentViewport['onEvent']>[0]) => {
      listener = nextListener;
      return unsubscribe;
    }),
    focus,
    destroy,
  };
  return {
    destroy,
    emit(event: Parameters<NonNullable<typeof listener>>[0]) {
      listener?.(event);
    },
    focus,
    goTo,
    mount,
    search,
    searchAgain,
    selectSearchHit,
    setReadingColors,
    setLayout,
    setScale,
    stepScale,
    unsubscribe,
    value,
  };
}

interface NativeSaveBridge {
  onDirty(listener: (dirty: boolean) => void): () => void;
  save(signal: AbortSignal): Promise<Uint8Array>;
}

function editableViewport(pageCount = 3) {
  const created = viewport(pageCount);
  const deleteSelection = vi.fn(async (): Promise<void> => undefined);
  const redo = vi.fn(async (): Promise<void> => undefined);
  const setParameter = vi.fn<AnnotationEditor['setParameter']>(async () => undefined);
  const setAnnotationProjection = vi.fn<AnnotationEditor['setAnnotationProjection']>();
  const setAnnotationResolver = vi.fn<AnnotationEditor['setAnnotationResolver']>();
  const setTool = vi.fn(async (_tool: AnnotationTool): Promise<void> => undefined);
  const undo = vi.fn(async (): Promise<void> => undefined);
  const editor: AnnotationEditor & NativeSaveBridge & { deleteSelection(): Promise<void> } = {
    onDirty: vi.fn(() => () => undefined),
    redo,
    deleteSelection,
    save: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
    setAnnotationProjection,
    setAnnotationResolver,
    setParameter,
    setTool,
    undo,
  };
  Object.assign(created.value, { annotationEditor: editor });
  return {
    ...created,
    deleteSelection,
    editor,
    redo,
    setAnnotationProjection,
    setAnnotationResolver,
    setParameter,
    setTool,
    undo,
  };
}

function interactiveViewport(pageCount = 3) {
  const created = editableViewport(pageCount);
  const projectSelectionRects = vi.fn(() => [{ x: 10, y: 20, width: 100, height: 20 }]);
  let mode: AnnotationLogicalMode = 'neutral';
  const annotationFocusListeners = new Set<
    Parameters<AnnotationInteraction['onAnnotationFocus']>[0]
  >();
  const colorListeners = new Set<(value: string) => void>();
  const modeListeners = new Set<(value: AnnotationLogicalMode) => void>();
  const selectionListeners = new Set<(value: TextSelection | null) => void>();
  const commitSelection = vi.fn(
    async (
      _token: string,
      _action: SelectionAction,
      _signal?: AbortSignal,
    ): Promise<DocumentAnnotation> =>
      annotationRecord('created-native', 0, { kind: 'point', point: { x: 0, y: 0 } }),
  );
  const setQuickHighlight = vi.fn(
    async (state: { readonly enabled: boolean; readonly color: string }) => {
      mode = state.enabled ? 'quick-highlight' : 'neutral';
      for (const listener of modeListeners) listener(mode);
    },
  );
  const updateAnnotations = vi.fn<AnnotationInteraction['updateAnnotations']>(() => true);
  const deleteAnnotations = vi.fn<AnnotationInteraction['deleteAnnotations']>(() => true);
  const focusAnnotation = vi.fn<AnnotationInteraction['focusAnnotation']>(async () => 'editable');
  const selectAnnotation = vi.fn(() => true);
  const abortInteraction = vi.fn(async () => undefined);
  const resumeInteractions = vi.fn();
  const suspendInteractions = vi.fn(async () => undefined);
  const commitNativeTextEdit = vi.fn();
  const interaction: AnnotationInteraction = {
    abortInteraction,
    commitNativeTextEdit,
    commitSelection,
    deleteAnnotations,
    focusAnnotation,
    selectAnnotation,
    onAnnotationFocus(listener) {
      annotationFocusListeners.add(listener);
      return () => annotationFocusListeners.delete(listener);
    },
    onColor(listener) {
      colorListeners.add(listener);
      return () => colorListeners.delete(listener);
    },
    onMode(listener) {
      modeListeners.add(listener);
      listener(mode);
      return () => modeListeners.delete(listener);
    },
    onSelection(listener) {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    resumeInteractions,
    setQuickHighlight,
    suspendInteractions,
    updateAnnotations,
  };
  created.setTool.mockImplementation(async (tool) => {
    mode = 'neutral';
    if (tool === 'ink') mode = 'ink';
    if (tool === 'freetext') mode = 'freetext';
    for (const listener of modeListeners) listener(mode);
  });
  Object.assign(created.value, { annotationInteraction: interaction, projectSelectionRects });
  return {
    ...created,
    interaction,
    abortInteraction,
    commitNativeTextEdit,
    commitSelection,
    deleteAnnotations,
    focusAnnotation,
    projectSelectionRects,
    selectAnnotation,
    resumeInteractions,
    emitMode(next: AnnotationLogicalMode) {
      mode = next;
      for (const listener of modeListeners) listener(next);
    },
    emitColor(color: string) {
      for (const listener of colorListeners) listener(color);
    },
    emitAnnotationFocus(
      focus: Parameters<Parameters<AnnotationInteraction['onAnnotationFocus']>[0]>[0],
    ) {
      for (const listener of annotationFocusListeners) listener(focus);
    },
    emitSelection(selection: TextSelection | null) {
      for (const listener of selectionListeners) listener(selection);
    },
    setQuickHighlight,
    suspendInteractions,
    updateAnnotations,
  };
}

function pdfSelection(token = 'selection-token'): TextSelection {
  return {
    clientRect: { bottom: 40, height: 20, left: 10, right: 110, top: 20, width: 100 },
    clientRects: [{ bottom: 40, height: 20, left: 10, right: 110, top: 20, width: 100 }],
    input: 'pointer',
    pageIndex: 0,
    text: 'Selected text',
    token,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (cause?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

async function waitForAnimationFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      resolve();
    });
  });
}

function retainedNativeSession(
  baseToken: BaseToken,
  bridge: NativeSaveBridge,
  onRevision: (revision: number) => void,
): NativeEditableSaveSession & { readonly committedRevision: number } {
  let base = Object.freeze({ ...baseToken });
  let pendingRevision = 0;
  let committedRevision = 0;
  const retained = new Map<number, PreparedNativeSave>();
  let destroyed = false;
  const detach = bridge.onDirty((dirty) => {
    if (!dirty || destroyed) return;
    pendingRevision += 1;
    onRevision(pendingRevision);
  });
  return {
    get baseToken() {
      return base;
    },
    get committedRevision() {
      return committedRevision;
    },
    get isDirty() {
      return pendingRevision > committedRevision;
    },
    get pendingRevision() {
      return pendingRevision;
    },
    async prepare(revision, signal) {
      if (destroyed || revision <= 0 || revision > pendingRevision)
        throw new DOMException('The requested PDF revision is not pending.', 'InvalidStateError');
      const existing = retained.get(revision);
      if (existing !== undefined) return existing;
      const prepared = Object.freeze({
        revision,
        baseToken: base,
        bytes: await bridge.save(signal),
      });
      retained.set(revision, prepared);
      return prepared;
    },
    commit(prepared, token) {
      if (retained.get(prepared.revision) !== prepared)
        throw new DOMException(
          'The prepared PDF revision is no longer active.',
          'InvalidStateError',
        );
      committedRevision = Math.max(committedRevision, prepared.revision);
      base = Object.freeze({ ...token });
      retained.delete(prepared.revision);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      detach();
    },
  };
}

function session(path: string, createdViewport = viewport()) {
  const createViewport = vi.fn(async () => createdViewport.value);
  const close = vi.fn(async () => undefined);
  const value: DocumentSession = {
    descriptor: {
      path,
      name: path.split('/').slice(-1)[0] ?? path,
      fingerprint: path,
      pageCount: 3,
    },
    capabilities: new Set([
      'page-navigation',
      'zoom',
      'page-layout',
      'reading-colors',
      'outline',
      'text-search',
      'existing-annotations',
      'annotation-snapshots',
      'annotation-write',
    ]),
    getOutline: vi.fn(async () => []),

    createViewport,
    close,
  };
  return { close, createViewport, value };
}

function adapterFor(path: string, createdSession: ReturnType<typeof session>) {
  const open = vi.fn(async () => createdSession.value);
  const value: DocumentAdapter = {
    id: `adapter:${path}`,
    supports: (file) => file.path === path,
    open,
  };
  return { open, value };
}

function profileState(options?: { layout?: ReaderLayout; profile?: ReadingProfileId }) {
  const updateLayout = vi.fn<(layout: ReaderLayout) => Promise<void>>();
  const updateProfile = vi.fn<(profile: ReadingProfileId) => Promise<void>>();
  const value: ReaderProfileState = {
    reading: {
      custom: {
        background: '#101820',
        foreground: '#f2f2f2',
        brightness: 1,
        contrast: 1,
        imageDim: 0,
      },
    },
    layout: options?.layout ?? { pages: 'single', scrolling: 'continuous' },
    profile: options?.profile ?? 'default',
    invertImages: 'auto',
    updateLayout,
    updateProfile,
  };
  return { updateLayout, updateProfile, value };
}

function capturingShellFactory() {
  let sendIntent: ((intent: ReaderShellIntent) => void) | null = null;
  let createdShell: ReaderShell | null = null;
  const createShell: ShellFactory = (host, onIntent) => {
    sendIntent = onIntent;
    createdShell = new ReaderShell(host, onIntent);
    return createdShell;
  };
  return {
    createShell,
    get created(): ReaderShell {
      if (createdShell === null) throw new Error('Expected the reader shell to be created.');
      return createdShell;
    },
    send(intent: ReaderShellIntent) {
      if (sendIntent === null) throw new Error('Expected the reader shell to be created.');
      sendIntent(intent);
    },
  };
}

describe.each(['pdf', 'epub'])('%s reading position', (format) => {
  function address(pageIndex: number): DocumentLocation {
    if (format === 'pdf') return { pageIndex };
    return {
      coordinateSpace: 'text',
      section: pageIndex,
      address: `epubcfi(/6/${String((pageIndex + 1) * 2)}!/4/2:5)`,
    };
  }
  function positionFixture(shared?: DocumentSaveCoordinator) {
    const [file] = files(`Books/Progress.${format}`);
    if (file === undefined) throw new Error('Expected position fixture');
    const view = viewport();
    const restore = vi.fn();
    const location: DocumentLocation =
      format === 'epub'
        ? address(1)
        : ({ pageIndex: 1, coordinateSpace: 'page-points-top-left', y: 120 } as const);
    Object.assign(view.value, { restoreReadingAnchor: restore });
    const doc = session(file.path, view);
    if (format === 'epub') {
      Object.assign(doc.value, {
        capabilities: new Set(['reflow', 'position-write', 'annotation-write']),
        descriptor: { ...doc.value.descriptor, pageCount: 0 },
      });
      Object.assign(view.value, { turn: vi.fn(), goToFraction: vi.fn() });
    }
    const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    const write = vi.fn(async () => ({ token: { ...baseToken, mtime: 11 } }));
    const coordinator = shared ?? new DocumentSaveCoordinator({ write }, vi.fn());
    const resolveSaveConflict = vi.fn(async () => 'overwrite' as const);
    const discard = vi.fn();
    let changed = false;
    const queue = vi.fn();
    Object.assign(doc.value, {
      initialReadingPosition: location,
      createNativeEditableSession(onRevision: (revision: number) => void) {
        let revision = 0;
        const source = {
          baseToken,
          get pendingRevision() {
            return revision;
          },
          isDirty: false,
          queueReadingPosition(anchor?: DocumentLocation) {
            queue(anchor);
            if (!changed) return;
            changed = false;
            onRevision(++revision);
          },
          discardReadingPosition: discard,
          isReadingPositionOnly: () => true,
          prepare: async (id: number) => ({ revision: id, bytes: new Uint8Array([id]), baseToken }),
          acceptVerifiedReload: vi.fn(),
          commit: vi.fn(),
          destroy: vi.fn(),
        };
        return source;
      },
    });
    const adapter = adapterFor(file.path, doc);
    const reader = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      undefined,
      undefined,
      { saveCoordinator: coordinator, resolveSaveConflict },
    );
    return {
      adapter,
      session: doc.value,
      reader,
      file,
      view,
      location,
      restore,
      queue,
      write,
      coordinator,
      resolveSaveConflict,
      discard,
      baseToken,
      move(pageIndex = 2) {
        changed = true;
        const location = address(pageIndex);
        Object.assign(view.value, { readingAnchor: location });
        view.emit({ type: 'reading-position', location });
      },
    };
  }

  async function scrollDuringPeerWrite() {
    const first = positionFixture();
    const last = positionFixture(first.coordinator);
    await first.reader.open(first.file, createDiv());
    await last.reader.open(first.file, createDiv());
    const entered = deferred<void>();
    const gate = deferred<void>();
    first.write.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      return { token: { ...first.baseToken, mtime: 11 } };
    });
    first.move(1);
    first.reader.checkpointReadingPosition();
    await entered.promise;
    last.move(2);
    return { first, last, gate };
  }

  it('restores the reading anchor on first open without writing an unchanged document', async () => {
    const f = positionFixture();
    await f.reader.open(f.file, createDiv());
    expect(f.restore).toHaveBeenCalledExactlyOnceWith(f.location);
    await f.reader.close();
    expect(f.write).not.toHaveBeenCalled();
  });

  it.each([
    { active: false, incoming: address(2), expected: 2 },
    { active: true, incoming: address(2), expected: 1 },
    { active: false, incoming: null, expected: 1 },
  ])(
    'passively resumes an external change at index $expected (active $active)',
    async ({ active, incoming, expected }) => {
      const current = positionFixture();
      const next = positionFixture();
      await current.reader.open(current.file, createDiv());
      Object.assign(current.view.value, { resumeLocation: address(1) });
      current.reader.setReadingActive(active);
      current.adapter.open.mockResolvedValueOnce({
        ...next.session,
        initialReadingPosition: incoming,
      });
      current.file.stat.mtime += 10;
      await current.reader.refreshChangedFile(current.file);
      expect(next.view.goTo).toHaveBeenCalledExactlyOnceWith(address(expected), { passive: true });
      current.reader.setReadingActive(true);
      await current.reader.close();
      expect(current.queue).not.toHaveBeenCalled();
      expect(next.queue).not.toHaveBeenCalled();
      expect(current.write).not.toHaveBeenCalled();
    },
  );

  it.each(['before parsing', 'during parsing', 'at a checkpoint', 'before the scroll event'])(
    'preserves local movement %s when an inactive reader receives external progress',
    async (when) => {
      const current = positionFixture();
      const next = positionFixture();
      await current.reader.open(current.file, createDiv());
      current.reader.setReadingActive(false);
      if (when === 'before parsing') current.move(2);
      current.adapter.open.mockImplementationOnce(async () => {
        if (when === 'during parsing') current.move(2);
        if (when === 'before the scroll event' || when === 'at a checkpoint') {
          const location = address(2);
          Object.assign(current.view.value, { readingAnchor: location, resumeLocation: location });
          if (when === 'at a checkpoint') current.reader.checkpointReadingPosition();
        }
        return next.session;
      });
      current.file.stat.mtime += 10;
      await current.reader.refreshChangedFile(current.file);
      expect(next.view.goTo).toHaveBeenCalledExactlyOnceWith(address(2), { passive: true });
      await current.reader.close();
    },
  );

  it('keeps an idle sibling at its own position after a verified local save', async () => {
    const writer = positionFixture();
    const idle = positionFixture(writer.coordinator);
    await writer.reader.open(writer.file, createDiv());
    await idle.reader.open(writer.file, createDiv());
    idle.reader.setReadingActive(false);
    Object.assign(idle.view.value, { resumeLocation: address(0) });
    writer.move();
    await writer.reader.saveDocument();
    expect(idle.view.goTo).toHaveBeenCalledExactlyOnceWith(address(0), { passive: true });
    await idle.reader.close();
    await writer.reader.close();
    expect(writer.write).toHaveBeenCalledOnce();
  });

  it('debounces motion until idle, flushes manual save and close and cancels the last timer', async () => {
    vi.useFakeTimers();
    try {
      const f = positionFixture();
      await f.reader.open(f.file, createDiv());
      f.move();
      await vi.advanceTimersByTimeAsync(29_000);
      f.move();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(f.queue).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.write).toHaveBeenCalledOnce();
      f.move();
      await f.reader.saveDocument();
      expect(f.write).toHaveBeenCalledTimes(2);
      f.move();
      await f.reader.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.queue).toHaveBeenCalledTimes(3);
      expect(f.write).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('requests the latest anchor on backgrounding without waiting for idle', async () => {
    const f = positionFixture();
    await f.reader.open(f.file, createDiv());
    f.move();
    f.reader.checkpointReadingPosition();
    await vi.waitFor(() => {
      expect(f.write).toHaveBeenCalledOnce();
    });
    await f.reader.close();
    expect(f.write).toHaveBeenCalledOnce();
  });

  it('defers a reading position write while a second native editor holds this file', async () => {
    const f = positionFixture();
    await f.reader.open(f.file, createDiv());
    const sibling = vi.fn();
    const unregister = f.coordinator.register(f.file.path, sibling);
    f.move();
    await f.reader.saveDocument();
    expect(f.queue).not.toHaveBeenCalled();
    expect(sibling).not.toHaveBeenCalled();
    unregister();
    await f.reader.close();
    expect(f.write).toHaveBeenCalledOnce();
  });

  it('captures a final reading position while the closing view can still be measured', async () => {
    const f = positionFixture();
    const host = createDiv();
    document.body.append(host);
    await f.reader.open(f.file, host);
    const measured = vi.fn(() => (host.isConnected ? f.location : null));
    Object.defineProperty(f.view.value, 'readingAnchor', { get: measured });
    const closing = f.reader.close();
    expect(f.queue).not.toHaveBeenCalled();
    host.remove();
    await closing;
    expect(measured).toHaveReturnedWith(f.location);
  });

  it('saves before an idle sibling closes and refreshes that sibling', async () => {
    const f = positionFixture();
    await f.reader.open(f.file, createDiv());
    const sibling = vi.fn();
    const unregister = f.coordinator.register(f.file.path, sibling, () => true);
    f.move();
    await f.reader.close();
    expect(f.write).toHaveBeenCalledOnce();
    expect(sibling).toHaveBeenCalledOnce();
    unregister();
  });

  it('keeps the only changed reading position when all views close together', async () => {
    const active = positionFixture();
    const idle = positionFixture(active.coordinator);
    await active.reader.open(active.file, createDiv());
    await idle.reader.open(active.file, createDiv());
    active.move();
    await Promise.all([active.reader.close(), idle.reader.close()]);
    expect(active.write).toHaveBeenCalledOnce();
    expect(active.view.destroy).toHaveBeenCalledOnce();
    expect(idle.view.destroy).toHaveBeenCalledOnce();
  });

  it('lets the last reader to scroll save instead of an older idle timer in another tab', async () => {
    vi.useFakeTimers();
    try {
      const first = positionFixture();
      const last = positionFixture(first.coordinator);
      await first.reader.open(first.file, createDiv());
      await last.reader.open(first.file, createDiv());
      first.move();
      await vi.advanceTimersByTimeAsync(20_000);
      last.move();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(first.write).not.toHaveBeenCalled();
      await Promise.all([first.reader.close(), last.reader.close()]);
      expect(first.write).toHaveBeenCalledOnce();
      expect(last.queue).toHaveBeenCalledOnce();
      expect(first.queue).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['before', 'during', 'after'])(
    'keeps a newer scroll when switching away %s a peer refresh',
    async (when) => {
      const { first, last, gate } = await scrollDuringPeerWrite();
      // A replacement viewport has no motion until the next real scroll.
      last.view.destroy.mockImplementationOnce(async () => {
        Object.assign(last.view.value, { readingAnchor: null });
        if (when === 'during') last.reader.checkpointReadingPosition();
        return undefined;
      });
      if (when === 'before') last.reader.checkpointReadingPosition();
      gate.resolve();
      await first.coordinator.whenIdle(first.file.path);
      expect(last.view.destroy).toHaveBeenCalledOnce();
      if (when === 'after') last.reader.checkpointReadingPosition();
      await vi.waitFor(() => {
        expect(first.write).toHaveBeenCalledTimes(2);
      });
      expect(last.queue).toHaveBeenCalledWith(address(2));
      await last.reader.close();
      await first.reader.close();
      expect(first.write).toHaveBeenCalledTimes(2);
    },
  );

  it('finishes a refresh before closing a temporarily unmounted reader', async () => {
    const { first, last, gate } = await scrollDuringPeerWrite();
    const unmounted = deferred<void>();
    const resume = deferred<void>();
    last.view.destroy.mockImplementationOnce(async () => {
      Object.assign(last.view.value, { readingAnchor: null });
      unmounted.resolve();
      await resume.promise;
      return undefined;
    });
    gate.resolve();
    await unmounted.promise;
    const closing = last.reader.close();
    resume.resolve();
    await closing;
    expect(last.queue).toHaveBeenCalledWith(address(2));
    expect(first.write).toHaveBeenCalledTimes(2);
    await first.reader.close();
  });

  it('keeps the idle delay for a newer scroll in an active peer', async () => {
    vi.useFakeTimers();
    try {
      const { first, last, gate } = await scrollDuringPeerWrite();
      last.view.destroy.mockImplementationOnce(async () => {
        Object.assign(last.view.value, { readingAnchor: null });
        return undefined;
      });
      gate.resolve();
      await first.coordinator.whenIdle(first.file.path);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(first.write).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.write).toHaveBeenCalledTimes(2);
      await last.reader.close();
      await first.reader.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['close', 'slow third reader'])(
    'drains the peer write before saving the latest position on %s',
    async (scenario) => {
      const { first, last, gate } = await scrollDuringPeerWrite();
      const third = deferred<void>();
      const reloading = deferred<void>();
      const unregister = first.coordinator.register(
        first.file.path,
        async () => {
          reloading.resolve();
          await third.promise;
        },
        () => true,
      );
      last.reader.checkpointReadingPosition();
      const closing = scenario === 'close' ? last.reader.close() : null;
      await waitForAnimationFrame();
      gate.resolve();
      await reloading.promise;
      await waitForAnimationFrame();
      expect(first.write).toHaveBeenCalledOnce();
      third.resolve();
      await first.coordinator.whenIdle(first.file.path);
      unregister();
      await closing;
      await vi.waitFor(() => {
        expect(first.write).toHaveBeenCalledTimes(2);
      });
      expect(last.queue).toHaveBeenCalledWith(address(2));
      if (closing === null) await last.reader.close();
      await first.reader.close();
      expect(first.write).toHaveBeenCalledTimes(2);
    },
  );

  it('rechecks peer state after the reading position has been queued', async () => {
    const f = positionFixture();
    await f.reader.open(f.file, createDiv());
    f.move();
    f.reader.checkpointReadingPosition();
    const sibling = vi.fn();
    const unregister = f.coordinator.register(f.file.path, sibling, () => false);
    await f.reader.close();
    expect(f.write).not.toHaveBeenCalled();
    expect(sibling).not.toHaveBeenCalled();
    expect(f.discard).toHaveBeenCalledWith(1);
    unregister();
  });

  it.each(['pre-read', 'pre-write', 'write'] as const)(
    'leaves no paused reading position after a safe %s failure',
    async (stage) => {
      const f = positionFixture();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const cause = Object.assign(new Error('Verification failed'), {
        path: f.file.path,
        stage,
        preparedBytes: new Uint8Array([255]),
        restored: stage === 'write',
        preimage: stage === 'pre-read' ? null : new Uint8Array([1]),
      });
      f.write.mockRejectedValueOnce(cause);
      await f.reader.open(f.file, createDiv());
      f.move();
      await f.reader.close();
      expect(f.discard).toHaveBeenCalledWith(1);
      expect(f.view.destroy).toHaveBeenCalledOnce();
    },
  );

  it('keeps recovery available when a reading position write may have damaged the file', async () => {
    const f = positionFixture();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cause = Object.assign(new Error('Verification failed'), {
      path: f.file.path,
      stage: 'readback',
      restored: false,
      preparedBytes: new Uint8Array([1]),
      preimage: new Uint8Array([2]),
    });
    f.write.mockRejectedValueOnce(cause);
    await f.reader.open(f.file, createDiv());
    f.move();
    await expect(f.reader.close()).rejects.toBe(cause);
    expect(f.discard).not.toHaveBeenCalled();
    expect(f.view.destroy).not.toHaveBeenCalled();
  });

  it('never offers an overwrite or blocks closing a document for a stale reading position', async () => {
    const f = positionFixture();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const cause = new SaveConflictError(f.file.path, f.baseToken, { ...f.baseToken, mtime: 15 });
    f.write.mockRejectedValueOnce(cause);
    await f.reader.open(f.file, createDiv());
    f.move();
    await f.reader.close();
    expect(f.write).toHaveBeenCalledOnce();
    expect(f.discard).toHaveBeenCalledWith(1);
    expect(f.resolveSaveConflict).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('reading position'), {
      path: f.file.path,
      cause,
    });
    expect(notice.mock.calls[0]?.[0]).toContain('reading position');
  });
});

describe('ReaderController', () => {
  it('passes the current PDF source path to the shell factory', async () => {
    const [pdf] = files('Books/Current.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const options: unknown[] = [];
    const createShell = ((
      host: HTMLElement,
      onIntent: (intent: ReaderShellIntent) => void,
      value: unknown,
    ) => {
      options.push(value);
      return new ReaderShell(host, onIntent);
    }) as ShellFactory;
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      createShell,
    );

    await controller.open(pdf, createDiv());

    expect(options).toEqual([{ sourcePath: 'Books/Current.pdf' }]);
    await controller.close();
  });

  it('queues sidebar deletes across a pending save, hides cards immediately and restores only failed deletes', async () => {
    const [pdf] = files('Books/Deleting.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const vp = interactiveViewport();
    const created = session(pdf.path, vp);
    const extraction = deferred<void>();
    Object.assign(created.value, { listAnnotations: async () => extraction.promise });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, created).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    const upsert = (nativeId: string) => {
      vp.emit({
        type: 'annotation-change',
        change: {
          operation: 'upsert',
          annotation: {
            nativeId,
            pageIndex: nativeId === 'second' ? 1 : 0,
            type: 'highlight',
            rects: [{ x: 10, y: 20, width: 100, height: 12 }],
            selectedText: nativeId,
            color: '#ffd400',
            comment: '',
            tags: [],
            links: [],
            writable: true,
          },
        },
      });
    };
    upsert('first');
    upsert('second');
    await waitForAnimationFrame();
    const gate = deferred<void>();
    const wait = vi.fn(async () => gate.promise);
    Object.assign(vp.interaction, { hasUncommittedInteraction: true, waitForInteraction: wait });
    const lease = { release: vi.fn() };
    vp.focusAnnotation.mockImplementation(async (id, source) => {
      vp.emitAnnotationFocus({
        activation: { kind: 'sidebar', rowId: source.rowId ?? '' },
        lease,
        annotations: [annotationRecord(id, 0, { kind: 'point', point: { x: 10, y: 20 } })],
        editable: true,
        position: { x: 20, y: 32 },
      });
      return 'editable';
    });
    vp.deleteAnnotations.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const open = vi.spyOn(shell.created, 'openAnnotationEditor');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const choices = new Map<string, () => void>();
    captureMenuChoices(choices);
    const card = (id: string) => shell.created.root.querySelector(`[data-annotation-id="${id}"]`);
    const deleteCard = (id: string) => {
      choices.clear();
      expect(card(id)).not.toBeNull();
      card(id)
        ?.closest('.abyss-annotation-card-row')
        ?.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit')
        ?.click();
      expect(choices.has('Delete annotation')).toBe(true);
      choices.get('Delete annotation')?.();
      expect(card(id)).toBeNull();
    };
    deleteCard('first');
    deleteCard('second');
    upsert('third');
    await waitForAnimationFrame();
    expect(wait).toHaveBeenCalledOnce();
    expect(card('first')).toBeNull();
    expect(card('second')).toBeNull();
    expect(card('third')).not.toBeNull();
    expect(vp.focusAnnotation).not.toHaveBeenCalled();
    Object.assign(vp.interaction, { hasUncommittedInteraction: false });
    gate.resolve();
    await vi.waitFor(() => {
      expect(card('second')).not.toBeNull();
    });
    expect(card('first')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(vp.goTo).toHaveBeenCalledOnce();
    expect(vp.goTo).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 1 }));
    expect(lease.release).toHaveBeenCalledTimes(2);
    expect(
      vp.deleteAnnotations.mock.calls.map(([items]) => items.map((a) => a.selectedText)),
    ).toEqual([['first'], ['second']]);
    expect(error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'delete PDF annotation' }),
    );

    const last = deferred<void>();
    vp.focusAnnotation.mockImplementationOnce(async () => {
      await last.promise;
      return 'editable';
    });
    const third = card('third');
    if (third === null) throw new Error('Expected the remaining annotation card.');
    vi.spyOn(third, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 50, 180, 60));
    deleteCard('third');
    shell.send({ type: 'undo-annotation' });
    const closing = controller.close();
    await vi.waitFor(() => {
      expect(vp.focusAnnotation).toHaveBeenCalledTimes(3);
    });
    expect(vp.focusAnnotation.mock.lastCall?.[1].clientPosition).toEqual({ x: 30, y: 110 });
    expect(vp.suspendInteractions).not.toHaveBeenCalled();
    expect(vp.undo).not.toHaveBeenCalled();
    last.resolve();
    await closing;
    expect(vp.undo).toHaveBeenCalledOnce();
    expect(vp.deleteAnnotations).toHaveBeenCalledTimes(3);
    expect(vp.suspendInteractions).toHaveBeenCalledOnce();
  });

  it('activates the exact overlapping annotation through navigation and the unified editor', async () => {
    const [pdf] = files('Books/Overlapping-annotations.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, { listAnnotations: async () => extraction.promise });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    for (const [nativeId, comment] of [
      ['overlap-first', 'First editor'],
      ['overlap-second', 'Second editor'],
    ] as const) {
      createdViewport.emit({
        type: 'annotation-change',
        change: {
          operation: 'upsert',
          annotation: {
            nativeId,
            pageIndex: 0,
            type: 'highlight',
            rects: [{ x: 10, y: 20, width: 100, height: 12 }],
            selectedText: 'Same geometry',
            color: '#ffd400',
            comment,
            tags: [],
            links: [],
            writable: true,
          },
        },
      });
    }
    await waitForAnimationFrame();
    createdViewport.focusAnnotation.mockImplementation(async (nativeId) => {
      const target = annotationRecord(nativeId, 0, {
        kind: 'rectangle',
        rectangle: { x: 10, y: 20, width: 100, height: 12 },
      });
      createdViewport.emitAnnotationFocus({
        annotations: [{ ...target, comment: `${nativeId} editor` }],
        editable: true,
        position: { x: 20, y: 32 },
      });
      return 'editable';
    });

    const openEditor = vi.spyOn(shell.created, 'openAnnotationEditor');
    const secondCard =
      shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
        '[data-annotation-id="overlap-second"]',
      );
    secondCard?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    secondCard?.focus();
    if (secondCard !== null && secondCard !== undefined) openAnnotationContext(secondCard);

    await vi.waitFor(() => {
      const call = createdViewport.focusAnnotation.mock.lastCall;
      expect(call?.[0]).toBe('overlap-second');
      expect(call?.[1].kind).toBe('sidebar');
      expect(call?.[1].signal).toBeInstanceOf(AbortSignal);
    });
    expect(createdViewport.goTo).toHaveBeenCalledWith({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 10,
      y: 20,
    });
    expect(
      shell.created.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')
        ?.value,
    ).toBe('overlap-second editor');
    const selected = shell.created.sidebar?.annotationsPanel?.root.querySelectorAll(
      '.abyss-annotation-card[aria-current="true"]',
    );
    expect(selected).toHaveLength(1);
    expect(selected?.[0]?.getAttribute('data-annotation-id')).toBe('overlap-second');
    expect(createdViewport.goTo).toHaveBeenCalledOnce();
    expect(createdViewport.focusAnnotation).toHaveBeenCalledOnce();

    createdViewport.emit({ type: 'page-change', pageIndex: 0 });
    createdViewport.emit({ type: 'page-change', pageIndex: 0 });
    createdViewport.emit({ type: 'page-change', pageIndex: 1 });

    expect(
      shell.created.root.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.hidden,
    ).toBe(false);
    expect(
      shell.created.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')
        ?.value,
    ).toBe('overlap-second editor');
    expect(openEditor).toHaveBeenCalledOnce();
    extraction.resolve();
  });

  it('replays a PDF annotation selection when the annotations panel opens later', async () => {
    const [pdf] = files('Books/Deferred-sidebar-selection.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, { listAnnotations: async () => extraction.promise });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'selected-before-sidebar',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 100, height: 12 }],
          selectedText: 'Selected before sidebar',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();

    createdViewport.emit({ type: 'annotation-select', nativeId: 'selected-before-sidebar' });
    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector(
        '[data-annotation-id="selected-before-sidebar"][aria-current="true"]',
      ),
    ).not.toBeNull();
    extraction.resolve();
  });

  it('retries cheap sidebar selection after a far-page annotation has mounted', async () => {
    const [pdf] = files('Books/Far-page-cheap-selection.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport(100);
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, { listAnnotations: async () => extraction.promise });
    const arrival = deferred<void>();
    createdViewport.goTo.mockImplementationOnce(async () => {
      await arrival.promise;
      return undefined;
    });
    createdViewport.selectAnnotation.mockReturnValueOnce(false).mockReturnValueOnce(true);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'far-cheap',
          pageIndex: 70,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 40, height: 8 }],
          selectedText: 'Far cheap selection',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    const card = shell.created.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="far-cheap"]',
    );
    if (card === null) throw new Error('Expected the far-page annotation card.');

    card.click();
    expect(createdViewport.selectAnnotation).toHaveBeenCalledExactlyOnceWith('far-cheap');
    expect(createdViewport.goTo).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 70 }));

    arrival.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(createdViewport.selectAnnotation).toHaveBeenCalledOnce();

    createdViewport.emit({ type: 'annotation-layer-rendered', pageIndex: 70 });
    await vi.waitFor(() => {
      expect(createdViewport.selectAnnotation.mock.calls).toEqual([['far-cheap'], ['far-cheap']]);
    });
    expect(createdViewport.focusAnnotation).not.toHaveBeenCalled();
    await controller.close();
  });

  it('cancels a pending far-page cheap selection retry when navigation is superseded', async () => {
    const [pdf] = files('Books/Cancelled-far-page-cheap-selection.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport(100);
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, { listAnnotations: async () => extraction.promise });
    createdViewport.selectAnnotation.mockReturnValue(false);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'cancelled-far-cheap',
          pageIndex: 70,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 40, height: 8 }],
          selectedText: 'Cancelled far selection',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    const card = shell.created.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="cancelled-far-cheap"]',
    );
    if (card === null) throw new Error('Expected the far-page annotation card.');
    card.click();
    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledOnce();
    });

    shell.send({ type: 'go-to-page', pageIndex: 2 });
    createdViewport.emit({ type: 'annotation-layer-rendered', pageIndex: 70 });
    await Promise.resolve();

    expect(createdViewport.selectAnnotation).toHaveBeenCalledExactlyOnceWith('cancelled-far-cheap');
    await controller.close();
  });

  it('coalesces explicit viewport geometry invalidation while scroller bounds stay unchanged', async () => {
    const [pdf] = files('Books/Live-anchor-geometry.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    const scroller = shell.created.documentHost.createDiv({
      attr: { 'data-document-viewport': '' },
    });
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 800, 600),
    });
    let anchor = new DOMRect(100, 100, 30, 12);
    const resolveAnchor = vi.fn(() => anchor);
    shell.created.openAnnotationEditor({
      target: {
        annotation: annotationRecord('live-anchor', 0, { kind: 'point', point: { x: 0, y: 0 } }),
        kind: 'annotation',
      },
      palette: [],
      resolveAnchor,
      onCreate: () => 'dismissed',
      onUpdate: () => true,
      onDelete: () => true,
      onClose: () => undefined,
    });
    resolveAnchor.mockClear();
    anchor = new DOMRect(220, 180, 30, 12);

    createdViewport.emit({ type: 'geometry-change', reason: 'scale' });
    createdViewport.emit({ type: 'geometry-change', reason: 'layout' });
    createdViewport.emit({ type: 'geometry-change', reason: 'refit' });
    await waitForAnimationFrame();

    expect(resolveAnchor).toHaveBeenCalledOnce();
    expect(shell.created.annotationEditorOpen).toBe(true);
    expect(
      shell.created.root.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.style.left,
    ).toBe('220px');
    createdViewport.emit({ type: 'annotation-select', nativeId: null });
    expect(shell.created.annotationEditorOpen).toBe(false);
    await controller.close();
  });

  it('navigates on every card activation, including visible targets, but keeps position for editing', async () => {
    const [pdf] = files('Books/Visible.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const created = interactiveViewport();
    const resolveAnnotationAnchor = vi.fn(() => new DOMRect(100, 200, 120, 10));
    Object.assign(created.interaction, { resolveAnnotationAnchor });
    const opened = session(pdf.path, created);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, opened).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    vi.spyOn(shell.created.documentHost, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 100, 600, 400),
    );
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    created.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'visible',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 50, y: 100, width: 60, height: 5 }],
          selectedText: 'Visible text',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    const card = shell.created.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="visible"]',
    );
    if (card === null) throw new Error('Expected a visible card');
    const indicateLocation = vi.fn();
    Object.assign(created.value, { indicateLocation });
    const old = annotationRecord('previous', 0, { kind: 'point', point: { x: 1, y: 2 } });
    created.emitAnnotationFocus({
      annotations: [old],
      editable: true,
      position: { x: 20, y: 200 },
    });
    expect(shell.created.annotationEditorOpen).toBe(true);
    card.click();
    expect(shell.created.annotationEditorOpen).toBe(false);
    expect(indicateLocation).not.toHaveBeenCalled();
    await Promise.resolve();
    openAnnotationContext(card);
    await vi.waitFor(() => {
      expect(created.focusAnnotation).toHaveBeenCalledOnce();
    });
    expect(created.goTo).toHaveBeenCalledOnce();
    card.click();
    expect(created.goTo).toHaveBeenCalledTimes(2);
    resolveAnnotationAnchor.mockReturnValue(new DOMRect(100, 495, 120, 10));
    card.click();
    expect(created.goTo).toHaveBeenCalledTimes(3);
    await waitForAnimationFrame();
    expect(indicateLocation).not.toHaveBeenCalled();
    const search = deferred<undefined>();
    created.selectSearchHit.mockImplementationOnce(() => search.promise);
    controller.searchDocument();
    const input = shell.created.sidebar?.searchPanel?.input;
    if (input === undefined) throw new Error('Expected search');
    input.value = 'text';
    input.dispatchEvent(new Event('input'));
    const hit = { id: 'hit', pageIndex: 2, matchIndex: 0, preview: 'text', previewMatches: [] };
    created.emit({
      type: 'search-results',
      results: { query: 'text', hits: [hit], complete: true },
    });
    shell.created.root.querySelector<HTMLButtonElement>('[data-search-result]')?.click();
    expect(created.selectSearchHit).toHaveBeenCalledOnce();
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    resolveAnnotationAnchor.mockReturnValue(new DOMRect(100, 200, 120, 10));
    openAnnotationContext(card);
    search.resolve(undefined);
    expect(created.goTo).toHaveBeenCalledTimes(4);
    await controller.close();
  });

  it('uses the fresh post-navigation sidebar anchor for one writable annotation editor', async () => {
    const [pdf] = files('Books/Fresh-sidebar-anchor.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const navigation = deferred<undefined>();
    const createdViewport = interactiveViewport();
    createdViewport.goTo.mockImplementationOnce(async () => navigation.promise);
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, { listAnnotations: async () => extraction.promise });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'fresh-sidebar-anchor',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 20, y: 49, width: 100, height: 12 }],
          selectedText: 'Fresh anchor',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    const card = shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="fresh-sidebar-anchor"]',
    );
    if (card === null || card === undefined) throw new Error('Expected an annotation card.');
    let rect = DOMRect.fromRect({ height: 40, width: 240, x: 10, y: 20 });
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => rect);

    openAnnotationContext(card);
    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledOnce();
    });
    rect = DOMRect.fromRect({ height: 52, width: 312, x: 72, y: 236 });
    navigation.resolve(undefined);

    await vi.waitFor(() => {
      expect(createdViewport.focusAnnotation).toHaveBeenCalledOnce();
    });
    expect(createdViewport.focusAnnotation.mock.lastCall?.[1]).toMatchObject({
      clientPosition: { x: 72, y: 288 },
      kind: 'sidebar',
      rowId: card.dataset['annotationRowId'],
    });
    await Promise.resolve();
    const failure = new Error('Native focus failed');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createdViewport.focusAnnotation.mockRejectedValueOnce(failure);
    openAnnotationContext(card);
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to edit PDF annotation', {
        action: 'open PDF annotation',
        annotation: 'fresh-sidebar-anchor',
        path: pdf.path,
        cause: failure,
      });
    });
    await Promise.resolve();
    createdViewport.focusAnnotation.mockRejectedValueOnce(failure);
    openAnnotationContext(card);
    await vi.waitFor(() => {
      expect(createdViewport.focusAnnotation).toHaveBeenCalledTimes(3);
    });
    await Promise.resolve();
    createdViewport.focusAnnotation.mockRejectedValueOnce(
      new DOMException('Native focus cancelled', 'AbortError'),
    );
    openAnnotationContext(card);
    await vi.waitFor(() => {
      expect(createdViewport.focusAnnotation).toHaveBeenCalledTimes(4);
    });
    await Promise.resolve();
    createdViewport.focusAnnotation.mockImplementationOnce(
      (_id, source) =>
        new Promise((_, reject) => {
          source.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('Native focus cancelled', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    openAnnotationContext(card);
    await vi.waitFor(() => {
      expect(createdViewport.focusAnnotation).toHaveBeenCalledTimes(5);
    });
    const signal = createdViewport.focusAnnotation.mock.lastCall?.[1].signal;
    controller.searchDocument();
    expect(signal?.aborted).toBe(true);
    extraction.resolve();
    await controller.close();
  });

  it('preserves verified editability across an omitted mounted patch but honors explicit false', async () => {
    const [pdf] = files('Books/Persisted-capability.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const available = { available: true } as const;
    const verified: DocumentAnnotation = {
      ...annotationRecord('verified-highlight', 0, {
        kind: 'rectangle',
        rectangle: { height: 12, width: 100, x: 10, y: 20 },
      }),
      capabilities: {
        color: available,
        comment: available,
        conversions: { highlight: available, underline: available },
        deletion: available,
        geometry: available,
        metadata: available,
      },
    };
    Object.assign(createdSession.value, {
      listAnnotations: async (
        _signal: AbortSignal,
        onBatch: (batch: readonly DocumentAnnotation[]) => void,
      ) => {
        onBatch([verified]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        createdViewport.setAnnotationProjection.mock.calls.some(
          ([entries]) => entries[0]?.annotation.capabilities.color.available === true,
        ),
      ).toBe(true);
    });

    createdViewport.emit({
      type: 'annotation-snapshot',
      annotations: [
        {
          nativeId: 'verified-highlight',
          links: [],
          pageIndex: 0,
          rects: [{ height: 12, width: 100, x: 10, y: 20 }],
          type: 'highlight',
          tags: [],
        },
      ],
    });
    await waitForAnimationFrame();
    const omittedProjection = createdViewport.setAnnotationProjection.mock.lastCall?.[0];
    expect(omittedProjection?.[0]?.stableId).toBe('verified-highlight');
    expect(omittedProjection?.[0]?.annotation.capabilities.color.available).toBe(true);

    createdViewport.emit({
      type: 'annotation-snapshot',
      annotations: [
        {
          nativeId: 'verified-highlight',
          links: [],
          pageIndex: 0,
          rects: [{ height: 12, width: 100, x: 10, y: 20 }],
          type: 'highlight',
          tags: [],
          writable: false,
        },
      ],
    });
    await waitForAnimationFrame();
    const lockedProjection = createdViewport.setAnnotationProjection.mock.lastCall?.[0];
    expect(lockedProjection?.[0]?.stableId).toBe('verified-highlight');
    expect(lockedProjection?.[0]?.annotation.capabilities.color.available).toBe(false);
  });

  it('resolves only the current verified projected annotation for native materialization', async () => {
    const [pdf] = files('Books/Resolver-lifecycle.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const verified = {
      ...annotationRecord('resolver-highlight', 0, {
        kind: 'rectangle',
        rectangle: { height: 12, width: 100, x: 10, y: 20 },
      }),
      capabilities: {
        color: { available: true as const },
        comment: { available: true as const },
        conversions: {
          highlight: { available: true as const },
          underline: { available: true as const },
        },
        deletion: { available: true as const },
        geometry: { available: true as const },
        metadata: { available: true as const },
      },
    } satisfies DocumentAnnotation;
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write', 'existing-annotations']),
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([verified]);
      },
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
    );
    await controller.open(pdf, createDiv());
    const resolver = createdViewport.setAnnotationResolver.mock.calls[0]?.[0];
    if (resolver == null) throw new Error('Expected native annotation resolver.');

    await expect(
      resolver('resolver-highlight', new AbortController().signal),
    ).resolves.toMatchObject({
      identity: { id: 'resolver-highlight', kind: 'stable' },
      selectedText: 'resolver-highlight',
    });
    await expect(resolver('   ', new AbortController().signal)).resolves.toBeNull();
    const aborted = new AbortController();
    aborted.abort(new DOMException('Native editor changed.', 'AbortError'));
    await expect(resolver('resolver-highlight', aborted.signal)).resolves.toBeNull();

    await controller.close();
    await expect(resolver('resolver-highlight', new AbortController().signal)).resolves.toBeNull();
  });

  it('cancels stale far-page annotation readiness and opens only the latest exact target', async () => {
    const [pdf] = files('Books/Far-page-annotations.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport(100);
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, { listAnnotations: async () => extraction.promise });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const firstNavigation = deferred<void>();
    const secondNavigation = deferred<void>();
    createdViewport.goTo
      .mockImplementationOnce(async () => {
        await firstNavigation.promise;
        return undefined;
      })
      .mockImplementationOnce(async () => {
        await secondNavigation.promise;
        return undefined;
      });
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    for (const [nativeId, pageIndex] of [
      ['far-first', 70],
      ['far-second', 80],
    ] as const) {
      createdViewport.emit({
        type: 'annotation-change',
        change: {
          operation: 'upsert',
          annotation: {
            nativeId,
            pageIndex,
            type: 'highlight',
            rects: [{ x: 10, y: 20, width: 40, height: 8 }],
            selectedText: nativeId,
            color: '#ffd400',
            comment: nativeId,
            tags: [],
            links: [],
            writable: nativeId === 'far-first',
          },
        },
      });
    }
    await waitForAnimationFrame();
    let firstSignal: AbortSignal | undefined;
    createdViewport.focusAnnotation.mockImplementation(async (nativeId, source) => {
      if (nativeId === 'far-first') {
        firstSignal = source.signal;
        return new Promise<'cancelled'>((resolve) => {
          source.signal?.addEventListener(
            'abort',
            () => {
              resolve('cancelled');
            },
            { once: true },
          );
        });
      }
      createdViewport.emitAnnotationFocus({
        annotations: [
          {
            ...annotationRecord('far-second', 80, { kind: 'point', point: { x: 10, y: 20 } }),
            comment: 'Latest exact target',
          },
        ],
        editable: false,
        position: { x: 10, y: 28 },
      });
      return 'readonly';
    });
    const cards = shell.created.sidebar?.annotationsPanel?.root;
    const farFirst = cards?.querySelector<HTMLButtonElement>('[data-annotation-id="far-first"]');
    if (farFirst !== null && farFirst !== undefined) openAnnotationContext(farFirst);
    firstNavigation.resolve();
    await vi.waitFor(() => {
      const call = createdViewport.focusAnnotation.mock.lastCall;
      expect(call?.[0]).toBe('far-first');
      expect(call?.[1].kind).toBe('sidebar');
      expect(call?.[1].signal).toBeInstanceOf(AbortSignal);
    });

    const farSecond = cards?.querySelector<HTMLButtonElement>('[data-annotation-id="far-second"]');
    if (farSecond !== null && farSecond !== undefined) openAnnotationContext(farSecond);
    expect(firstSignal?.aborted).toBe(true);
    secondNavigation.resolve();

    await vi.waitFor(() => {
      const call = createdViewport.focusAnnotation.mock.lastCall;
      expect(call?.[0]).toBe('far-second');
      expect(call?.[1].kind).toBe('sidebar');
      expect(call?.[1].signal).toBeInstanceOf(AbortSignal);
      expect(
        shell.created.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')
          ?.value,
      ).toBe('Latest exact target');
    });
    expect(createdViewport.focusAnnotation).toHaveBeenCalledTimes(2);
    extraction.resolve();
  });

  it('projects a native annotation event on the next frame without remounting the viewport', async () => {
    const [pdf] = files('Books/Immediate-annotation.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const extraction = deferred<void>();
    Object.assign(createdSession.value, {
      listAnnotations: async () => extraction.promise,
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'native-immediate',
          provisionalId: 'selection-immediate',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          selectedText: 'Immediate annotation',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();

    expect({
      visibleIds: shell.created.sidebar?.annotationsPanel?.visibleIds(),
      viewportMounts: createdViewport.mount.mock.calls.length,
    }).toEqual({ visibleIds: ['native-immediate'], viewportMounts: 1 });
    extraction.resolve();
  });

  it('accepts one ordinary extraction and replays a newer live edit', async () => {
    const [pdf] = files('Books/Stale-edit-race.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const staleGate = deferred<void>();
    const staleReturned = deferred<void>();
    const stale = {
      ...annotationRecord('same-native-id', 0, {
        kind: 'rectangle',
        rectangle: { x: 10, y: 20, width: 30, height: 8 },
      }),
      comment: 'Stale verified comment',
    };
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      await staleGate.promise;
      sink([stale]);
      staleReturned.resolve();
    });
    let pendingRevision = 0;
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      committedRevision: 0,
      get pendingRevision() {
        return pendingRevision;
      },
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      listAnnotations,
      createNativeEditableSession: () => source,
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledOnce();
    });
    pendingRevision = 1;
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'same-native-id',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          selectedText: 'same-native-id',
          color: '#ffd400',
          comment: 'New live comment',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });

    staleGate.resolve();
    await staleReturned.promise;
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['same-native-id']);
    });
    expect(listAnnotations).toHaveBeenCalledOnce();
    expect(shell.created.sidebar?.annotationsPanel?.root.textContent).toContain('New live comment');
  });

  it('resolves a deep link from one captured-revision extraction during render churn', async () => {
    const [pdf] = files('Books/Deep-link-render-churn.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const extractionGate = deferred<void>();
    const verified = annotationRecord('verified-target', 0, {
      kind: 'point',
      point: { x: 4, y: 5 },
    });
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      await extractionGate.promise;
      sink([verified]);
    });
    let committedRevision = 0;
    let pendingRevision = 0;
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      get committedRevision() {
        return committedRevision;
      },
      get pendingRevision() {
        return pendingRevision;
      },
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      listAnnotations,
      createNativeEditableSession: () => source,
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(pdf, createDiv());

    const navigation = controller.resolveAnnotationLink({
      id: 'verified-target',
      page: 1,
    });
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledOnce();
    });
    pendingRevision = 1;
    for (let index = 0; index < 20; index += 1) {
      createdViewport.emit({
        type: 'annotation-snapshot',
        annotations: [
          {
            nativeId: 'live-id',
            pageIndex: 0,
            type: 'highlight',
            rects: [{ x: 20, y: 30, width: 40, height: 8 }],
            selectedText: 'Live row',
            color: index % 2 === 0 ? '#ff6666' : '#2f80ed',
            comment: index === 19 ? 'Final live comment' : `Render ${String(index)}`,
            tags: [],
            links: [],
            writable: index % 2 === 0,
          },
        ],
      });
      controller.refreshReadingSettings();
    }
    await waitForAnimationFrame();
    committedRevision = 1;
    extractionGate.resolve();
    await navigation;
    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    expect(listAnnotations).toHaveBeenCalledOnce();
    expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([
      'verified-target',
      'live-id',
    ]);
    expect(shell.created.sidebar?.annotationsPanel?.root.textContent).toContain(
      'Final live comment',
    );
    expect(createdViewport.goTo).toHaveBeenCalledWith({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 4,
      y: 5,
    });
  });

  it('does not let a theme refresh starve extraction during a pending mutation', async () => {
    const [pdf] = files('Books/Revision-aware-create.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const active = session(pdf.path, createdViewport);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([]);
      },
    });
    const extractionGate = deferred<void>();
    const reopened = session(pdf.path);
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await extractionGate.promise;
        sink([]);
      },
    });
    let pendingRevision = 1;
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      committedRevision: 0,
      get pendingRevision() {
        return pendingRevision;
      },
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    const adapter = adapterFor(pdf.path, active);
    adapter.open.mockResolvedValueOnce(active.value).mockResolvedValueOnce(reopened.value);
    let broadcast: VerifiedReloadListener | undefined;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'set-profile', profile: 'custom' });
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    if (broadcast === undefined) throw new Error('Expected save listener.');

    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(2);
    });
    pendingRevision = 2;
    const rowMatrix: Array<{
      event: string;
      rows: ReturnType<typeof projectedAnnotationMatrix>;
    }> = [];
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'created-at-revision-2',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 1, y: 2, width: 3, height: 4 }],
          selectedText: 'Created while extracting',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    rowMatrix.push({
      event: 'revision-2 upsert',
      rows: projectedAnnotationMatrix(controller),
    });
    createdViewport.setReadingColors.mockImplementationOnce(() => {
      createdViewport.emit({
        type: 'annotation-snapshot',
        annotations: [
          {
            nativeId: 'created-at-revision-2',
            pageIndex: 0,
            type: 'highlight',
            rects: [{ x: 1, y: 2, width: 3, height: 4 }],
            selectedText: 'Created while extracting',
            color: '#ffd400',
            comment: '',
            tags: [],
            links: [],
            writable: false,
          },
        ],
      });
    });
    controller.refreshReadingSettings();
    await waitForAnimationFrame();
    rowMatrix.push({
      event: 'theme snapshot',
      rows: projectedAnnotationMatrix(controller),
    });
    extractionGate.resolve();

    await vi.waitFor(() => {
      expect(reopened.close).toHaveBeenCalledOnce();
    });
    await Promise.resolve();
    rowMatrix.push({
      event: 'revision-1 extraction',
      rows: projectedAnnotationMatrix(controller),
    });
    expect({
      opens: adapter.open.mock.calls.length,
      rowMatrix,
      visibleIds: shell.created.sidebar?.annotationsPanel?.visibleIds(),
    }).toEqual({
      opens: 2,
      rowMatrix: [
        {
          event: 'revision-2 upsert',
          rows: [
            {
              color: '#ffd400',
              comment: '',
              key: 'annotation-row-0',
              nativeId: 'created-at-revision-2',
              provisionalId: undefined,
              writable: true,
            },
          ],
        },
        {
          event: 'theme snapshot',
          rows: [
            {
              color: '#ffd400',
              comment: '',
              key: 'annotation-row-0',
              nativeId: 'created-at-revision-2',
              provisionalId: undefined,
              writable: false,
            },
          ],
        },
        {
          event: 'revision-1 extraction',
          rows: [
            {
              color: '#ffd400',
              comment: '',
              key: 'annotation-row-0',
              nativeId: 'created-at-revision-2',
              provisionalId: undefined,
              writable: false,
            },
          ],
        },
      ],
      visibleIds: ['created-at-revision-2'],
    });
  });

  it('does not resurrect an unseen annotation removed during verified extraction', async () => {
    const [pdf] = files('Books/Stale-delete-race.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const staleGate = deferred<void>();
    const stale = annotationRecord('deleted-native-id', 0, {
      kind: 'rectangle',
      rectangle: { x: 10, y: 20, width: 30, height: 8 },
    });
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      await staleGate.promise;
      sink([stale]);
    });
    let pendingRevision = 0;
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      committedRevision: 0,
      get pendingRevision() {
        return pendingRevision;
      },
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      listAnnotations,
      createNativeEditableSession: () => source,
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledOnce();
    });

    pendingRevision = 1;
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'deleted-native-id' },
    });
    staleGate.resolve();

    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    expect(listAnnotations).toHaveBeenCalledOnce();
  });

  it('does not resurrect an explicit user deletion from a stale mounted snapshot', async () => {
    const [pdf] = files('Books/Stale-mounted-delete-race.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    const snapshot = {
      nativeId: 'deleted-native-id',
      runtimeId: 'deleted-runtime-id',
      provisionalId: 'deleted-selection-id',
      pageIndex: 0,
      type: 'highlight' as const,
      rects: [{ x: 10, y: 20, width: 30, height: 8 }],
      selectedText: 'Delete me',
      color: '#ffd400',
      comment: '',
      tags: [],
      links: [],
      writable: true,
    };
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'upsert', annotation: snapshot },
    });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['deleted-native-id']);
    });
    const annotation = annotationRecord('deleted-native-id', 0, {
      kind: 'rectangle',
      rectangle: { x: 10, y: 20, width: 30, height: 8 },
    });
    createdViewport.emitAnnotationFocus({
      annotations: [annotation],
      editable: true,
      position: { x: 20, y: 32 },
    });
    createdViewport.deleteAnnotations.mockImplementationOnce(() => {
      createdViewport.emit({
        type: 'annotation-change',
        change: {
          operation: 'remove',
          nativeId: 'deleted-runtime-id',
          provisionalId: 'deleted-selection-id',
        },
      });
      return true;
    });
    const remove = shell.created.root.querySelector<HTMLButtonElement>(
      '[data-action="delete-annotation"]',
    );
    if (remove === null) throw new Error('Expected annotation delete action.');

    remove.click();
    expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    createdViewport.emit({ type: 'annotation-snapshot', annotations: [snapshot] });

    await waitForAnimationFrame();
    expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    await controller.close();
  });

  it('applies one indexed projection batch and renders once for a viewport burst', async () => {
    const [pdf] = files('Books/Projection-burst.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    const applyBatch = vi.spyOn(AnnotationProjection.prototype, 'applyViewportBatch');
    const render = vi.spyOn(
      controller as unknown as { renderAnnotationProjection(shell: ReaderShell): void },
      'renderAnnotationProjection',
    );
    for (let index = 0; index < 50; index += 1) {
      createdViewport.emit({
        type: 'annotation-change',
        change: {
          operation: 'upsert',
          annotation: {
            nativeId: `burst-${String(index)}`,
            pageIndex: 0,
            type: 'highlight',
            rects: [{ x: index, y: 20, width: 30, height: 8 }],
            tags: [],
            links: [],
            writable: true,
          },
        },
      });
    }
    createdViewport.emit({
      type: 'annotation-snapshot',
      annotations: Array.from({ length: 50 }, (_, index) => ({
        nativeId: `burst-${String(index)}`,
        pageIndex: 0,
        type: 'highlight' as const,
        rects: [{ x: index, y: 20, width: 30, height: 8 }],
        tags: [],
        links: [],
        writable: true,
      })),
    });

    expect(applyBatch).not.toHaveBeenCalled();
    await waitForAnimationFrame();

    expect(applyBatch).toHaveBeenCalledOnce();
    expect(applyBatch.mock.calls[0]?.[0]).toHaveLength(51);
    expect(render).toHaveBeenCalledOnce();
    expect(projectedAnnotationMatrix(controller)).toHaveLength(50);
    await controller.close();
  });

  it('keeps a synchronous user update over a conflicting queued viewport removal', async () => {
    const [pdf] = files('Books/Queued-remove-after-update.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'updated-row',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          comment: 'Before',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'updated-row' },
    });
    createdViewport.emit({
      type: 'annotation-snapshot',
      annotations: [
        {
          nativeId: 'updated-row',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          comment: 'Stale snapshot',
          tags: [],
          links: [],
          writable: true,
        },
        {
          nativeId: 'unrelated-row',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 40, y: 20, width: 30, height: 8 }],
          comment: 'Unrelated snapshot',
          tags: [],
          links: [],
          writable: true,
        },
      ],
    });
    const mutate = controller as unknown as {
      projectAnnotationUpdate(
        viewport: DocumentViewport,
        shell: ReaderShell,
        update: { readonly annotations: readonly DocumentAnnotation[]; readonly comment: string },
      ): void;
    };
    mutate.projectAnnotationUpdate(createdViewport.value, shell.created, {
      annotations: [
        annotationRecord('updated-row', 0, {
          kind: 'rectangle',
          rectangle: { x: 10, y: 20, width: 30, height: 8 },
        }),
      ],
      comment: 'After',
    });

    await waitForAnimationFrame();
    expect(projectedAnnotationMatrix(controller)).toMatchObject([
      { comment: 'After', nativeId: 'updated-row' },
      { comment: 'Unrelated snapshot', nativeId: 'unrelated-row' },
    ]);
    await controller.close();
  });

  it('keeps a synchronous selection creation over a conflicting queued viewport removal', async () => {
    const [pdf] = files('Books/Queued-remove-after-create.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'selection-create' },
    });
    const mutate = controller as unknown as {
      projectSelectionCreation(
        viewport: DocumentViewport,
        shell: ReaderShell,
        creation: {
          readonly color: string;
          readonly comment: string;
          readonly selection: TextSelection;
        },
      ): void;
    };
    mutate.projectSelectionCreation(createdViewport.value, shell.created, {
      color: '#ffd400',
      comment: 'Created synchronously',
      selection: pdfSelection('selection-create'),
    });

    await waitForAnimationFrame();
    expect(projectedAnnotationMatrix(controller)).toMatchObject([
      {
        comment: 'Created synchronously',
        nativeId: 'selection-create',
        provisionalId: 'selection-create',
      },
    ]);
    await controller.close();
  });

  it('fences queued stale snapshots before authoritative verification releases a tombstone', async () => {
    const [pdf] = files('Books/Verified-delete-before-frame.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    const snapshot = {
      nativeId: 'verified-delete',
      pageIndex: 0,
      type: 'highlight' as const,
      rects: [{ x: 10, y: 20, width: 30, height: 8 }],
      tags: [],
      links: [],
      writable: true,
    };
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'upsert', annotation: snapshot },
    });
    await waitForAnimationFrame();
    const mutate = controller as unknown as {
      acceptVerifiedAnnotations(
        annotations: readonly DocumentAnnotation[],
        shell: ReaderShell,
        confirmedRevision: number,
      ): readonly DocumentAnnotation[];
      projectAnnotationDelete(
        viewport: DocumentViewport,
        shell: ReaderShell,
        annotations: readonly DocumentAnnotation[],
      ): void;
    };
    mutate.projectAnnotationDelete(createdViewport.value, shell.created, [
      annotationRecord('verified-delete', 0, {
        kind: 'rectangle',
        rectangle: { x: 10, y: 20, width: 30, height: 8 },
      }),
    ]);
    createdViewport.emit({ type: 'annotation-snapshot', annotations: [snapshot] });

    mutate.acceptVerifiedAnnotations([], shell.created, 0);
    await waitForAnimationFrame();

    expect(projectedAnnotationMatrix(controller)).toEqual([]);
    await controller.close();
  });

  it('partially fences a newer mixed snapshot when verification confirms one deletion', async () => {
    const [pdf] = files('Books/Verified-mixed-delete-before-frame.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    let pendingRevision = 0;
    Object.assign(createdSession.value, {
      createNativeEditableSession: () => ({
        baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
        committedRevision: 0,
        get pendingRevision() {
          return pendingRevision;
        },
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      }),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(pdf, createDiv());
    const snapshotA = {
      nativeId: 'deleted-at-one',
      pageIndex: 0,
      type: 'highlight' as const,
      rects: [{ x: 10, y: 20, width: 30, height: 8 }],
      comment: 'Stale A',
      tags: [],
      links: [],
      writable: true,
    };
    const snapshotB = {
      nativeId: 'current-at-two',
      pageIndex: 0,
      type: 'highlight' as const,
      rects: [{ x: 50, y: 20, width: 30, height: 8 }],
      comment: 'Current B',
      tags: [],
      links: [],
      writable: true,
    };
    createdViewport.emit({
      type: 'annotation-snapshot',
      annotations: [snapshotA, { ...snapshotB, comment: 'Initial B' }],
    });
    await waitForAnimationFrame();
    const mutate = controller as unknown as {
      acceptVerifiedAnnotations(
        annotations: readonly DocumentAnnotation[],
        shell: ReaderShell,
        confirmedRevision: number,
      ): readonly DocumentAnnotation[];
      projectAnnotationDelete(
        viewport: DocumentViewport,
        shell: ReaderShell,
        annotations: readonly DocumentAnnotation[],
      ): void;
    };
    pendingRevision = 1;
    mutate.projectAnnotationDelete(createdViewport.value, shell.created, [
      annotationRecord('deleted-at-one', 0, {
        kind: 'rectangle',
        rectangle: { x: 10, y: 20, width: 30, height: 8 },
      }),
    ]);
    pendingRevision = 2;
    createdViewport.emit({
      type: 'annotation-snapshot',
      annotations: [snapshotA, snapshotB],
    });
    const verifiedB = {
      ...annotationRecord('current-at-two', 0, {
        kind: 'rectangle',
        rectangle: { x: 50, y: 20, width: 30, height: 8 },
      }),
      comment: 'Verified B',
    };

    mutate.acceptVerifiedAnnotations([verifiedB], shell.created, 1);
    await waitForAnimationFrame();

    expect(projectedAnnotationMatrix(controller)).toMatchObject([
      { comment: 'Current B', nativeId: 'current-at-two' },
    ]);
    await controller.close();
  });

  it('retains the observed revision for every queued viewport event', async () => {
    const [pdf] = files('Books/Mixed-projection-revisions.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    let pendingRevision = 1;
    Object.assign(createdSession.value, {
      createNativeEditableSession: () => ({
        baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
        committedRevision: 0,
        get pendingRevision() {
          return pendingRevision;
        },
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      }),
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      undefined,
      undefined,
      { saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(pdf, createDiv());
    const applyBatch = vi.spyOn(AnnotationProjection.prototype, 'applyViewportBatch');
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'revision-one' },
    });
    pendingRevision = 2;
    createdViewport.emit({
      type: 'annotation-change',
      change: { operation: 'remove', nativeId: 'revision-two' },
    });

    await waitForAnimationFrame();

    expect(applyBatch.mock.calls[0]?.[0].map((observation) => observation.revision)).toEqual([
      1, 2,
    ]);
    await controller.close();
  });

  it('cancels a pending viewport projection batch when the reader closes', async () => {
    const [pdf] = files('Books/Cancelled-projection-burst.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frames.push(callback);
        return 731;
      });
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    const applyBatch = vi.spyOn(AnnotationProjection.prototype, 'applyViewportBatch');

    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'cancelled-row',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          tags: [],
          links: [],
        },
      },
    });
    expect(requestFrame).toHaveBeenCalledOnce();

    await controller.close();
    expect(cancelFrame).toHaveBeenCalledWith(731);
    frames[0]?.(0);
    expect(applyBatch).not.toHaveBeenCalled();
  });

  it('cancels a pending viewport projection batch when a new session replaces it', async () => {
    const [firstPdf, secondPdf] = files(
      'Books/Replaced-projection-burst.pdf',
      'Books/Replacement-session.pdf',
    );
    if (firstPdf === undefined || secondPdf === undefined)
      throw new Error('Expected both PDF fixtures.');
    const firstViewport = viewport();
    const secondViewport = viewport();
    const firstSession = session(firstPdf.path, firstViewport);
    const secondSession = session(secondPdf.path, secondViewport);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([
        adapterFor(firstPdf.path, firstSession).value,
        adapterFor(secondPdf.path, secondSession).value,
      ]),
    );
    await controller.open(firstPdf, createDiv());
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return 913;
    });
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    const applyBatch = vi.spyOn(AnnotationProjection.prototype, 'applyViewportBatch');
    firstViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'stale-session-row',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          tags: [],
          links: [],
        },
      },
    });

    await controller.open(secondPdf, createDiv());
    expect(cancelFrame).toHaveBeenCalledWith(913);
    frames[0]?.(0);
    expect(applyBatch).not.toHaveBeenCalled();
    expect(projectedAnnotationMatrix(controller)).toEqual([]);
    await controller.close();
  });

  it('carries projection row identity through controller provisional reconciliation', async () => {
    const [pdf] = files('Books/Controller-row-identity.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    const extractionGate = deferred<void>();
    const geometry = {
      kind: 'rectangle' as const,
      rectangle: { x: 10, y: 20, width: 30, height: 8 },
    };
    const verified = {
      ...annotationRecord('stable-native-id', 0, geometry),
      color: '#ffd400',
      selectedText: 'Projected quote',
    };
    Object.assign(createdSession.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await extractionGate.promise;
        sink([verified]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const host = createDiv();
    host.doc.body.append(host);
    await controller.open(pdf, host);
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'pdfjs_internal_editor_0',
          provisionalId: 'selection-token',
          pageIndex: 0,
          type: 'highlight',
          rects: [geometry.rectangle],
          selectedText: 'Projected quote',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    await waitForAnimationFrame();
    const resolver = createdViewport.setAnnotationResolver.mock.calls[0]?.[0];
    if (resolver == null) throw new Error('Expected native annotation resolver.');
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    const panel = shell.created.sidebar?.annotationsPanel;
    if (panel === undefined) throw new Error('Expected annotation panel.');
    const before = panel.root.querySelector<HTMLElement>('.abyss-annotation-card');
    if (!panel.selectAnnotation('pdfjs_internal_editor_0', true))
      throw new Error('Expected provisional annotation selection.');
    const scrollHost = panel.root.querySelector<HTMLElement>('[data-annotation-scroll-host]');
    if (scrollHost === null) throw new Error('Expected annotation scroll host.');
    scrollHost.scrollTop = 137;
    const rowId = before?.dataset['annotationRowId'];

    extractionGate.resolve();
    await vi.waitFor(() => {
      expect(panel.visibleIds()).toEqual(['stable-native-id']);
    });

    expect({
      focusedRowId: host.doc.activeElement?.getAttribute('data-annotation-row-id'),
      rowId:
        panel.root.querySelector<HTMLElement>('.abyss-annotation-card')?.dataset['annotationRowId'],
      scrollTop: scrollHost.scrollTop,
    }).toEqual({ focusedRowId: rowId, rowId, scrollTop: 137 });
    expect(createdViewport.setAnnotationProjection.mock.lastCall?.[0]).toMatchObject([
      {
        editorUid: 'pdfjs_internal_editor_0',
        stableId: 'stable-native-id',
      },
    ]);
    await expect(
      resolver('pdfjs_internal_editor_0', new AbortController().signal),
    ).resolves.toMatchObject({ identity: { id: 'stable-native-id', kind: 'stable' } });
    await expect(resolver('selection-token', new AbortController().signal)).resolves.toMatchObject({
      identity: { id: 'stable-native-id', kind: 'stable' },
    });
    await expect(resolver('missing-id', new AbortController().signal)).resolves.toBeNull();
    // The mounted editor can still report its runtime ID after the save was verified.
    createdViewport.emit({ type: 'annotation-select', nativeId: null });
    expect(panel.root.querySelector('[aria-current="true"]')).toBeNull();
    createdViewport.emit({ type: 'annotation-select', nativeId: 'pdfjs_internal_editor_0' });
    expect(
      panel.root.querySelector('[data-annotation-id="stable-native-id"][aria-current="true"]'),
    ).not.toBeNull();
    host.remove();
  });

  it('resolves a canonical PDF id before a colliding historical alias after row reorder', () => {
    const controller = new ReaderController(new DocumentAdapterRegistry([]));
    const projection = Reflect.get(controller, 'annotationProjection') as AnnotationProjection;
    const geometry = {
      kind: 'rectangle' as const,
      rectangle: { height: 8, width: 30, x: 10, y: 20 },
    };
    const first = { ...annotationRecord('29R', 0, geometry), comment: 'First' };
    const second = { ...annotationRecord('30R', 0, geometry), comment: 'Second' };
    projection.reconcile([first, second], 1);
    projection.reconcile(
      [
        {
          ...second,
          identity: { id: asAnnotationId('31R'), kind: 'stable' as const },
        },
        {
          ...first,
          identity: { id: asAnnotationId('30R'), kind: 'stable' as const },
        },
      ],
      2,
    );
    const resolver = Reflect.get(controller, 'projectedAnnotationForStableId') as (
      id: string,
    ) => DocumentAnnotation | null;

    expect(Reflect.apply(resolver, controller, ['30R'])).toMatchObject({ comment: 'First' });
  });

  it('omits the tab and refuses navigation when annotation listing is unsupported', async () => {
    const [pdf] = files('Books/No-annotation-listing.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, { capabilities: new Set(['existing-annotations']) });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());

    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    expect(controller.supportsTab('annotations')).toBe(false);
    expect(shell.created.sidebar).toBeNull();
    await controller.close();
  });

  it('ignores a delayed annotation link superseded by a page turn', async () => {
    const [pdf] = files('Books/LateLink.pdf');
    if (pdf === undefined) throw new Error('Missing fixture');
    const vp = viewport();
    const source = session(pdf.path, vp);
    const gate = deferred<void>();
    Object.assign(source.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await gate.promise;
        sink([annotationRecord('slow', 0, { kind: 'point', point: { x: 1, y: 2 } })]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, source).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    const link = controller.resolveAnnotationLink({
      id: 'slow',
      page: 1,
    });
    shell.send({ type: 'next-page' });
    gate.resolve();
    await expect(link).resolves.toBe(false);
    expect(vp.goTo).toHaveBeenCalledOnce();
    expect(shell.created.sidebar).toBeNull();
    await controller.close();
  });

  it('can retry loading annotations after a failed link lookup', async () => {
    const [file] = files('Books/Retry.pdf');
    if (file === undefined) throw new Error('Missing fixture');
    const source = session(file.path);
    const list = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('Read failed'));
    Object.assign(source.value, { listAnnotations: list });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
      shell.createShell,
    );
    await controller.open(file, createDiv());
    await expect(controller.resolveAnnotationLink({ page: 1, id: 'a' })).rejects.toThrow(
      'Read failed',
    );
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(2);
    });
    await controller.close();
  });

  it.each([true, false, undefined])(
    'limits automatic translation to copyable selections (copy=%s)',
    async (canCopyText) => {
      const [file] = files('Books/Selection.pdf');
      if (file === undefined) throw new Error('Missing fixture');
      const view = interactiveViewport();
      const doc = session(file.path, view);
      Object.assign(doc.value, {
        annotationCapabilities: { canCopyText, readOnlyReason: null },
        capabilities: new Set(['annotation-write', 'text-selection']),
      });
      const shell = capturingShellFactory();
      const translate = vi.fn(async () => ({ text: 'Перевод', alternatives: ['вариант'] }));
      const editPreferences = vi.fn(async () => true);
      const settings = { enabled: true, targetLanguage: 'ru' };
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(file.path, doc).value]),
        shell.createShell,
        undefined,
        { translation: { translate, settings: () => settings }, editPreferences },
      );
      await controller.open(file, createDiv());
      shell.send({ type: 'edit-preferences', section: 'translation' });
      expect(editPreferences).toHaveBeenCalledTimes(canCopyText === true ? 1 : 0);
      view.emitSelection(pdfSelection());
      const root = shell.created.root;
      const comment = root.querySelector('textarea');
      expect(comment).not.toBeNull();
      if (canCopyText === true) {
        await vi.waitFor(() => {
          expect(root.querySelector('.abyss-translation')?.textContent).toBe('Переводвариант');
        });
        expect(translate).toHaveBeenCalledExactlyOnceWith(
          'Selected text',
          'ru',
          expect.any(AbortSignal),
        );
        expect(root.querySelector('textarea')).toBe(comment);
        settings.targetLanguage = 'de';
        controller.refreshReadingSettings('translation');
        await vi.waitFor(() => {
          expect(translate).toHaveBeenLastCalledWith(
            'Selected text',
            'de',
            expect.any(AbortSignal),
          );
        });
        settings.enabled = false;
        controller.refreshReadingSettings('translation');
        expect(root.querySelector('.abyss-translation')?.textContent).toBe('');
        view.emitSelection(pdfSelection('second'));
      }
      await new Promise((resolve) => window.setTimeout(resolve, 240));
      expect(translate).toHaveBeenCalledTimes(canCopyText === true ? 2 : 0);
      expect(view.commitSelection).not.toHaveBeenCalled();
      await controller.close();
    },
  );

  it('uses the selection feed without requiring annotation writes, releases it on close', async () => {
    const [file] = files('Books/Read.epub');
    if (file === undefined) throw new Error('Missing fixture');
    const view = viewport();
    const doc = session(file.path, view);
    Object.assign(doc.value, {
      annotationCapabilities: { canCopyText: true, readOnlyReason: { message: 'Read only' } },
      capabilities: new Set(['text-selection']),
    });
    const listeners = new Set<(s: TextSelection | null) => void>();
    const retain = vi.fn(() => true);
    const release = vi.fn(() => true);
    const emit = (selection: TextSelection | null) => {
      listeners.forEach((listener) => {
        listener(selection);
      });
    };
    Object.assign(view.value, {
      selectionObserver: {
        retain,
        release,
        onSelection(listener: (s: TextSelection | null) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const shell = capturingShellFactory();
    const settings = { enabled: true, targetLanguage: 'fr' };
    const translate = vi.fn(async () => ({ text: 'Texte', alternatives: [] }));
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, doc).value]),
      shell.createShell,
      undefined,
      { translation: { translate, settings: () => settings } },
    );
    controller.setTranslationActive(false);
    await controller.open(file, createDiv());
    emit(pdfSelection());
    expect(shell.created.annotationEditorOpen).toBe(false);
    expect(retain).not.toHaveBeenCalled();
    controller.setTranslationActive(true);
    const source = pdfSelection();
    emit(source);
    await vi.waitFor(() => {
      expect(shell.created.root.querySelector('.abyss-translation')?.textContent).toBe('Texte');
    });
    expect(shell.created.root.querySelector('.abyss-annotation-editor-comment:enabled')).toBeNull();
    expect(shell.created.root.querySelector('[data-editor-color]')).toBeNull();
    expect(retain).toHaveBeenCalledExactlyOnceWith(source.token);
    emit(null);
    expect(release).toHaveBeenCalledExactlyOnceWith(source.token);
    expect(shell.created.annotationEditorOpen).toBe(false);
    controller.setTranslationActive(false);
    emit(pdfSelection());
    expect(shell.created.annotationEditorOpen).toBe(false);
    controller.setTranslationActive(true);
    emit(pdfSelection());
    await controller.close();
    expect(listeners.size).toBe(0);
    expect(translate).toHaveBeenCalledTimes(1);
  });

  it('integrates selection-first actions and Quick Highlight without intercepting native drawing tools', async () => {
    const [pdf] = files('Books/Selection-first.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    createdViewport.emitSelection(pdfSelection());
    const comment = shell.created.root.querySelector<HTMLTextAreaElement>(
      '.abyss-annotation-editor-comment',
    );
    if (comment === null) throw new Error('Expected unified selection comment field.');
    comment.value = 'Résumé — #review [[Source]]';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    shell.created.root.querySelector<HTMLButtonElement>('[data-editor-color="#ffd400"]')?.click();
    expect(createdViewport.projectSelectionRects).toHaveBeenCalledWith(pdfSelection());
    expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['selection-token']);
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[data-annotation-comment]')
        ?.textContent,
    ).toBe('Résumé — #review [[Source]]');
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector(
        '.abyss-annotation-card-tags, .abyss-annotation-card-links',
      ),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(createdViewport.commitSelection).toHaveBeenCalledExactlyOnceWith(
        'selection-token',
        { color: '#ffd400', kind: 'comment', seed: 'Résumé — #review [[Source]]' },
        expect.any(AbortSignal),
      );
    });

    shell.send({ color: '#ffd400', tool: 'highlight', type: 'set-annotation-tool' });
    await vi.waitFor(() => {
      expect(createdViewport.setQuickHighlight).toHaveBeenCalledWith({
        color: '#ffd400',
        enabled: true,
      });
    });
    createdViewport.emitSelection(pdfSelection('quick-native'));
    expect(createdViewport.commitSelection).toHaveBeenCalledOnce();

    shell.send({ color: '#ffd400', tool: 'ink', type: 'set-annotation-tool' });
    await vi.waitFor(() => {
      expect(createdViewport.setTool).toHaveBeenCalledWith('ink');
      expect(
        shell.created.annotationToolbar?.root
          .querySelector('[data-annotation-tool="ink"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true');
    });
    controller.refreshReadingSettings();
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="ink"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    createdViewport.emitMode('freetext');
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="freetext"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    createdViewport.emitMode('disabled');
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="select"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      Array.from(
        shell.created.annotationToolbar?.root.querySelectorAll(
          '[data-annotation-tool]:not([data-annotation-tool="select"])',
        ) ?? [],
      ).every((button) => button.getAttribute('aria-pressed') === 'false'),
    ).toBe(true);
    await controller.close();
  });

  it('removes a committed selection projection when its unified editor deletes it', async () => {
    const [pdf] = files('Books/Delete-materialized-selection.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    createdViewport.emitSelection(pdfSelection('deleted-selection'));
    shell.created.root.querySelector<HTMLButtonElement>('[data-editor-color="#ffd400"]')?.click();
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['created-native']);
    });
    const editor = shell.created.root.querySelector<HTMLElement>(
      '[data-annotation-editor-popover]',
    );
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector(
        '[data-annotation-id="created-native"][aria-current="true"]',
      ),
    ).not.toBeNull();
    const remove = editor?.querySelector<HTMLButtonElement>('[data-action="delete-annotation"]');
    if (remove === null || remove === undefined)
      throw new Error('Expected materialized delete action.');

    remove.click();
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    expect(editor?.hidden).toBe(true);

    await controller.close();
  });

  it('retains a selected semantic color and reports a current selection writer failure', async () => {
    const [pdf] = files('Books/Selection-failure.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const cause = new Error('writer rejected annotation');
    createdViewport.commitSelection.mockRejectedValueOnce(cause);
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const state = profileState();
    const palette = [
      { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
      { color: '#5fb236', meaning: 'Definition', name: 'Green' },
    ];
    const profileValue: ReaderProfileState = {
      ...state.value,
      annotations: { palette },
    };
    const shell = capturingShellFactory();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      profileValue,
    );
    await controller.open(pdf, createDiv());

    createdViewport.emitSelection(pdfSelection('writer-failure'));
    shell.created.root.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledWith(
        'Could not create selection annotation. writer rejected annotation',
        undefined,
      );
    });
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to edit PDF annotation', {
      action: 'create selection annotation',
      path: pdf.path,
      token: 'writer-failure',
      cause,
    });

    shell.send({ color: '#5fb236', tool: 'highlight', type: 'set-annotation-tool' });
    await vi.waitFor(() => {
      expect(createdViewport.setQuickHighlight).toHaveBeenLastCalledWith({
        color: '#5fb236',
        enabled: true,
      });
    });
    await controller.close();
  });
  it.each([true, false, undefined])(
    'respects copy permission %s on drag and export',
    async (canCopyText) => {
      const [file] = files('Books/Transfer.pdf');
      if (file === undefined) throw new Error('Missing fixture');
      const source = session(file.path);
      const record = {
        ...annotationRecord('highlight-id', 0, { kind: 'point', point: { x: 1, y: 2 } }),
        selectedText: 'Original quote',
        comment: 'My comment',
      };
      const flow: DocumentAnnotation = {
        ...record,
        identity: { kind: 'stable', id: asAnnotationId('flow') },
        selectedText: null,
        anchor: {
          kind: 'reflowable-text',
          progression: 0.25,
          selector: { exact: 'quote', prefix: 'before', suffix: 'after' },
        },
      };
      Object.assign(source.value, {
        annotationCapabilities: { canCopyText, readOnlyReason: null },
        listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
          sink([record, flow]);
        },
      });
      const run = vi.fn(async () => null);
      const build = vi.fn(() => ({ plain: 'plain', markdown: 'markdown', href: 'href' }));
      const copyAnnotation = vi.fn(async () => undefined);
      const insert = vi.fn();
      const quote = vi.fn(async () => undefined);
      const link = vi.fn(async () => undefined);
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
        shell.createShell,
        undefined,
        {
          annotationExporter: { run },
          annotationTransfer: {
            build,
            copyAnnotation,
            copyAnnotationQuote: quote,
            copyAnnotationLink: link,
            insertAnnotationIntoActiveMarkdown: insert,
          },
        },
      );
      await controller.open(file, createDiv());
      const open = vi.spyOn(shell.created, 'openSidebar');
      shell.send({ type: 'open-sidebar', tab: 'annotations' });
      const card = () => shell.created.root.querySelector('[data-annotation-id="highlight-id"]');
      await vi.waitFor(() => {
        expect(card()).not.toBeNull();
      });
      card()?.dispatchEvent(
        Object.assign(new Event('dragstart', { bubbles: true }), {
          dataTransfer: { setData: vi.fn() },
        }),
      );
      const callback = open.mock.calls[0]?.[1].onAnnotationCopy;
      callback?.(record, 'annotation');
      callback?.(record, 'insert');
      callback?.(record, 'quote');
      callback?.(record, 'link');
      expect(quote).toHaveBeenCalledTimes(canCopyText === true ? 1 : 0);
      expect(link).toHaveBeenCalledOnce();
      shell.send({ type: 'export-annotations' });
      await vi.waitFor(() => {
        expect(run).toHaveBeenCalledOnce();
      });
      const outgoing = { ...record, selectedText: canCopyText === true ? 'Original quote' : null };
      expect.soft(build).toHaveBeenCalledWith(outgoing, file);
      expect(copyAnnotation).toHaveBeenCalledWith(outgoing, file, document);
      expect(insert).toHaveBeenCalledWith(outgoing, file, document);
      const exportedFlow =
        canCopyText === true
          ? flow
          : {
              ...flow,
              anchor: { ...flow.anchor, selector: { exact: '', prefix: '', suffix: '' } },
            };
      expect(run).toHaveBeenCalledWith(file, [
        expect.objectContaining({ annotation: outgoing }),
        expect.objectContaining({ annotation: exportedFlow }),
      ]);
      expect(record.selectedText).toBe('Original quote');
      await controller.close();
    },
  );

  it('exports lazily loaded canonical annotations only after explicit toolbar intent', async () => {
    const [pdf] = files('Books/Export.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdSession = session(pdf.path);
    const record = annotationRecord('export-id', 1, {
      kind: 'rectangle',
      rectangle: { x: 1, y: 2, width: 3, height: 4 },
    });
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      sink([record]);
    });
    Object.assign(createdSession.value, {
      listAnnotations,
      annotationCapabilities: { canCopyText: true },
    });
    const exporter = { run: vi.fn(async () => null) };
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationExporter: exporter },
    );
    await controller.open(pdf, createDiv());
    expect(listAnnotations).not.toHaveBeenCalled();

    shell.send({ type: 'export-annotations' });
    await vi.waitFor(() => {
      expect(exporter.run).toHaveBeenCalledWith(pdf, [
        {
          documentPath: pdf.path,
          documentFingerprint: createdSession.value.descriptor.fingerprint,
          annotation: record,
        },
      ]);
    });
    expect(listAnnotations).toHaveBeenCalledOnce();
  });

  it('contains export preparation failures once, clears loading, and allows a panel retry', async () => {
    const [pdf] = files('Books/Export-failure.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdSession = session(pdf.path);
    const recovered = annotationRecord('recovered-id', 0, {
      kind: 'point',
      point: { x: 1, y: 2 },
    });
    const listAnnotations = vi
      .fn<(signal: AbortSignal, sink: AnnotationSink) => Promise<void>>()
      .mockRejectedValueOnce(new Error('annotation index failed'))
      .mockRejectedValueOnce(new Error('annotation index failed'))
      .mockImplementationOnce(async (_signal, sink) => {
        sink([recovered]);
      });
    Object.assign(createdSession.value, { listAnnotations });
    const exporter = { run: vi.fn(async () => null) };
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationExporter: exporter },
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    shell.send({ type: 'export-annotations' });
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledTimes(1);
    });
    shell.send({ type: 'export-annotations' });
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledTimes(2);
    });
    expect(exporter.run).not.toHaveBeenCalled();
    expect(notices).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      '[abyss-documents] Failed to prepare PDF annotations for export',
      expect.objectContaining({ path: pdf.path }),
    );
    const diagnostic = log.mock.calls.find(
      ([message]) => message === '[abyss-documents] Failed to prepare PDF annotations for export',
    )?.[1] as { readonly cause?: unknown } | undefined;
    expect(diagnostic?.cause).toBeInstanceOf(Error);

    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['recovered-id']);
    });
  });

  it('keeps a superseded export preparation cancellation silent', async () => {
    const [pdf] = files('Books/Cancelled-export.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(async (signal: AbortSignal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('Superseded', 'AbortError'));
        });
      });
    });
    Object.assign(createdSession.value, { listAnnotations });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationExporter: { run: vi.fn(async () => null) } },
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    shell.send({ type: 'export-annotations' });
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledOnce();
    });
    await controller.close();
    await Promise.resolve();

    expect(notices).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('never opens export after a failed persisted annotation refresh', async () => {
    const [pdf] = files('Books/Failed-refresh-export.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: vi.fn(async () => {
        throw new Error('The live pre-save session must never be exported.');
      }),
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 1,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const adapter = adapterFor(pdf.path, active);
    adapter.open
      .mockResolvedValueOnce(active.value)
      .mockRejectedValue(new Error('persisted reopen failed'));
    const cache = {
      generation: vi.fn(() => 1),
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      invalidate: vi.fn(async () => undefined),
    } as unknown as AnnotationCache;
    const exporter = { run: vi.fn(async () => null) };
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        annotationCache: cache,
        annotationExporter: exporter,
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected save listener.');
    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);

    shell.send({ type: 'export-annotations' });
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(notices).toHaveBeenCalledOnce();
    });
    expect(exporter.run).not.toHaveBeenCalled();
  });

  it('keeps a projected card visible when verified extraction fails', async () => {
    const [pdf] = files('Books/Failed-refresh-projection.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const activeViewport = viewport();
    const active = session(pdf.path, activeViewport);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 1,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const adapter = adapterFor(pdf.path, active);
    adapter.open
      .mockResolvedValueOnce(active.value)
      .mockRejectedValue(new Error('verified extraction failed'));
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    activeViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'visible-during-failure',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 1, y: 2, width: 3, height: 4 }],
          selectedText: 'Still visible',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });
    if (broadcast === undefined) throw new Error('Expected save listener.');

    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(2);
    });

    expect({
      visibleIds: shell.created.sidebar?.annotationsPanel?.visibleIds(),
      loading: shell.created.sidebar?.annotationsPanel?.root.textContent.includes('Loading'),
    }).toEqual({ visibleIds: ['visible-during-failure'], loading: false });
  });

  it('replaces an extraction failure with a later live annotation row', async () => {
    const [pdf] = files('Books/Live-after-extraction-failure.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      listAnnotations: vi.fn(async () => Promise.reject(new Error('extraction failed'))),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]')?.textContent,
      ).toBe("Couldn't load annotations");
    });

    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'live-recovery',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 1, y: 2, width: 3, height: 4 }],
          selectedText: 'Recovered live row',
          color: '#ffd400',
          comment: '',
          tags: [],
          links: [],
          writable: true,
        },
      },
    });

    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['live-recovery']);
    });
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]'),
    ).toBeNull();
  });

  it('recovers automatically when a later verified extraction succeeds', async () => {
    const [pdf] = files('Books/Verified-extraction-recovery.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([]);
      },
    });
    const reopened = session(pdf.path);
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotationRecord('recovered-id', 0, { kind: 'point', point: { x: 1, y: 2 } })]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      committedRevision: 0,
      pendingRevision: 2,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    const adapter = adapterFor(pdf.path, active);
    adapter.open
      .mockResolvedValueOnce(active.value)
      .mockRejectedValueOnce(new Error('first extraction failed'))
      .mockResolvedValueOnce(reopened.value);
    let broadcast: VerifiedReloadListener | undefined;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    if (broadcast === undefined) throw new Error('Expected save listener.');

    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]')?.textContent,
      ).toBe("Couldn't load annotations");
    });
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector(
        '[data-action="retry-annotations"]',
      ),
    ).toBeNull();

    await broadcast({ sha256: 'c'.repeat(64), byteSize: 6, mtime: 3 }, 2, source);
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['recovered-id']);
    });
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]'),
    ).toBeNull();
    expect(adapter.open).toHaveBeenCalledTimes(3);
  });

  it('follows a PDF reference without opening the sidebar and selects the card when requested', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdViewport = viewport(6);
    const indicateAnnotation = vi.fn(() => true);
    Object.assign(createdViewport.value, { indicateAnnotation });
    const createdSession = session(pdf.path, createdViewport);
    const record = {
      identity: { kind: 'stable', id: asAnnotationId('markup@1'), linkId: '99R' },
      type: 'highlight',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 1,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'rectangle', rectangle: { x: 10, y: 20, width: 30, height: 4 } },
      },
      color: null,
      selectedText: 'Quote',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: [],
      links: [],
      capabilities: {} as DocumentAnnotation['capabilities'],
    } satisfies DocumentAnnotation;
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      sink([record]);
    });
    Object.assign(createdSession.value, { listAnnotations });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    await controller.resolveAnnotationLink({ page: 5 });
    expect(createdViewport.goTo).toHaveBeenLastCalledWith({ pageIndex: 4 });
    expect(listAnnotations).not.toHaveBeenCalled();
    await controller.resolveAnnotationLink({
      id: '99R',
      page: 2,
    });
    expect(listAnnotations).toHaveBeenCalledOnce();
    expect(indicateAnnotation).toHaveBeenCalledWith('markup@1');
    expect(shell.created.sidebar?.isOpen).not.toBe(true);
    expect(createdViewport.goTo).toHaveBeenCalledWith({
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      x: 10,
      y: 20,
    });

    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector(
        '[data-annotation-id="markup@1"][aria-current="true"]',
      ),
    ).not.toBeNull();
    expect(listAnnotations).toHaveBeenCalledOnce();
    await controller.resolveAnnotationLink({
      id: 'missing',
      page: 3,
    });
    expect(createdViewport.goTo).toHaveBeenLastCalledWith({ pageIndex: 2 });
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="alert"]')?.textContent,
    ).toContain('could not be found');
  });

  it('keeps the existing sidebar tab on a link and reports missing marks without reopening it', async () => {
    const [pdf] = files('Books/Source.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotationRecord('7R', 0, { kind: 'point', point: { x: 1, y: 2 } })]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'outline' });
    await expect(controller.resolveAnnotationLink({ id: '7R', page: 1 })).resolves.toBe(true);
    expect(shell.created.sidebar?.isOpen).toBe(true);
    expect(shell.created.sidebar?.activeTab).toBe('outline');

    shell.created.closeSidebar();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    await expect(controller.resolveAnnotationLink({ id: 'missing', page: 2 })).resolves.toBe(false);
    expect(shell.created.sidebar?.isOpen).toBe(false);
    expect(createdViewport.goTo).toHaveBeenLastCalledWith({ pageIndex: 1 });
    expect(notice).toHaveBeenCalledWith(
      'The linked annotation in Books/Source.pdf could not be found.',
      undefined,
    );
  });

  it('navigates fixed-page links and diagnoses unsupported or ambiguous targets', async () => {
    const [pdf] = files('Books/Geometry.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const createdViewport = viewport(8);
    const createdSession = session(pdf.path, createdViewport);
    const base = annotationRecord('point', 1, { kind: 'point', point: { x: 1, y: 2 } });
    const records: DocumentAnnotation[] = [
      base,
      annotationRecord('quad', 2, {
        kind: 'quadrilaterals',
        quadrilaterals: [
          {
            topLeft: { x: 3, y: 4 },
            topRight: { x: 5, y: 4 },
            bottomLeft: { x: 3, y: 6 },
            bottomRight: { x: 5, y: 6 },
          },
        ],
      }),
      annotationRecord('ink', 3, { kind: 'ink', paths: [[{ x: 7, y: 8 }]] }),
      {
        ...annotationRecord('flow', 0, { kind: 'point', point: { x: 0, y: 0 } }),
        anchor: {
          kind: 'reflowable-text',
          selector: { exact: 'x', prefix: '', suffix: '' },
          progression: 0.5,
        },
      },
      {
        ...annotationRecord('dupe-a', 4, { kind: 'point', point: { x: 9, y: 10 } }),
        identity: { kind: 'stable', id: asAnnotationId('dupe-a'), linkId: 'old' },
      },
      {
        ...annotationRecord('dupe-b', 4, { kind: 'point', point: { x: 9, y: 10 } }),
        identity: { kind: 'stable', id: asAnnotationId('dupe-b'), linkId: 'old' },
        selectedText: 'dupe-a',
      },
    ];
    Object.assign(createdSession.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink(records);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    await controller.resolveAnnotationLink({
      id: 'point',
      page: 2,
    });
    await controller.resolveAnnotationLink({
      id: 'quad',
      page: 3,
    });
    await controller.resolveAnnotationLink({
      id: 'ink',
      page: 4,
    });
    await controller.resolveAnnotationLink({
      id: 'flow',
      page: 1,
    });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(1, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      x: 1,
      y: 2,
    });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(2, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 2,
      x: 3,
      y: 4,
    });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(3, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 3,
      x: 7,
      y: 8,
    });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(4, { pageIndex: 0 });
    await controller.resolveAnnotationLink({
      id: 'old',
      page: 5,
    });
    expect(log).toHaveBeenCalledWith(
      '[abyss-documents] Could not resolve PDF annotation link',
      expect.objectContaining({ status: 'ambiguous', candidates: ['dupe-a', 'dupe-b'] }),
    );
  });
  it('uses the verified object reference for direct page drags, even during cold loading', async () => {
    const [pdf] = files('Books/Marks.pdf');
    if (pdf === undefined) throw new Error('Missing fixture');
    const created = interactiveViewport();
    const source = session(pdf.path, created);
    const saved = {
      ...annotationRecord('highlight@0', 0, { kind: 'point', point: { x: 1, y: 2 } }),
      author: 'Reader',
      identity: { kind: 'stable', id: asAnnotationId('highlight@0'), linkId: '13R' },
    } as const;
    const setAnnotationDrag = vi.fn<NonNullable<DocumentViewport['setAnnotationDrag']>>();
    Object.assign(created.value, { setAnnotationDrag });
    const gate = deferred<void>();
    const area = {
      ...saved,
      type: 'area' as const,
      identity: { kind: 'stable' as const, id: asAnnotationId('area@0'), linkId: '14R' },
    };
    const png = new Blob(['area']);
    const renderAreaImage = vi.fn(async () => png);
    const deferDrop = vi.fn<AnnotationTransferService['deferDrop']>();
    const build = vi.fn(() => ({ plain: 'Block', markdown: 'Block', href: 'ref' }));
    Object.assign(source.value, {
      annotationCapabilities: { readOnlyReason: null, canCopyText: true },
      capabilities: new Set(['annotation-write', 'existing-annotations']),
      renderAreaImage,
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await gate.promise;
        sink([saved, area]);
      },
    });
    const shell = capturingShellFactory();
    const copyAnnotation = vi.fn(async () => undefined);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, source).value]),
      shell.createShell,
      undefined,
      {
        annotationTransfer: {
          copyAnnotation,
          build,
          deferDrop,
          copyAnnotationQuote: vi.fn(),
          copyAnnotationLink: vi.fn(),
          insertAnnotationIntoActiveMarkdown: vi.fn(),
        },
      },
    );
    await controller.open(pdf, createDiv());
    created.emit({
      type: 'annotation-snapshot',
      annotations: [
        {
          nativeId: 'highlight@0',
          pageIndex: 0,
          type: 'highlight',
          rects: [{ x: 10, y: 20, width: 30, height: 8 }],
          tags: [],
          links: [],
          writable: false,
        },
      ],
    });
    await waitForAnimationFrame();
    expect(projectedAnnotationMatrix(controller)).toHaveLength(1);
    const prepare = setAnnotationDrag.mock.calls[0]?.[0];
    if (prepare === undefined) throw new Error('Missing drag handler');
    const setData = vi.fn();
    const drag = { setData } as unknown as DataTransfer;
    const start = prepare({
      id: 'highlight@1',
      pageIndex: 1,
      continuationOf: { id: 'highlight@0', pageIndex: 0 },
    });
    expect(start?.(drag)).toBe(true);
    expect(build).not.toHaveBeenCalled();
    const resolve = deferDrop.mock.calls[0]?.[2].resolve;
    const pending = resolve?.();
    gate.resolve();
    await expect(pending).resolves.toEqual(saved);
    expect(prepare({ id: 'highlight@0', pageIndex: 0 })?.(drag)).toBe(true);
    expect(build).toHaveBeenCalledWith(saved, pdf);
    expect(setData).toHaveBeenCalledWith('text/markdown', 'Block');
    expect(prepare({ id: 'area@0', pageIndex: 0 })?.(drag)).toBe(true);
    const pngDrop = deferDrop.mock.calls[1]?.[2];
    await expect(pngDrop?.resolve()).resolves.toEqual(area);
    expect(renderAreaImage).not.toHaveBeenCalled();
    await expect(pngDrop?.renderArea?.(area)).resolves.toBe(png);
    expect(renderAreaImage).toHaveBeenCalledWith(area, document);
    expect(prepare({ id: 'area@0', pageIndex: 1 })?.(drag)).toBe(true);
    await expect(deferDrop.mock.calls[2]?.[2].resolve()).rejects.toThrow(/Save the PDF/u);
    await controller.close();
    await expect(pngDrop?.renderArea?.(area)).rejects.toThrow(/PDF changed/u);
    expect(start?.(drag)).toBe(false);
  });

  it('copies a focused Area from the open PDF and clears a hidden drawing tool', async () => {
    const [pdf] = files('Books/Area.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const created = interactiveViewport();
    const setMarkupColor = vi.fn();
    const setPenStyle = vi.fn(async () => undefined);
    Object.assign(created.editor, { setMarkupColor, setPenStyle });
    created.setQuickHighlight.mockResolvedValue(undefined);
    const source = session(pdf.path, created);
    const renderAreaImage = vi.fn(async () => new Blob());
    Object.assign(source.value, {
      annotationCapabilities: { readOnlyReason: null, canCopyText: true },
      capabilities: new Set(['annotation-write']),
      renderAreaImage,
    });
    const shell = capturingShellFactory();
    const state = profileState();
    const transferAreaImage = vi.fn(async () => null);
    const copyAnnotation = vi.fn(async () => undefined);
    const build = vi.fn(() => ({ plain: 'test', markdown: 'test', href: 'ref' }));
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, source).value]),
      shell.createShell,
      state.value,
      {
        annotationTransfer: {
          transferAreaImage,
          copyAnnotation,
          build,
          copyAnnotationQuote: vi.fn(),
          copyAnnotationLink: vi.fn(),
          insertAnnotationIntoActiveMarkdown: vi.fn(),
        },
      },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    expect(shell.created.sidebar?.annotationsPanel).toBeDefined();
    const area = {
      ...annotationRecord('area-1', 0, {
        kind: 'rectangle',
        rectangle: { x: 10, y: 20, width: 100, height: 12 },
      }),
      type: 'area' as const,
    };
    created.emitAnnotationFocus({
      annotations: [area],
      editable: true,
      position: { x: 20, y: 32 },
    });
    expect(shell.created.root.querySelector('[data-action="copy-annotation"]')).toBeNull();
    shell.created.root.querySelector<HTMLButtonElement>('[data-action="copy-image"]')?.click();
    expect(transferAreaImage).toHaveBeenCalledWith(
      area,
      pdf,
      'copy',
      expect.objectContaining({ doc: shell.created.root.ownerDocument }),
    );
    expect(renderAreaImage).not.toHaveBeenCalled();
    shell.created.closeAnnotationEditor();
    shell.send({ type: 'set-pen-style', thickness: 4, opacity: 50 });
    expect(setPenStyle).toHaveBeenCalledWith(4, 50);
    const pending = deferred<void>();
    created.setTool.mockImplementationOnce(async () => pending.promise);
    shell.send({ type: 'set-annotation-tool', tool: 'area', color: '#ffd400' });
    Object.assign(state.value, { annotations: { tools: ['ink'] } });
    controller.refreshReadingSettings();
    pending.resolve();
    await waitForAnimationFrame();
    expect.soft(setMarkupColor).not.toHaveBeenCalled();
    expect
      .soft(created.setQuickHighlight)
      .toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    Object.assign(state.value, { annotations: { tools: ['ink', 'area'] } });
    controller.refreshReadingSettings();
    shell.send({ type: 'set-annotation-tool', tool: 'area', color: '#ffd400' });
    await vi.waitFor(() => {
      expect(setMarkupColor).toHaveBeenCalledWith('#ffd400');
    });
    shell.send({ type: 'set-annotation-color', tool: 'area', color: '#111111' });
    expect(setMarkupColor).toHaveBeenLastCalledWith('#111111');
    Object.assign(state.value, { annotations: { tools: ['ink'] } });
    controller.refreshReadingSettings();
    await vi.waitFor(() => {
      expect(created.setQuickHighlight).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false }),
      );
    });
    expect(shell.created.annotationToolbar?.hasTool('area')).toBe(false);
    expect(
      shell.created.root
        .querySelector('[data-annotation-tool="select"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(shell.created.annotationToolbar?.hasTool('rectangle')).toBe(false);
    Object.assign(state.value, { annotations: { tools: ['ink', 'arrow', 'highlight'] } });
    controller.refreshReadingSettings();
    expect(
      [...shell.created.root.querySelectorAll<HTMLElement>('[data-annotation-tool]')].map(
        (b) => b.dataset['annotationTool'],
      ),
    ).toEqual(['select', 'ink', 'rectangle', 'highlight']);
    expect(shell.created.annotationToolbar?.hasTool('rectangle')).toBe(true);
    expect(shell.created.annotationToolbar?.hasTool('ellipse')).toBe(true);
    expect(shell.created.root.querySelectorAll('[data-annotation-group="shapes"]')).toHaveLength(1);
    Object.assign(created.editor, { supportedTools: ['ink', 'ellipse'] });
    controller.refreshReadingSettings();
    expect(shell.created.annotationToolbar?.hasTool('ellipse')).toBe(false);
    Object.assign(created.editor, { supportedTools: ['highlight'] });
    Object.assign(state.value, { annotations: { tools: ['ink'] } });
    controller.refreshReadingSettings();
    expect(shell.created.annotationToolbar?.hasTool('highlight')).toBe(true);
    await controller.close();
  });

  it('configures the native annotation toolbar and forwards only supported tools and colors', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set([
        'page-navigation',
        'zoom',
        'page-layout',
        'reading-colors',
        'outline',
        'text-search',
        'existing-annotations',
        'annotation-write',
      ]),
    });
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        author: '',
        markdownTemplate: '',
        palette: [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );

    await controller.open(pdf, createDiv());
    shell.created.annotationToolbar?.root
      .querySelector<HTMLButtonElement>('[data-annotation-tool="highlight"]')
      ?.click();
    shell.created.annotationToolbar?.root
      .querySelector<HTMLButtonElement>('[data-annotation-color="#ffd400"]')
      ?.click();
    shell.send({ type: 'undo-annotation' });
    shell.send({ type: 'redo-annotation' });
    shell.send({ type: 'delete-annotation' } as never);

    await vi.waitFor(() => {
      expect(createdViewport.setTool).toHaveBeenCalled();
    });
    expect(createdViewport.setTool).toHaveBeenCalledWith('highlight');
    expect(createdViewport.setParameter).toHaveBeenCalledWith('highlight-color', '#ffd400');
    expect(createdViewport.undo).toHaveBeenCalledOnce();
    expect(createdViewport.redo).toHaveBeenCalledOnce();
    expect(createdViewport.deleteSelection).not.toHaveBeenCalled();
  });

  it('refreshes the annotation palette and meanings in an already open reader', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['existing-annotations', 'annotation-write']),
    });
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        author: '',
        markdownTemplate: '',
        palette: [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    const panel = shell.created.sidebar?.annotationsPanel;
    await vi.waitFor(() => {
      expect(panel?.root.getAttribute('data-annotation-state')).toBe('empty');
    });
    panel?.setAnnotations([
      {
        ...annotationRecord('note', 0, { kind: 'point', point: { x: 10, y: 15 } }),
        color: '#123456',
      },
    ]);
    Object.assign(state.value.annotations as object, {
      palette: [
        { color: '#123456', meaning: 'Question to revisit', name: 'Ocean' },
        { color: '#123456', name: 'Duplicate', meaning: 'Later' },
      ],
    });

    controller.refreshReadingSettings();

    expect(panel?.root.querySelector('[data-annotation-meaning]')?.textContent).toBe(
      'Question to revisit',
    );
    const refreshed = shell.created.annotationToolbar;
    expect(refreshed?.root.querySelector('[data-annotation-color]')).toBeNull();
    expect(
      refreshed?.root
        .querySelector('[data-annotation-tool="highlight"]')
        ?.getAttribute('aria-label'),
    ).toContain('Ocean, Question to revisit');
    expect(refreshed?.color).toBe('#123456');
  });

  it('uses the annotation type when a configured palette color has no semantic meaning', async () => {
    const [pdf] = files('Books/Meaning-fallback.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        author: '',
        markdownTemplate: '',
        palette: [{ color: '#ffd400', meaning: '', name: 'Yellow' }],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          color: '#ffd400',
          comment: '',
          links: [],
          nativeId: 'meaning-fallback',
          pageIndex: 0,
          rects: [{ height: 4, width: 3, x: 1, y: 2 }],
          selectedText: 'Fallback label',
          tags: [],
          type: 'highlight',
          writable: true,
        },
      },
    });

    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector('[data-annotation-header]')
          ?.textContent,
      ).toBe('Page 1 · Highlight');
    });
  });

  it('renders the exact read-only reason and never calls a missing native editor', async () => {
    const [pdf] = files('Books/Signed.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: {
        readOnlyReason: {
          code: 'signed-document',
          message: 'Signed PDF documents are opened read-only to preserve signatures.',
        },
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );

    await controller.open(pdf, createDiv());

    expect(shell.created.annotationToolbar?.root.getAttribute('aria-description')).toContain(
      'Signed PDF',
    );
    expect(
      shell.created.annotationToolbar?.root.querySelector<HTMLButtonElement>(
        '[data-annotation-tool="highlight"]',
      )?.disabled,
    ).toBe(true);
  });

  it('opens read-only annotation details from a listed signed-document card without a native editor', async () => {
    const [pdf] = files('Books/Signed-listed.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const annotation = {
      ...annotationRecord('signed-highlight', 0, {
        kind: 'point',
        point: { x: 10, y: 20 },
      }),
      color: '#e56eee',
      capabilities: { deletion: { available: true } } as DocumentAnnotation['capabilities'],
      comment: 'Signed annotation details',
    } satisfies DocumentAnnotation;
    Object.assign(createdSession.value, {
      annotationCapabilities: {
        readOnlyReason: {
          code: 'signed-document',
          message: 'Signed PDF documents are opened read-only to preserve signatures.',
        },
      },
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotation]);
      },
    });
    const shell = capturingShellFactory();
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );

    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
          '[data-annotation-id="signed-highlight"]',
        ),
      ).not.toBeNull();
    });
    const card = shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="signed-highlight"]',
    );
    if (card === null || card === undefined) throw new Error('Expected signed annotation card.');
    expect(card.parentElement?.querySelector('[data-action="edit-annotation"]')).toBeNull();
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
      bottom: 288,
      height: 52,
      left: 72,
      right: 384,
      top: 236,
      width: 312,
      x: 72,
      y: 236,
      toJSON: () => ({}),
    });
    const openAnnotationEditor = vi.spyOn(shell.created, 'openAnnotationEditor');
    const sidebarInvokerRowId = card.dataset['annotationRowId'];
    if (sidebarInvokerRowId === undefined) throw new Error('Expected a stable sidebar row id.');
    openAnnotationContext(card);

    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 0 }));
    });
    await vi.waitFor(() => {
      expect(openAnnotationEditor).toHaveBeenCalledWith(
        expect.objectContaining({ position: { x: 72, y: 288 } }),
        { preserveResolvedRow: true, sidebarInvokerRowId },
      );
    });
    await vi.waitFor(() => {
      const popover = shell.created.root.querySelector<HTMLElement>(
        '.abyss-annotation-editor-popover[aria-label="Annotation details"]',
      );
      expect(popover?.hidden).toBe(false);
      expect(
        popover?.querySelector<HTMLElement>('.abyss-annotation-editor-readonly-metadata')
          ?.textContent,
      ).toContain('Signed annotation details');
    });
    expect(createdViewport.goTo).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 0 }));
    expect(
      shell.created.root.querySelectorAll(
        '.abyss-annotation-editor-palette:not([hidden]) button, ' +
          '.abyss-annotation-editor-metadata:not([hidden]) textarea, ' +
          '.abyss-annotation-editor-actions button',
      ),
    ).toHaveLength(0);

    adapter.open.mockResolvedValueOnce(session(pdf.path).value);
    pdf.stat.mtime += 20;
    await controller.refreshChangedFile(pdf);
    expect(adapter.open).toHaveBeenCalledOnce();
    shell.created.closeAnnotationEditor();
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(2);
    });
    await controller.close();
    expect(shell.created.root.isConnected).toBe(false);
  });

  it('cancels read-only details when the shell becomes stale after navigation starts', async () => {
    const [pdf] = files('Books/Signed-stale-shell.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const navigation = deferred<undefined>();
    const createdViewport = viewport();
    createdViewport.goTo.mockImplementationOnce(async () => navigation.promise);
    const createdSession = session(pdf.path, createdViewport);
    const annotation = {
      ...annotationRecord('signed-row-moved', 0, {
        kind: 'point',
        point: { x: 10, y: 20 },
      }),
      comment: 'Initial signed details',
    } satisfies DocumentAnnotation;
    Object.assign(createdSession.value, {
      annotationCapabilities: {
        readOnlyReason: { code: 'signed-document', message: 'Signed PDF documents are read-only.' },
      },
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotation]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );

    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
          '[data-annotation-id="signed-row-moved"]',
        ),
      ).not.toBeNull();
    });
    const card = shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="signed-row-moved"]',
    );
    if (card === null || card === undefined)
      throw new Error('Expected a mounted signed annotation row.');
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 52, width: 312, x: 72, y: 236 }),
    );
    const openAnnotationEditor = vi.spyOn(shell.created, 'openAnnotationEditor');
    card.click();
    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 0 }));
    });
    const controllerState = controller as unknown as { shell: ReaderShell | null };
    controllerState.shell = null;
    navigation.resolve(undefined);

    await vi.waitFor(() => {
      expect(
        (controller as unknown as { annotationActivationAbort: AbortController | null })
          .annotationActivationAbort,
      ).toBeNull();
    });
    expect(openAnnotationEditor).not.toHaveBeenCalled();
    expect(
      shell.created.root.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.hidden,
    ).toBe(true);
    controllerState.shell = shell.created;
    await controller.close();
  });

  it('cancels read-only details when the resolved row moves after navigation starts', async () => {
    const [pdf] = files('Books/Signed-row-moved.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const navigation = deferred<undefined>();
    const createdViewport = viewport();
    createdViewport.goTo.mockImplementationOnce(async () => navigation.promise);
    const createdSession = session(pdf.path, createdViewport);
    const annotation = {
      ...annotationRecord('signed-row-moved', 0, {
        kind: 'point',
        point: { x: 10, y: 20 },
      }),
      comment: 'Initial signed details',
    } satisfies DocumentAnnotation;
    Object.assign(createdSession.value, {
      annotationCapabilities: {
        readOnlyReason: { code: 'signed-document', message: 'Signed PDF documents are read-only.' },
      },
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotation]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );

    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
          '[data-annotation-id="signed-row-moved"]',
        ),
      ).not.toBeNull();
    });
    const card = shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-id="signed-row-moved"]',
    );
    const rowId = card?.dataset['annotationRowId'];
    if (card === null || card === undefined || rowId === undefined)
      throw new Error('Expected a mounted signed annotation row.');
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 52, width: 312, x: 72, y: 236 }),
    );
    const openAnnotationEditor = vi.spyOn(shell.created, 'openAnnotationEditor');
    card.click();
    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledWith({
        coordinateSpace: 'page-points-top-left',
        pageIndex: 0,
        x: 10,
        y: 20,
      });
    });
    const moved = {
      ...annotation,
      anchor: {
        kind: 'fixed-page' as const,
        pageIndex: 1,
        coordinateSpace: 'page-points-top-left' as const,
        geometry: { kind: 'point' as const, point: { x: 30, y: 40 } },
      },
      comment: 'Moved signed details',
    } satisfies DocumentAnnotation;
    shell.created.sidebar?.annotationsPanel?.setProjectedAnnotations([
      { annotation: moved, key: rowId, nativeId: 'signed-row-moved', writable: false },
    ]);
    navigation.resolve(undefined);

    await vi.waitFor(() => {
      expect(
        (controller as unknown as { annotationActivationAbort: AbortController | null })
          .annotationActivationAbort,
      ).toBeNull();
    });
    expect(openAnnotationEditor).not.toHaveBeenCalled();
    expect(
      shell.created.root.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.hidden,
    ).toBe(true);
    await controller.close();
  });

  it('releases read-only activation ownership when navigation rejects before details can open', async () => {
    const [pdf] = files('Books/Signed-navigation-rejection.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    createdViewport.goTo.mockRejectedValueOnce(new Error('navigation failed'));
    const createdSession = session(pdf.path, createdViewport);
    const annotation = annotationRecord('signed-navigation', 0, {
      kind: 'point',
      point: { x: 10, y: 20 },
    });
    Object.assign(createdSession.value, {
      annotationCapabilities: {
        readOnlyReason: { code: 'signed-document', message: 'Signed PDF documents are read-only.' },
      },
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotation]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
          '[data-annotation-id="signed-navigation"]',
        ),
      ).not.toBeNull();
    });
    shell.created.sidebar?.annotationsPanel?.root
      .querySelector<HTMLButtonElement>('[data-annotation-id="signed-navigation"]')
      ?.click();

    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledOnce();
      expect(
        (controller as unknown as { annotationActivationAbort: AbortController | null })
          .annotationActivationAbort,
      ).toBeNull();
    });
    expect(
      shell.created.root.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.hidden,
    ).toBe(true);
    await controller.close();
  });

  it('releases read-only activation ownership when a zero-page viewport cannot navigate', async () => {
    const [pdf] = files('Books/Signed-zero-page.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(0);
    const createdSession = session(pdf.path, createdViewport);
    const annotation = annotationRecord('signed-zero-page', 0, {
      kind: 'point',
      point: { x: 10, y: 20 },
    });
    Object.assign(createdSession.value, {
      annotationCapabilities: {
        readOnlyReason: { code: 'signed-document', message: 'Signed PDF documents are read-only.' },
      },
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotation]);
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );

    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(
        shell.created.sidebar?.annotationsPanel?.root.querySelector<HTMLButtonElement>(
          '[data-annotation-id="signed-zero-page"]',
        ),
      ).not.toBeNull();
    });
    shell.created.sidebar?.annotationsPanel?.root
      .querySelector<HTMLButtonElement>('[data-annotation-id="signed-zero-page"]')
      ?.click();

    expect(createdViewport.goTo).not.toHaveBeenCalled();
    expect(
      (controller as unknown as { annotationActivationAbort: AbortController | null })
        .annotationActivationAbort,
    ).toBeNull();
    await controller.close();
  });

  it('maps Ink and FreeText colors and contains one failure boundary per annotation action', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-annotation-tool', tool: 'ink', color: '#ffd400' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenCalledWith('ink-color', '#ffd400');
    });
    shell.created.annotationToolbar?.setTool('ink');
    shell.send({ type: 'set-annotation-color', tool: 'ink', color: '#111111' });
    expect(createdViewport.setParameter).toHaveBeenLastCalledWith('ink-color', '#111111');
    shell.send({ type: 'set-annotation-tool', tool: 'freetext', color: '#ffd400' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenCalledWith('freetext-color', '#ffd400');
    });
    shell.created.annotationToolbar?.setTool('freetext');
    shell.send({ type: 'set-annotation-color', tool: 'freetext', color: '#222222' });
    expect(createdViewport.setParameter).toHaveBeenLastCalledWith('freetext-color', '#222222');

    createdViewport.setTool
      .mockRejectedValueOnce(new Error('tool failed'))
      .mockRejectedValueOnce(new Error('tool failed'));
    createdViewport.setParameter.mockImplementationOnce(() => {
      throw new Error('color failed');
    });
    createdViewport.undo.mockImplementationOnce(() => {
      throw new Error('undo failed');
    });
    shell.send({ type: 'set-annotation-tool', tool: 'highlight', color: '#ffd400' });
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledTimes(1);
    });
    shell.send({ type: 'set-annotation-tool', tool: 'highlight', color: '#ffd400' });
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledTimes(2);
    });
    shell.send({ type: 'set-annotation-color', tool: 'freetext', color: '#333333' });
    shell.send({ type: 'undo-annotation' });
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledTimes(4);
    });
    expect(notices).toHaveBeenCalledTimes(3);
  });

  it('preserves an independent color while switching among writable annotation tools', async () => {
    const [pdf] = files('Books/Tool-colors.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-annotation-color', tool: 'ink', color: '#111111' });
    shell.send({ type: 'set-annotation-color', tool: 'freetext', color: '#222222' });
    shell.send({ type: 'set-annotation-color', tool: 'highlight', color: '#333333' });

    shell.send({ type: 'set-annotation-tool', tool: 'ink', color: '#111111' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenLastCalledWith('ink-color', '#111111');
    });
    shell.send({ type: 'set-annotation-tool', tool: 'freetext', color: '#222222' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenLastCalledWith('freetext-color', '#222222');
    });
    shell.send({ type: 'set-annotation-tool', tool: 'ink', color: '#111111' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenLastCalledWith('ink-color', '#111111');
    });
    shell.send({ type: 'set-annotation-tool', tool: 'highlight', color: '#333333' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenLastCalledWith('highlight-color', '#333333');
    });

    await controller.close();
  });

  it('keeps Sticky Highlight independent from interactive Ink and FreeText color events', async () => {
    const [pdf] = files('Books/Interactive-tool-colors.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    createdViewport.setParameter.mockImplementation(async (_parameter, value) => {
      if (typeof value === 'string') createdViewport.emitColor(value);
    });
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        palette: [
          { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
          { color: '#333333', meaning: 'Reference', name: 'Gray' },
          { color: '#111111', meaning: 'Ink note', name: 'Black' },
          { color: '#222222', meaning: 'Text note', name: 'Graphite' },
        ],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    const toolbar = shell.created.annotationToolbar;
    if (toolbar === null) throw new Error('Expected annotation toolbar.');

    shell.send({ type: 'set-annotation-color', tool: 'highlight', color: '#333333' });
    shell.send({ type: 'set-annotation-tool', tool: 'ink', color: '#111111' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenLastCalledWith('ink-color', '#111111');
    });
    expect(toolbar.colorFor('highlight')).toBe('#333333');

    shell.send({ type: 'set-annotation-tool', tool: 'freetext', color: '#222222' });
    await vi.waitFor(() => {
      expect(createdViewport.setParameter).toHaveBeenLastCalledWith('freetext-color', '#222222');
    });
    expect(toolbar.colorFor('highlight')).toBe('#333333');

    toolbar.root.querySelector<HTMLButtonElement>('[data-annotation-tool="highlight"]')?.click();
    await vi.waitFor(() => {
      expect(createdViewport.setQuickHighlight).toHaveBeenLastCalledWith({
        color: '#333333',
        enabled: true,
      });
    });
    await controller.close();
  });

  it.each(['ink', 'freetext'] as const)(
    'preserves the native %s color when editing its palette slot',
    async (tool) => {
      const [pdf] = files('Books/Ink.pdf');
      if (pdf === undefined) throw new Error('Expected PDF');
      const created = editableViewport();
      const opened = session(pdf.path, created);
      Object.assign(opened.value, {
        annotationCapabilities: { readOnlyReason: null },
        capabilities: new Set(['annotation-write']),
      });
      const state = profileState();
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, opened).value]),
        shell.createShell,
        state.value,
      );
      await controller.open(pdf, createDiv());
      shell.send({ type: 'set-annotation-tool', tool, color: '#ffd400' });
      await vi.waitFor(() => {
        expect(created.setParameter).toHaveBeenCalledWith(`${tool}-color`, '#ffd400');
      });
      Object.assign(state.value, {
        annotations: { palette: [{ name: 'Amber', color: '#ffbb00', meaning: 'Check' }] },
      });
      controller.refreshReadingSettings();
      expect(shell.created.annotationToolbar?.colorFor(tool)).toBe('#ffd400');
      expect(created.setParameter).toHaveBeenCalledOnce();
      await controller.close();
    },
  );

  it('keeps contextual Ink and FreeText recolors separate from Sticky Highlight', async () => {
    const [pdf] = files('Books/Contextual-tool-colors.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    createdViewport.updateAnnotations.mockImplementation((update) => {
      if (update.color !== undefined) createdViewport.emitColor(update.color);
      return true;
    });
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        palette: [
          { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
          { color: '#333333', meaning: 'Reference', name: 'Gray' },
          { color: '#ff6666', meaning: 'Ink note', name: 'Red' },
          { color: '#2ea8e5', meaning: 'Text note', name: 'Blue' },
        ],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    const toolbar = shell.created.annotationToolbar;
    if (toolbar === null) throw new Error('Expected annotation toolbar.');
    shell.send({ type: 'set-annotation-color', tool: 'highlight', color: '#333333' });

    for (const [type, tool, color] of [
      ['ink', 'ink', '#ff6666'],
      ['free-text', 'freetext', '#2ea8e5'],
    ] as const) {
      createdViewport.emitAnnotationFocus({
        annotations: [
          {
            ...annotationRecord(`${tool}-contextual`, 0, {
              kind: 'point',
              point: { x: 10, y: 20 },
            }),
            color: '#ffd400',
            type,
          },
        ],
        editable: true,
        position: { x: 10, y: 20 },
      });
      shell.created.root
        .querySelector<HTMLButtonElement>(`[data-editor-color="${color}"]`)
        ?.click();
      expect(toolbar.colorFor(tool)).toBe(color);
      expect(toolbar.colorFor('highlight')).toBe('#333333');
    }

    toolbar.root.querySelector<HTMLButtonElement>('[data-annotation-tool="highlight"]')?.click();
    await vi.waitFor(() => {
      expect(createdViewport.setQuickHighlight).toHaveBeenLastCalledWith({
        color: '#333333',
        enabled: true,
      });
    });
  });

  it('commits tool UI only after native mode success and reapplies the selected palette color', async () => {
    const [pdf] = files('Books/Transactional.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    const highlight = deferred<void>();
    const ink = deferred<void>();
    createdViewport.setTool.mockImplementation((tool) => {
      if (tool === 'highlight') return highlight.promise;
      if (tool === 'ink') return ink.promise;
      return Promise.resolve();
    });
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'set-annotation-color', tool: 'ink', color: '#ff6666' });

    shell.send({ type: 'set-annotation-tool', tool: 'highlight', color: '#ffd400' });
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="highlight"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    shell.send({ type: 'set-annotation-tool', tool: 'ink', color: '#ff6666' });
    highlight.reject(new DOMException('Superseded', 'AbortError'));
    ink.resolve();

    await vi.waitFor(() => {
      expect(
        shell.created.annotationToolbar?.root
          .querySelector('[data-annotation-tool="ink"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true');
    });
    expect(createdViewport.setParameter).toHaveBeenLastCalledWith('ink-color', '#ff6666');
  });

  it('rolls back failed tool/color UI and keeps superseded AbortError silent', async () => {
    const [pdf] = files('Books/Failure.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    createdViewport.setTool.mockRejectedValueOnce(new DOMException('Superseded', 'AbortError'));
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-annotation-tool', tool: 'highlight', color: '#ffd400' });
    await new Promise((resolve) => {
      queueMicrotask(() => {
        resolve(undefined);
      });
    });
    expect(notices).not.toHaveBeenCalled();
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="highlight"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');

    createdViewport.setTool.mockRejectedValueOnce(new Error('mode failed'));
    shell.send({ type: 'set-annotation-tool', tool: 'ink', color: '#ffd400' });
    await vi.waitFor(() => {
      expect(notices).toHaveBeenCalledTimes(1);
    });
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="ink"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('rolls native mode back when applying the committed tool color fails', async () => {
    const [pdf] = files('Books/Color-rollback.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    createdViewport.setParameter.mockImplementationOnce(() => {
      throw new Error('color failed');
    });
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-annotation-tool', tool: 'highlight', color: '#ffd400' });

    await vi.waitFor(() => {
      expect(createdViewport.setTool.mock.calls).toEqual([['highlight'], ['select']]);
      expect(notices).toHaveBeenCalledWith(
        'Could not change annotation tool. color failed',
        undefined,
      );
    });
    expect(
      shell.created.annotationToolbar?.root
        .querySelector('[data-annotation-tool="highlight"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
  });
  it('does zero annotation work until Annotations is explicitly requested and cancels stale work', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(
      async (_signal: AbortSignal, sink: (items: readonly never[]) => void) => {
        sink([]);
      },
    );
    Object.assign(createdSession.value, { listAnnotations });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    expect(listAnnotations).not.toHaveBeenCalled();

    shell.send({ type: 'toggle-sidebar' });
    expect(listAnnotations).not.toHaveBeenCalled();
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')
      ?.click();
    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledOnce();
    });
    const signal = listAnnotations.mock.calls[0]?.[0];
    await controller.close();
    expect(signal?.aborted).toBe(true);
  });
  it('uses the adapter revision for both reading and writing the annotation cache', async () => {
    const [pdf] = files('Books/Article.pdf');
    if (pdf === undefined) throw new Error('Expected file');
    const article = session(pdf.path);
    const quote = annotationRecord('nested', 1, { kind: 'point', point: { x: 330, y: 460 } });
    const fingerprint = 'revision-of-file-with-same-document-id';
    Object.assign(article.value, {
      annotationCacheKey: fingerprint,
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([quote]);
      },
    });
    const read = vi.fn(async () => null);
    const write = vi.fn(async () => true);
    const cache = { read, write, generation: () => 0 } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, article).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(write).toHaveBeenCalledOnce();
    });
    expect(read).toHaveBeenCalledWith(pdf.path, fingerprint, 0);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ fingerprint, annotations: [quote] }),
      0,
    );
    await controller.close();
  });
  it('loads a matching derived cache without extracting and reports a background extraction failure once', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const cause = new Error('annotation read failed');
    const listAnnotations = vi.fn(async () => {
      throw cause;
    });
    Object.assign(createdSession.value, { listAnnotations });
    const cacheRead = vi.fn(async (): Promise<readonly DocumentAnnotation[] | null> => []);
    const cacheWrite = vi.fn(async () => true);
    const cache = {
      generation: vi.fn(() => 0),
      read: cacheRead,
      write: cacheWrite,
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'toggle-sidebar' });
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')
      ?.click();
    await vi.waitFor(() => {
      expect(cacheRead).toHaveBeenCalledOnce();
    });
    expect(listAnnotations).not.toHaveBeenCalled();

    cacheRead.mockResolvedValueOnce(null);
    await controller.close();
    const secondSession = session(pdf.path);
    Object.assign(secondSession.value, { listAnnotations });
    const secondShell = capturingShellFactory();
    const failed = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, secondSession).value]),
      secondShell.createShell,
      undefined,
      { annotationCache: cache },
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await failed.open(pdf, createDiv());
    secondShell.send({ type: 'toggle-sidebar' });
    secondShell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')
      ?.click();
    await vi.waitFor(() => {
      expect(
        secondShell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]')
          ?.textContent,
      ).toBe("Couldn't load annotations");
    });
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to extract PDF annotations', {
      path: pdf.path,
      page: 1,
      cause,
    });
  });
  it('extracts annotations when the derived cache read fails', async () => {
    const [pdf] = files('Books/Cache-read-failure.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const extracted = annotationRecord('extracted-id', 0, {
      kind: 'point',
      point: { x: 1, y: 2 },
    });
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      sink([extracted]);
    });
    Object.assign(createdSession.value, { listAnnotations });
    const cause = new Error('cache read failed');
    const cache = {
      generation: vi.fn(() => 0),
      read: vi.fn(async () => {
        throw cause;
      }),
      write: vi.fn(async () => true),
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['extracted-id']);
    });
    expect(listAnnotations).toHaveBeenCalledOnce();
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="alert"]'),
    ).toBeNull();
    expect(log).toHaveBeenCalledWith('[abyss-documents] Annotation cache read failed', {
      path: pdf.path,
      cause,
    });
  });
  it('contains the narrow annotation-load test fault to cache fallback and extraction timing', async () => {
    const [pdf] = files('Books/Test-fault-fallback.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const extracted = annotationRecord('fault-fallback', 0, {
      kind: 'point',
      point: { x: 1, y: 2 },
    });
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      sink([extracted]);
    });
    Object.assign(createdSession.value, { listAnnotations });
    const cacheRead = vi.fn(async () => [
      annotationRecord('cached', 0, { kind: 'point', point: { x: 0, y: 0 } }),
    ]);
    const cache = {
      generation: vi.fn(() => 0),
      read: cacheRead,
      write: vi.fn(async () => true),
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    controller.setAnnotationLoadTestFault({ cacheRead: 'fail', extractionDelayMs: 10 });
    await controller.open(pdf, createDiv());

    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    expect(shell.created.sidebar?.annotationsPanel?.root.dataset['annotationState']).toBe(
      'loading',
    );
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['fault-fallback']);
    });
    expect(cacheRead).not.toHaveBeenCalled();
    expect(listAnnotations).toHaveBeenCalledOnce();
    expect(() => {
      controller.setAnnotationLoadTestFault({ extractionDelayMs: 5_001 });
    }).toThrow(RangeError);
  });
  it('keeps live rows visible when the narrow extraction fault is terminal', async () => {
    const [pdf] = files('Books/Test-fault-terminal.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const listAnnotations = vi.fn(async () => undefined);
    Object.assign(createdSession.value, { listAnnotations });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    controller.setAnnotationLoadTestFault({ cacheRead: 'fail', extractionFailure: true });
    await controller.open(pdf, createDiv());
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          color: '#ffd400',
          comment: 'Visible native annotation',
          links: [],
          nativeId: 'native-visible-during-failure',
          pageIndex: 0,
          rects: [{ height: 8, width: 20, x: 1, y: 2 }],
          selectedText: 'Visible native annotation',
          tags: [],
          type: 'highlight',
          writable: false,
        },
      },
    });

    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith(
        '[abyss-documents] Failed to extract PDF annotations',
        expect.objectContaining({ path: pdf.path }),
      );
    });
    expect(controller.annotationLoadTestSnapshot()).toEqual({
      cacheReadFaults: 1,
      extractionFaults: 1,
      loadsFailed: 1,
      loadsSettled: 1,
      loadsStarted: 1,
    });
    expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([
      'native-visible-during-failure',
    ]);
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]'),
    ).toBeNull();
    createdViewport.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          color: '#ff6666',
          comment: 'Late native snapshot',
          links: [],
          nativeId: 'native-visible-after-failure',
          pageIndex: 0,
          rects: [{ height: 8, width: 20, x: 30, y: 2 }],
          selectedText: 'Late native snapshot',
          tags: [],
          type: 'highlight',
          writable: false,
        },
      },
    });
    expect(listAnnotations).not.toHaveBeenCalled();
    expect(shell.created.sidebar?.annotationsPanel?.root.textContent).not.toContain(
      'No annotations',
    );
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[data-action*="retry"]'),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([
        'native-visible-during-failure',
        'native-visible-after-failure',
      ]);
    });
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="status"]'),
    ).toBeNull();
    controller.setAnnotationLoadTestFault(null);
  });
  it('keeps extracted annotations when the derived cache write fails', async () => {
    const [pdf] = files('Books/Cache-write-failure.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const extracted = annotationRecord('extracted-id', 0, {
      kind: 'point',
      point: { x: 1, y: 2 },
    });
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      sink([extracted]);
    });
    Object.assign(createdSession.value, { listAnnotations });
    const cause = new Error('cache write failed');
    const cache = {
      generation: vi.fn(() => 0),
      read: vi.fn(async () => null),
      write: vi.fn(async () => {
        throw cause;
      }),
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    shell.send({ type: 'open-sidebar', tab: 'annotations' });

    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['extracted-id']);
    });
    expect(listAnnotations).toHaveBeenCalledOnce();
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="alert"]'),
    ).toBeNull();
    expect(log).toHaveBeenCalledWith('[abyss-documents] Annotation cache write failed', {
      path: pdf.path,
      cause,
    });
  });
  it('logs the exact extraction page carried through the session error boundary', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const pageFailure = Object.assign(new Error('page failed'), {
      name: 'PdfAnnotationExtractionError',
      pageNumber: 3,
    });
    const cause = new DocumentOpenError(pdf.path, 'Could not read annotations.', pageFailure);
    Object.assign(createdSession.value, {
      listAnnotations: vi.fn(async () => {
        throw cause;
      }),
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'toggle-sidebar' });
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')
      ?.click();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalled();
    });

    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to extract PDF annotations', {
      path: pdf.path,
      page: 3,
      cause,
    });
  });
  it('keeps a confirmed empty extraction when its derived cache write is invalidated', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(
      async (_signal: AbortSignal, sink: (items: readonly never[]) => void) => {
        sink([]);
      },
    );
    Object.assign(createdSession.value, { listAnnotations });
    const cacheWrite = vi.fn(async () => false);
    const cache = {
      generation: vi.fn(() => 0),
      read: vi.fn(async () => null),
      write: cacheWrite,
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'toggle-sidebar' });
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')
      ?.click();
    await vi.waitFor(() => {
      expect(cacheWrite).toHaveBeenCalledOnce();
    });
    expect(shell.created.sidebar?.annotationsPanel?.root.textContent).toContain('No annotations');
    expect(log).not.toHaveBeenCalledWith(
      '[abyss-documents] Failed to extract PDF annotations',
      expect.anything(),
    );
  });
  it('retries extraction after a cache read is invalidated and never renders stale data', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
      sink([]);
    });
    Object.assign(createdSession.value, { listAnnotations });
    const generation = vi.fn(() => 1);
    const cacheRead = vi.fn(async () => {
      throw new StaleAnnotationCacheReadError();
    });
    const cacheWrite = vi.fn(async () => true);
    const cache = {
      generation,
      read: cacheRead,
      write: cacheWrite,
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      undefined,
      { annotationCache: cache },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'toggle-sidebar' });
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="annotations"]')
      ?.click();

    await vi.waitFor(() => {
      expect(listAnnotations).toHaveBeenCalledOnce();
    });
    expect(cacheRead).toHaveBeenCalledWith(pdf.path, pdf.path, 1);
    expect(cacheWrite).toHaveBeenCalledWith(expect.objectContaining({ annotations: [] }), 1);
    expect(shell.created.sidebar?.annotationsPanel?.root.textContent).toContain('No annotations');
  });
  it('mounts a session viewport into the shell document region', async () => {
    beginPluginActivation();
    endPluginActivation();
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    const host = createDiv();

    await controller.open(pdf, host);

    const documentHost = host.querySelector<HTMLElement>('[data-region="document"]');
    expect(documentHost).not.toBeNull();
    expect(createdViewport.mount).toHaveBeenCalledWith(documentHost, expect.any(AbortSignal));
    expect(host.querySelector('[data-region="sidebar"]')).toBeNull();
    expect(
      readerPerformanceSnapshot().marks.filter(({ name }) => name === 'reader-intent'),
    ).toHaveLength(1);
  });

  it('allows close to interrupt a frame awaiting its load event', async () => {
    const [file] = files('Books/Slow.html');
    if (file === undefined) throw new Error('Missing fixture');
    const pending = viewport();
    const started = deferred<void>();
    pending.value.mount = async (_host, signal) => {
      started.resolve();
      if (signal === undefined) throw new Error('Missing open signal');
      await new Promise<void>((done) => {
        signal.addEventListener(
          'abort',
          () => {
            done();
          },
          { once: true },
        );
      });
    };
    const adapter = adapterFor(file.path, session(file.path, pending));
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    const opening = controller.open(file, createDiv());
    await started.promise;
    const closing = controller.close();
    await expect(opening).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    await closing;
    expect(pending.destroy).toHaveBeenCalledOnce();
  });

  it('closes the previous viewport and session before loading another file', async () => {
    const [firstPdf, secondPdf] = files('Books/First.pdf', 'Books/Second.pdf');
    if (firstPdf === undefined || secondPdf === undefined)
      throw new Error('Expected PDF fixtures.');
    const firstViewport = viewport();
    const firstSession = session(firstPdf.path, firstViewport);
    const secondSession = session(secondPdf.path);
    const secondAdapter = adapterFor(secondPdf.path, secondSession);
    const firstAdapter = adapterFor(firstPdf.path, firstSession);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([firstAdapter.value, secondAdapter.value]),
    );
    const host = createDiv();

    await controller.open(firstPdf, host);
    await controller.open(secondPdf, host);

    expect(firstViewport.destroy).toHaveBeenCalledOnce();
    expect(firstSession.close).toHaveBeenCalledOnce();
    expect(firstSession.close.mock.invocationCallOrder[0]).toBeLessThan(
      secondAdapter.open.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('propagates an owned open failure after closing the partial session', async () => {
    const [pdf] = files('Books/Broken.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const cause = new DocumentOpenError(pdf.path, 'Could not create this PDF view.');
    const createdSession = session(pdf.path);
    createdSession.createViewport.mockRejectedValue(cause);
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));

    await expect(controller.open(pdf, createDiv())).rejects.toBe(cause);

    expect(createdSession.close).toHaveBeenCalledOnce();
  });

  it('destroys the active viewport and closes its session exactly once', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    await controller.open(pdf, createDiv());

    await Promise.all([controller.close(), controller.close()]);
    await controller.close();

    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
  });

  it('cancels a queued file before its adapter starts when a newer file wins', async () => {
    const [firstPdf, secondPdf] = files('Books/First.pdf', 'Books/Second.pdf');
    if (firstPdf === undefined || secondPdf === undefined)
      throw new Error('Expected PDF fixtures.');
    const firstSession = session(firstPdf.path);
    const secondSession = session(secondPdf.path);
    const firstAdapter = adapterFor(firstPdf.path, firstSession);
    const secondAdapter = adapterFor(secondPdf.path, secondSession);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([firstAdapter.value, secondAdapter.value]),
    );
    const host = createDiv();

    const firstOpen = controller.open(firstPdf, host);
    const secondOpen = controller.open(secondPdf, host);

    await expect(firstOpen).rejects.toMatchObject({ name: 'DocumentCancelledError' });
    await expect(secondOpen).resolves.toBeUndefined();
    expect(firstAdapter.open).not.toHaveBeenCalled();
    expect(secondAdapter.open).toHaveBeenCalledOnce();
  });

  it('maps an unowned adapter failure to a typed open error', async () => {
    const [pdf] = files('Books/Broken.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const adapter = adapterFor(pdf.path, createdSession);
    const cause = new Error('vault bridge failed');
    adapter.open.mockRejectedValue(cause);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));

    await expect(controller.open(pdf, createDiv())).rejects.toMatchObject({
      name: 'DocumentOpenError',
      path: pdf.path,
      cause,
    });
  });

  it('destroys and closes partial state when viewport mounting fails', async () => {
    const [pdf] = files('Books/Broken.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const cause = new Error('viewer mount failed');
    createdViewport.mount.mockRejectedValue(cause);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));

    await expect(controller.open(pdf, createDiv())).rejects.toMatchObject({
      name: 'DocumentOpenError',
      cause,
    });
    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
  });

  it('preserves the primary open failure while logging partial cleanup failure', async () => {
    const [pdf] = files('Books/Broken.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const cause = new DocumentOpenError(pdf.path, 'Could not create this PDF view.');
    const createdSession = session(pdf.path);
    createdSession.createViewport.mockRejectedValue(cause);
    createdSession.close.mockRejectedValue(new Error('partial close failed'));
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(controller.open(pdf, createDiv())).rejects.toBe(cause);

    expect(log).toHaveBeenCalledOnce();
  });

  it('attempts both active cleanup operations and keeps the first error', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const firstCause = new Error('viewport cleanup failed');
    createdViewport.destroy.mockRejectedValue(firstCause);
    const createdSession = session(pdf.path, createdViewport);
    createdSession.close.mockRejectedValue(new Error('session cleanup failed'));
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    await controller.open(pdf, createDiv());

    await expect(controller.close()).rejects.toBe(firstCause);

    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
    await expect(controller.close()).resolves.toBeUndefined();
  });

  it('normalizes a non-error cleanup rejection', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    createdSession.close.mockRejectedValue('worker vanished');
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    await controller.open(pdf, createDiv());

    await expect(controller.close()).rejects.toThrow('Unknown reader cleanup failure');
  });

  it('restores the reader profile', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState({
      profile: 'dark',
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      undefined,
      profiles.value,
    );

    await controller.open(pdf, createDiv());

    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith(
      resolved(BUILTIN_PROFILES.dark),
    );
    expect(profiles.updateProfile).not.toHaveBeenCalled();
  });

  it('saves the shared profile when the current profile changes', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState();
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      profiles.value,
    );
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-profile', profile: 'light' });

    expect(profiles.updateProfile).toHaveBeenCalledWith('light');
    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith(
      resolved(BUILTIN_PROFILES.light),
    );
    expect(shell.created.root.getAttribute('data-reading-profile')).toBe('light');
  });

  it('keeps the chosen layout reflected in the toolbar without creating a second reader setting surface', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const layout: ReaderLayout = { pages: 'facing', scrolling: 'page-by-page' };
    const menuChoices = captureMenuChoices();
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-layout', layout });

    expect(createdSession.createViewport).toHaveBeenCalledOnce();
    shell.created.root.querySelector<HTMLButtonElement>('[data-control="overflow"]')?.click();
    expect(menuChoices.find((choice) => choice.title === 'Two pages')?.checked).toBe(true);
    expect(menuChoices.find((choice) => choice.title === 'Continuous scrolling')?.checked).toBe(
      false,
    );
  });

  it('restores the reader layout and saves later choices', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(8);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const state = profileState({
      layout: { pages: 'facing', scrolling: 'continuous' },
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());

    expect(createdViewport.setLayout).toHaveBeenCalledWith({
      pages: 'facing',
      scrolling: 'continuous',
    });
    shell.send({
      type: 'set-layout',
      layout: { pages: 'single', scrolling: 'page-by-page' },
    });

    expect(createdViewport.setLayout).toHaveBeenLastCalledWith({
      pages: 'single',
      scrolling: 'page-by-page',
    });
    expect(state.updateLayout).toHaveBeenCalledWith({ pages: 'single', scrolling: 'page-by-page' });
  });

  it('steps between facing spreads while direct even-page entry stays exact', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(8);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const state = profileState({
      layout: { pages: 'facing', scrolling: 'page-by-page' },
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    createdViewport.emit({ type: 'page-change', pageIndex: 3 });

    shell.send({ type: 'previous-page' });
    shell.send({ type: 'next-page' });
    shell.send({ type: 'go-to-page', pageIndex: 5 });
    shell.send({ type: 'zoom-step', direction: 1 });

    expect(createdViewport.goTo).toHaveBeenNthCalledWith(1, { pageIndex: 0 });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(2, { pageIndex: 2 });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(3, { pageIndex: 5 });
    createdViewport.emit({ type: 'page-change', pageIndex: 5 });
    shell.send({ type: 'next-page' });
    shell.send({ type: 'next-page' });
    expect(createdViewport.goTo).toHaveBeenCalledTimes(4);
    expect(createdViewport.goTo).toHaveBeenLastCalledWith({ pageIndex: 6 });
    expect(createdViewport.stepScale).toHaveBeenCalledWith(1);
  });

  it('keeps superseded and aborted navigation rejections quiet', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(8);
    const staleNavigation = deferred<void>();
    const staleReturned = deferred<void>();
    createdViewport.goTo
      .mockImplementationOnce(async () => {
        try {
          await staleNavigation.promise;
        } finally {
          staleReturned.resolve();
        }
      })
      .mockResolvedValue(undefined);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    createdViewport.emit({ type: 'page-change', pageIndex: 2 });

    shell.send({ type: 'previous-page' });
    shell.send({ type: 'previous-page' });
    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledTimes(2);
    });
    staleNavigation.reject(new Error('superseded request failed'));
    await staleReturned.promise;
    await Promise.resolve();

    const abortReturned = deferred<void>();
    createdViewport.goTo.mockImplementationOnce(async () => {
      try {
        throw new DOMException('navigation cancelled', 'AbortError');
      } finally {
        abortReturned.resolve();
      }
    });
    shell.send({ type: 'next-page' });
    await abortReturned.promise;
    await Promise.resolve();

    expect(notice).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(createdViewport.goTo).toHaveBeenCalledTimes(3);
    });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(3, { pageIndex: 1 });
  });

  it('keeps an active layout when unrelated reading settings refresh', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(8);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const state = profileState({});
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    shell.send({
      type: 'set-layout',
      layout: { pages: 'facing', scrolling: 'page-by-page' },
    });
    (state.value.reading.custom as { brightness: number }).brightness = 1.25;

    controller.refreshReadingSettings();

    expect(createdViewport.setLayout).toHaveBeenLastCalledWith({
      pages: 'facing',
      scrolling: 'page-by-page',
    });

    expect(createdViewport.setLayout).toHaveBeenCalledTimes(2);
  });

  it('contains synchronous scale, step, and layout failures at the reader boundary', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    createdViewport.setScale.mockImplementationOnce(() => {
      throw new Error('scale failed');
    });
    createdViewport.stepScale.mockImplementationOnce(() => {
      throw new Error('step failed');
    });
    createdViewport.setLayout.mockImplementationOnce(() => {
      throw new Error('layout failed');
    });

    shell.send({ type: 'set-scale', scale: 1.25 });
    shell.send({ type: 'zoom-step', direction: 1 });
    shell.send({
      type: 'set-layout',
      layout: { pages: 'facing', scrolling: 'continuous' },
    });

    expect(notices).toHaveBeenCalledWith('Could not change zoom. scale failed', undefined);
    expect(notices).toHaveBeenCalledWith('Could not change zoom. step failed', undefined);
    expect(notices).toHaveBeenCalledWith('Could not change page layout. layout failed', undefined);
    expect(log).toHaveBeenCalledTimes(3);
  });

  it('reports a native comment mutation failure once at the reader Notice boundary', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    const event = {
      type: 'annotation-mutation-error',
      action: 'save-comment',
      cause: new Error('comment setter rejected'),
    } as const;

    createdViewport.emit(event);
    createdViewport.emit(event);

    expect(notices).toHaveBeenCalledOnce();
    expect(notices).toHaveBeenCalledWith(
      'Could not save PDF annotation comment. comment setter rejected',
      undefined,
    );
    expect(log).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['change-color', 'Could not change PDF annotation color. native rejected'],
    ['delete-comment', 'Could not delete PDF annotation comment. native rejected'],
    ['delete-annotation', 'Could not delete PDF annotation. native rejected'],
  ] as const)('labels the %s native failure action precisely', async (action, message) => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
    );
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    createdViewport.emit({
      type: 'annotation-mutation-error',
      action,
      cause: new Error('native rejected'),
    });

    expect(notices).toHaveBeenCalledWith(message, undefined);
  });

  it('retains the active annotation color when it remains in a refreshed palette', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = editableViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        author: '',
        markdownTemplate: '',
        palette: [
          { color: '#ffd400', meaning: '', name: 'Yellow' },
          { color: '#123456', meaning: '', name: 'Ocean' },
        ],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'set-annotation-color', tool: 'highlight', color: '#123456' });

    controller.refreshReadingSettings();

    expect(shell.created.annotationToolbar?.color).toBe('#123456');
  });

  it('falls back when settings remove the active interactive Highlight color', async () => {
    const [pdf] = files('Books/Removed-highlight-color.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = interactiveViewport();
    const createdSession = session(pdf.path, createdViewport);
    Object.assign(createdSession.value, {
      annotationCapabilities: { readOnlyReason: null },
      capabilities: new Set(['annotation-write']),
    });
    const state = profileState();
    Object.assign(state.value, {
      annotations: {
        palette: [
          { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
          { color: '#123456', meaning: 'Question', name: 'Ocean' },
        ],
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
      state.value,
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'set-annotation-color', tool: 'highlight', color: '#123456' });
    Object.assign(state.value.annotations as object, {
      palette: [{ color: '#e56eee', meaning: 'Follow up', name: 'Magenta' }],
    });

    controller.refreshReadingSettings();

    expect(shell.created.annotationToolbar?.colorFor('highlight')).toBe('#e56eee');
    shell.created.annotationToolbar?.root
      .querySelector<HTMLButtonElement>('[data-annotation-tool="highlight"]')
      ?.click();
    await vi.waitFor(() => {
      expect(createdViewport.setQuickHighlight).toHaveBeenLastCalledWith({
        color: '#e56eee',
        enabled: true,
      });
    });
  });

  it('uses original document colors by default', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      undefined,
      profiles.value,
    );

    await controller.open(pdf, createDiv());

    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith({
      pageColors: null,
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });
  });

  it('updates Follow Obsidian for owner-document theme changes without rewriting stored profile state', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const host = createDiv();
    host.doc.body.removeClass('theme-light');
    host.doc.body.addClass('theme-dark');
    const createdViewport = viewport();
    const shell = capturingShellFactory();
    createdViewport.setReadingColors.mockImplementation((colors: ReturnType<typeof resolved>) => {
      createdViewport.value.imagesInverted =
        colors.pageColors.background === BUILTIN_PROFILES.dark.background;
    });
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState({
      profile: 'follow-obsidian',
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      profiles.value,
    );
    await controller.open(pdf, host);
    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith({
      pageColors: {
        background: BUILTIN_PROFILES.dark.background,
        foreground: BUILTIN_PROFILES.dark.foreground,
      },
      brightness: BUILTIN_PROFILES.dark.brightness,
      contrast: BUILTIN_PROFILES.dark.contrast,
      imageDim: BUILTIN_PROFILES.dark.imageDim,
    });

    expect(shell.created.toolbar.imagesInverted).toBe(true);
    host.doc.body.removeClass('theme-dark');
    host.doc.body.addClass('theme-light');
    await vi.waitFor(() => {
      expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith({
        pageColors: {
          background: BUILTIN_PROFILES.light.background,
          foreground: BUILTIN_PROFILES.light.foreground,
        },
        brightness: BUILTIN_PROFILES.light.brightness,
        contrast: BUILTIN_PROFILES.light.contrast,
        imageDim: BUILTIN_PROFILES.light.imageDim,
      });
    });

    expect(shell.created.toolbar.imagesInverted).toBe(false);
    expect(profiles.value.profile).toBe('follow-obsidian');
    expect(profiles.updateProfile).not.toHaveBeenCalled();
  });

  it('reapplies bounded custom appearance settings to an active custom profile', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState({ profile: 'custom' });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      undefined,
      profiles.value,
    );
    await controller.open(pdf, createDiv());
    (profiles.value.reading.custom as { brightness: number }).brightness = 9;

    controller.refreshReadingSettings();

    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith(
      expect.objectContaining({ brightness: 1.5 }),
    );
  });

  it('routes navigation and scale intents and follows viewport page events', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());

    createdViewport.emit({ type: 'page-change', pageIndex: 1 });
    shell.send({ type: 'previous-page' });
    shell.send({ type: 'next-page' });
    shell.send({ type: 'go-to-page', pageIndex: 99 });
    shell.send({ type: 'set-scale', scale: 'page-fit' });
    createdViewport.emit({ type: 'scale-change', scale: 1.25 });
    shell.send({ type: 'toggle-sidebar' });

    expect(createdViewport.goTo).toHaveBeenNthCalledWith(1, { pageIndex: 0 });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(2, { pageIndex: 1 });
    expect(createdViewport.goTo).toHaveBeenNthCalledWith(3, { pageIndex: 2 });
    expect(createdViewport.setScale).toHaveBeenCalledWith('page-fit');
  });

  it('opens the lazy outline from the toolbar but never for deep navigation', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    createdSession.value.getOutline = vi.fn(async () => [
      { id: 'chapter', label: 'Chapter', target: { pageIndex: 1 }, children: [] },
    ]);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());

    shell.send({ type: 'go-to-page', pageIndex: 1 });
    expect(shell.created.sidebar).toBeNull();

    shell.send({ type: 'toggle-sidebar' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.outlinePanel?.root.textContent).toContain('Chapter');
    });
    expect(shell.created.sidebar?.activeTab).toBe('outline');
    shell.created.sidebar?.outlinePanel?.root
      .querySelector<HTMLElement>('[data-outline-id="chapter"]')
      ?.click();
    expect(createdViewport.goTo).toHaveBeenLastCalledWith({ pageIndex: 1 });
    shell.send({ type: 'toggle-sidebar' });
    expect(shell.created.sidebar?.isOpen).toBe(false);
  });

  it('keeps outline navigation and scrolling in sync without a page change', async () => {
    const [pdf] = files('Books/Headings.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(4);
    const createdSession = session(pdf.path, createdViewport);
    const at = (y: number) => ({
      coordinateSpace: 'pdf-points-bottom-left' as const,
      pageIndex: 1,
      y,
    });
    createdSession.value.getOutline = vi.fn(async () => [
      { id: 'early', label: 'Early', target: at(668), children: [] },
      { id: 'late', label: 'Late', target: at(177), children: [] },
    ]);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    createdViewport.emit({ type: 'page-change', pageIndex: 1 });
    createdViewport.emit({ type: 'reading-position', location: at(600) });
    shell.send({ type: 'toggle-sidebar' });
    const root = shell.created.sidebar?.outlinePanel?.root;
    const active = () =>
      root?.querySelector('[aria-current="location"]')?.getAttribute('aria-label');
    await vi.waitFor(() => {
      expect(active()).toBe('Early');
    });
    root?.querySelector<HTMLElement>('[data-outline-id="late"]')?.click();
    await vi.waitFor(() => {
      expect(active()).toBe('Late');
    });
    expect(createdViewport.goTo).toHaveBeenLastCalledWith(at(177));
    root
      ?.querySelector<HTMLElement>('[data-outline-id="early"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await vi.waitFor(() => {
      expect(active()).toBe('Early');
    });
    expect(createdViewport.goTo).toHaveBeenLastCalledWith(at(668));
    createdViewport.emit({ type: 'reading-position', location: at(150) });
    expect(active()).toBe('Late');
    createdViewport.emit({ type: 'page-change', pageIndex: 2 });
    shell.send({ type: 'next-page' });
    expect(createdViewport.goTo).toHaveBeenLastCalledWith({ pageIndex: 3 });
  });

  it('contains an outline-loading failure at one visible and diagnostic boundary', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const cause = new Error('destination table is damaged');
    createdSession.value.getOutline = vi.fn(async () => {
      throw cause;
    });
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    controller.showOutline();

    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledWith(
        'Could not load document outline. destination table is damaged',
        undefined,
      );
    });
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to load PDF outline', {
      path: pdf.path,
      cause,
    });
    expect(shell.created.sidebar?.outlinePanel?.root.textContent).toContain(
      'No outline available.',
    );
  });

  it('gives repeated search clicks priority over a pending outline jump and cancels outdated errors', async () => {
    const [pdf] = files('Books/Sequence.pdf');
    if (pdf === undefined) throw new Error('Expected PDF');
    const created = viewport(5);
    const indicateLocation = vi.fn();
    Object.assign(created.value, { indicateLocation });
    const opened = session(pdf.path, created);
    opened.value.getOutline = vi.fn(async () => [
      { id: 'chapter', label: 'Chapter', target: { pageIndex: 3 }, children: [] },
    ]);
    const shell = capturingShellFactory();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, opened).value]),
      shell.createShell,
    );
    const jump = deferred<undefined>();
    const stale = deferred<undefined>();
    created.goTo.mockImplementationOnce(() => jump.promise);
    created.selectSearchHit.mockImplementationOnce(() => stale.promise);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'outline' });
    const root = shell.created.root;
    await vi.waitFor(() => {
      expect(root.querySelector('[data-outline-id="chapter"]')).not.toBeNull();
    });
    root.querySelector<HTMLElement>('[data-outline-id="chapter"]')?.click();
    expect(created.goTo).toHaveBeenCalledWith({ pageIndex: 3 });
    shell.send({ type: 'open-sidebar', tab: 'search' });
    const input = shell.created.sidebar?.searchPanel?.input;
    if (input === undefined) throw new Error('Missing input');
    input.value = 'text';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const hit = { id: 'first', pageIndex: 1, matchIndex: 0, preview: 'text', previewMatches: [] };
    created.emit({
      type: 'search-results',
      results: { query: 'text', hits: [hit], complete: true },
    });
    const row = root.querySelector<HTMLButtonElement>('[data-search-result]');
    row?.click();
    row?.click();
    jump.resolve(undefined);
    stale.reject(new Error('stale'));
    await waitForAnimationFrame();
    expect(indicateLocation).not.toHaveBeenCalled();
    expect(created.selectSearchHit).toHaveBeenCalledTimes(2);
    expect(created.selectSearchHit).toHaveBeenLastCalledWith(hit, 'text');
    expect(notice).not.toHaveBeenCalled();
    shell.send({ type: 'next-page' });
    expect(created.goTo).toHaveBeenLastCalledWith({ pageIndex: 1 });
    await controller.close();
  });

  function hybridSearchReader() {
    const path = 'Books/Guide.pdf';
    const app = App.createConfigured__({ files: { [path]: '' } });
    const vp = viewport();
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(path, session(path, vp)).value]),
      shell.createShell,
    );
    const leaf = WorkspaceLeaf.create2__(app).asOriginalType3__();
    const view = new AbyssDocumentView(leaf, { createController: () => controller });
    const reveal = vi.fn();
    const lifetime = new AbortController();
    const search = vi.fn(async () => [
      { page: 2, snippet: 'Birds change course in flight' },
      { page: 1, snippet: 'The northern route' },
    ]);
    const provider = { signal: lifetime.signal, search, reveal };
    view.contentEl.addEventListener('hybrid-search:document-v1', (event) => {
      (event as CustomEvent<(value: unknown) => void>).detail(provider);
    });
    return { path, vp, shell, controller, view, reveal, lifetime, search };
  }

  it('reveals the selected semantic preview on Enter only after navigation arrives', async () => {
    const { path, vp, shell, controller, view, reveal, lifetime, search } = hybridSearchReader();
    await view.setState({ file: path }, { history: false });
    controller.searchDocument();
    const panel = shell.created.sidebar?.searchPanel;
    if (panel === undefined) throw new Error('Expected a search panel.');
    const choices = new Map<string, () => void>();
    captureMenuChoices(choices);
    vi.spyOn(Menu.prototype, 'showAtMouseEvent').mockReturnThis();
    view.contentEl
      .querySelector('[data-sidebar-tab="search"]')
      ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    choices.get('Semantic')?.();
    panel.restoreQuery('migration');
    await vi.waitFor(() => {
      expect(panel.root.textContent).toContain('Birds change course');
    });
    expect(vp.goTo).not.toHaveBeenCalled();
    const arrival = deferred<undefined>();
    vp.goTo.mockReturnValueOnce(arrival.promise);
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(vp.goTo).toHaveBeenCalledExactlyOnceWith({ pageIndex: 1 });
    expect(reveal).not.toHaveBeenCalled();
    arrival.resolve(undefined);
    await arrival.promise;
    expect(reveal).toHaveBeenCalledExactlyOnceWith(
      shell.created.documentHost,
      2,
      'Birds change course in flight',
    );
    expect(vp.selectSearchHit).not.toHaveBeenCalled();
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await Promise.resolve();
    expect(reveal).toHaveBeenLastCalledWith(shell.created.documentHost, 1, 'The northern route');
    const list = panel.root.querySelector('ul');
    if (list === null) throw new Error('Expected the search result list.');
    list.scrollTop = 42;
    controller.showOutline();
    controller.searchDocument();
    shell.created.closeSidebar();
    controller.searchDocument();
    expect(shell.created.sidebar?.searchPanel?.input.value).toBe('migration');
    expect(list.scrollTop).toBe(42);
    expect(list.querySelector('[aria-current=true]')?.textContent).toContain('The northern route');
    expect(search).toHaveBeenCalledOnce();
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    lifetime.abort();
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledTimes(2);
    await controller.close();
  });

  it('reveals ephemeral search snippets on opening and reusing a PDF without replaying stale hits', async () => {
    const { path, vp, shell, controller, view, reveal } = hybridSearchReader();
    const mount = deferred<undefined>();
    vp.mount.mockReturnValueOnce(mount.promise);
    const opening = view.setState({ file: path }, { history: false });
    await vi.waitFor(() => {
      expect(vp.mount).toHaveBeenCalledOnce();
    });
    view.setEphemeralState({ subpath: '#page=3', hybridSearchSnippet: 'Opening hit' });
    expect(reveal).not.toHaveBeenCalled();
    mount.resolve(undefined);
    await opening;
    expect(vp.goTo).toHaveBeenCalledWith({ pageIndex: 2 });
    expect(reveal).toHaveBeenCalledExactlyOnceWith(shell.created.documentHost, 3, 'Opening hit');
    const delayed = deferred<undefined>();
    vp.goTo.mockReturnValueOnce(delayed.promise);
    view.setEphemeralState({ subpath: '#page=1', hybridSearchSnippet: 'Superseded' });
    view.setEphemeralState({ subpath: '#page=2', hybridSearchSnippet: 'Latest hit' });
    delayed.resolve(undefined);
    await delayed.promise;
    expect(vp.goTo).toHaveBeenLastCalledWith({ pageIndex: 1 });
    expect(reveal).toHaveBeenLastCalledWith(shell.created.documentHost, 2, 'Latest hit');
    view.setEphemeralState({ subpath: '#page=1' });
    await Promise.resolve();
    expect(vp.goTo).toHaveBeenLastCalledWith({ pageIndex: 0 });
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(shell.created.sidebar).toBeNull();
    await controller.close();
  });

  it('opens the previewed EPUB section from ephemeral state and ignores invalid destinations', async () => {
    const path = 'Stars.epub';
    const app = App.createConfigured__({ files: { [path]: '' } });
    const vp = viewport(0);
    const book = session(path, vp);
    const second = { coordinateSpace: 'text', section: 1, address: 'epubcfi(/6/4)' };
    Object.assign(book.value, {
      sectionLocation: (section: number) => (section === 1 ? second : undefined),
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(path, book).value]),
      capturingShellFactory().createShell,
    );
    const leaf = WorkspaceLeaf.create2__(app).asOriginalType3__();
    const view = new AbyssDocumentView(leaf, { createController: () => controller });
    await view.setState({ file: path }, { history: false });
    view.setEphemeralState({ hybridSearchSection: 1 });
    view.setEphemeralState({ hybridSearchSection: 7 });
    view.setEphemeralState({ hybridSearchSection: '1' });
    expect(vp.goTo).toHaveBeenCalledExactlyOnceWith(second);
    await controller.close();
  });

  it('opens the selected passage in exactly the requested book and retains Default search', async () => {
    const path = 'Stories/Stars.epub';
    const app = App.createConfigured__({ files: { [path]: '' } });
    const vp = viewport(0);
    const book = session(path, vp);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(path, book).value]),
      shell.createShell,
    );
    const view = new AbyssDocumentView(WorkspaceLeaf.create2__(app).asOriginalType3__(), {
      createController: () => controller,
    });
    await view.setState({ file: path }, { history: false });
    const passage = {
      section: 1,
      source: 'b.xhtml',
      exact: 'night',
      prefix: 'again ',
      suffix: '!',
      start: 17,
      end: 22,
      kind: 'literal',
      version: 'v2',
      heading: 'Night',
    };
    const state = { hybridSearchPath: path, hybridSearchPassage: passage, hybridSearchSection: 1 };
    view.setEphemeralState({ ...state, hybridSearchPath: 'Other.epub' });
    expect(vp.selectSearchHit).not.toHaveBeenCalled();
    view.setEphemeralState(state);
    expect(vp.selectSearchHit).toHaveBeenCalledWith(expect.objectContaining({ passage }), '');
    const lifetime = new AbortController();
    const search = vi.fn(async () => [
      { page: 2, snippet: 'again night!', passage },
      {
        page: 2,
        snippet: 'night mark',
        passage: { ...passage, kind: 'annotation', annotation: 'book-mark' },
      },
    ]);
    view.contentEl.addEventListener('hybrid-search:document-v1', (event) => {
      (event as CustomEvent<(v: unknown) => void>).detail({
        supportsBooks: true,
        signal: lifetime.signal,
        search,
      });
    });
    controller.searchDocument();
    const panel = shell.created.sidebar?.searchPanel;
    if (panel === undefined) throw new Error('Missing panel');
    const choices = new Map<string, () => void>();
    captureMenuChoices(choices);
    vi.spyOn(Menu.prototype, 'showAtMouseEvent').mockReturnThis();
    view.contentEl
      .querySelector('[data-sidebar-tab="search"]')
      ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    choices.get('Fulltext')?.();
    panel.restoreQuery('night');
    await vi.waitFor(() => {
      expect(panel.root.textContent).toContain('again night!');
    });
    expect(panel.root.textContent).toContain('Night');
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(vp.selectSearchHit).toHaveBeenCalledTimes(2);
    const resolveMark = vi.spyOn(controller, 'resolveAnnotationLink').mockResolvedValue(true);
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(resolveMark).toHaveBeenCalledExactlyOnceWith({ id: 'book-mark' });
    expect(vp.goTo).not.toHaveBeenCalled();
    lifetime.abort();
    expect(vp.search).toHaveBeenCalledWith('night');
    await controller.close();
  });

  it('passes the chosen literal occurrence to the PDF highlighter', async () => {
    const { view, path, reveal, shell, controller } = hybridSearchReader();
    await view.setState({ file: path }, { history: false });
    const passage = {
      section: 1,
      source: '2',
      exact: 'night',
      prefix: 'again ',
      suffix: '!',
      start: 17,
      end: 22,
      kind: 'literal',
      version: 'v2',
      heading: '',
    };
    view.setEphemeralState({
      subpath: '#page=2',
      hybridSearchPath: path,
      hybridSearchSnippet: 'again night!',
      hybridSearchPassage: passage,
    });
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledWith(shell.created.documentHost, 2, 'again night!', passage);
    await controller.close();
  });
  it('keeps document search query, selected PDF match, and target page synchronized', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport(3);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const host = createDiv();
    host.doc.body.append(host);
    await controller.open(pdf, host);
    const OwnerKeyboardEvent = (
      shell.created.root.win as Window & {
        KeyboardEvent: typeof KeyboardEvent;
      }
    ).KeyboardEvent;
    const OwnerEvent = (shell.created.root.win as Window & { Event: typeof Event }).Event;
    shell.created.documentHost.dispatchEvent(
      new OwnerKeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        metaKey: true,
        key: 'f',
      }),
    );
    const input = shell.created.sidebar?.searchPanel?.input;
    if (input === undefined) throw new Error('Expected document search input.');
    input.value = 'needle';
    input.dispatchEvent(new OwnerEvent('input', { bubbles: true }));
    createdViewport.emit({
      type: 'search-results',
      results: {
        query: 'needle',
        complete: true,
        hits: [
          {
            id: 'first',
            pageIndex: 0,
            matchIndex: 0,
            preview: 'First needle',
            previewMatches: [{ end: 12, start: 6 }],
          },
          {
            id: 'second',
            pageIndex: 2,
            matchIndex: 0,
            preview: 'Second needle',
            previewMatches: [{ end: 13, start: 7 }],
          },
        ],
      },
    });
    shell.created.sidebar?.searchPanel?.root
      .querySelectorAll<HTMLButtonElement>('[data-search-result]')[1]
      ?.click();

    expect(createdViewport.search).toHaveBeenCalledWith('needle');
    await vi.waitFor(() => {
      expect(createdViewport.selectSearchHit).toHaveBeenCalledWith(
        {
          id: 'second',
          pageIndex: 2,
          matchIndex: 0,
          preview: 'Second needle',
          previewMatches: [{ end: 13, start: 7 }],
        },
        'needle',
      );
    });
    expect(createdViewport.goTo).not.toHaveBeenCalled();

    shell.created.sidebar?.searchPanel?.root
      .querySelector<HTMLButtonElement>('[data-action="previous-result"]')
      ?.click();
    await vi.waitFor(() => {
      expect(createdViewport.selectSearchHit).toHaveBeenLastCalledWith(
        {
          id: 'first',
          pageIndex: 0,
          matchIndex: 0,
          preview: 'First needle',
          previewMatches: [{ end: 12, start: 6 }],
        },
        'needle',
      );
    });

    input.dispatchEvent(new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(createdViewport.search).toHaveBeenLastCalledWith('');
    const restoreFocus = vi.spyOn(shell.created.toolbar.sidebarButton, 'focus');
    input.dispatchEvent(new OwnerKeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(shell.created.sidebar?.isOpen).toBe(false);
    expect(createdViewport.focus).not.toHaveBeenCalled();
    expect(restoreFocus).toHaveBeenCalledOnce();
    await controller.close();
    host.remove();
  });

  it('loads the outline once when its tab is selected after Search opened first', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const getOutline = vi.fn(async () => [
      { id: 'chapter', label: 'Late outline', target: { pageIndex: 1 }, children: [] },
    ]);
    createdSession.value.getOutline = getOutline;
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    await controller.open(pdf, createDiv());
    controller.searchDocument();

    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="outline"]')
      ?.click();

    await vi.waitFor(() => {
      expect(shell.created.sidebar?.outlinePanel?.root.textContent).toContain('Late outline');
    });
    expect(getOutline).toHaveBeenCalledOnce();
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="search"]')
      ?.click();
    shell.created.sidebar?.root
      .querySelector<HTMLButtonElement>('[data-sidebar-tab="outline"]')
      ?.click();
    expect(getOutline).toHaveBeenCalledOnce();
  });

  it('contains a timed-out search selection at the active reader boundary', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const cause = new DOMException('PDF search selection timed out.', 'TimeoutError');
    createdViewport.selectSearchHit.mockRejectedValueOnce(cause);
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    controller.searchDocument();
    const input = shell.created.sidebar?.searchPanel?.input;
    if (input === undefined) throw new Error('Expected search input.');
    const OwnerEvent = (input.win as Window & { Event: typeof Event }).Event;
    input.value = 'needle';
    input.dispatchEvent(new OwnerEvent('input', { bubbles: true }));
    createdViewport.emit({
      type: 'search-results',
      results: {
        query: 'needle',
        complete: true,
        hits: [
          {
            id: 'hit',
            pageIndex: 1,
            matchIndex: 0,
            preview: 'Needle',
            previewMatches: [{ end: 6, start: 0 }],
          },
        ],
      },
    });
    shell.created.sidebar?.searchPanel?.root
      .querySelector<HTMLButtonElement>('[data-search-result]')
      ?.click();

    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledWith(
        'Could not select search result. PDF search selection timed out.',
        undefined,
      );
    });
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to select PDF search result', {
      hitId: 'hit',
      cause,
    });
  });

  it('ignores reader commands and render errors when no interactive action is needed', async () => {
    const controller = new ReaderController(new DocumentAdapterRegistry([]));
    controller.showOutline();
    controller.searchDocument();

    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const activeController = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    const host = createDiv();
    await activeController.open(pdf, host);
    createdViewport.emit({ type: 'render-error', pageIndex: 0, cause: new Error('render') });
    activeController.searchDocument();
    expect(host.querySelector('[data-sidebar-panel="search"]')).not.toBeNull();
    await activeController.close();
    expect(createdViewport.destroy).toHaveBeenCalledOnce();
  });

  it('reports a failed remembered-profile write without changing the active rendering', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState();
    const cause = new Error('settings write failed');
    profiles.updateProfile.mockRejectedValueOnce(cause);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      profiles.value,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    shell.send({ type: 'set-profile', profile: 'dark' });
    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledWith(
        'Could not remember reading profile. settings write failed',
        undefined,
      );
    });

    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith(
      resolved(BUILTIN_PROFILES.dark),
    );
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to remember PDF reading profile', {
      profile: 'dark',
      cause,
    });
  });

  it('reports a failed remembered-layout write without changing the active layout', async () => {
    const [pdf] = files('Books/Layout-persistence-failure.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState();
    const cause = new Error('layout settings write failed');
    profiles.updateLayout.mockRejectedValueOnce(cause);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      profiles.value,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    const layout = { pages: 'facing', scrolling: 'page-by-page' } as const;

    shell.send({ type: 'set-layout', layout });
    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledWith(
        'Could not remember page layout. layout settings write failed',
        undefined,
      );
    });

    expect(createdViewport.setLayout).toHaveBeenLastCalledWith(layout);
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to remember PDF page layout', {
      layout,
      cause,
    });
    await controller.close();
  });

  it('falls back to Default when persisted settings contain an unknown profile id', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const profiles = profileState({ profile: 'unknown' as ReadingProfileId });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      undefined,
      profiles.value,
    );

    await controller.open(pdf, createDiv());

    expect(createdViewport.setReadingColors).toHaveBeenLastCalledWith({
      pageColors: null,
      brightness: 1,
      contrast: 1,
      imageDim: 0,
    });
  });

  it('cleans the viewport event subscription with the active reader', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    await controller.open(pdf, createDiv());

    await controller.close();

    expect(createdViewport.unsubscribe).toHaveBeenCalledOnce();
  });

  it('still closes the viewport and session when event unsubscription fails', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const cause = new Error('subscription cleanup failed');
    createdViewport.unsubscribe.mockImplementation(() => {
      throw cause;
    });
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    await controller.open(pdf, createDiv());

    await expect(controller.close()).rejects.toBe(cause);

    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
  });

  it('unsubscribes once and tears down resources when theme observation setup fails', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const cause = new Error('theme observation failed');
    vi.spyOn(ReaderShell.prototype, 'onThemeChange').mockImplementationOnce(() => {
      throw cause;
    });
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));

    await expect(controller.open(pdf, createDiv())).rejects.toMatchObject({ cause });

    expect(createdViewport.unsubscribe).toHaveBeenCalledOnce();
    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
  });

  it('shows one actionable failure when page navigation rejects', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const navigationCause = new Error('destination is unavailable');
    createdViewport.goTo.mockImplementation(async () => {
      throw navigationCause;
    });
    const createdSession = session(pdf.path, createdViewport);
    const adapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());

    shell.send({ type: 'go-to-page', pageIndex: 1 });
    await vi.waitFor(() => {
      expect(notice).toHaveBeenCalledWith(
        'Could not go to page 2. destination is unavailable',
        undefined,
      );
    });

    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to navigate PDF page', {
      pageIndex: 1,
      cause: navigationCause,
    });
  });

  it('connects native dirty revisions to invisible autosave and force-save verification', async () => {
    beginPluginActivation();
    endPluginActivation();
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/First.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = viewport();
      const createdSession = session(pdf.path, createdViewport);
      const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const dirtyListeners: Array<(revision: number) => void> = [];
      const source: NativeEditableSaveSession = {
        baseToken,
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(async () => ({ revision: 1, baseToken, bytes: new Uint8Array([1]) })),
        commit: vi.fn(),
        destroy: vi.fn(),
      };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          dirtyListeners.push(onRevision);
          return source;
        },
      });
      const save = vi.fn(async (request: NativeDocumentSaveRequest) => ({
        verified: true as const,
        generation: request.revision,
        sha256: 'b'.repeat(64),
        byteSize: 5,
        committedAt: '2026-08-13T00:00:00.000Z' as never,
      }));
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        shell.createShell,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      shell.created.openAnnotationEditor({
        onClose: () => undefined,
        onCreate: () => 'dismissed',
        onDelete: () => false,
        onUpdate: () => false,
        palette: [],
        target: {
          annotation: annotationRecord('autosave-focus', 0, {
            kind: 'point',
            point: { x: 10, y: 20 },
          }),
          kind: 'readonly',
        },
      });

      dirtyListeners[0]?.(1);
      await vi.advanceTimersByTimeAsync(5_250);
      expect(save).not.toHaveBeenCalled();
      shell.created.closeAnnotationEditor();
      await Promise.resolve();
      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]?.[0]).toMatchObject({ path: pdf.path, revision: 1, source });

      dirtyListeners[0]?.(2);
      shell.created.openAnnotationEditor({
        onClose: () => undefined,
        onCreate: () => 'dismissed',
        onDelete: () => false,
        onUpdate: () => false,
        palette: [],
        target: {
          annotation: annotationRecord('manual-focus', 0, {
            kind: 'point',
            point: { x: 10, y: 20 },
          }),
          kind: 'readonly',
        },
      });
      await controller.saveDocument();
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]?.[0]).toMatchObject({ revision: 2 });
      expect(document.querySelector('[data-autosave]')).toBeNull();
      expect(readerPerformanceSnapshot()).toMatchObject({
        counters: { annotationSaves: 2 },
        samples: { annotationSaveMs: [expect.any(Number), expect.any(Number)] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a selection clear during deletion force autosave before the editor closes', async () => {
    const [pdf] = files('Books/Delete-paint.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const vp = interactiveViewport();
    const closing = deferred<undefined>();
    vp.abortInteraction.mockReturnValueOnce(closing.promise);
    const doc = session(pdf.path, vp);
    const token = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    let markDirty: ((dirty: boolean) => void) | undefined;
    vp.editor.onDirty = (listener) => {
      markDirty = listener;
      return () => undefined;
    };
    Object.assign(doc.value, {
      createNativeEditableSession: (revision: (value: number) => void) =>
        retainedNativeSession(token, vp.editor, revision),
    });
    const save = vi.fn(async () => ({
      verified: true as const,
      generation: 1,
      ...token,
      committedAt: '2026-08-31T00:00:00.000Z' as never,
    }));
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, doc).value]),
      undefined,
      undefined,
      { saveCoordinator: { save } },
    );
    const host = createDiv();
    await controller.open(pdf, host);
    vp.emitAnnotationFocus({
      annotations: [annotationRecord('delete', 0, { kind: 'point', point: { x: 1, y: 2 } })],
      editable: true,
      position: { x: 10, y: 20 },
    });
    vp.deleteAnnotations.mockImplementationOnce(() => {
      vp.emitAnnotationFocus(null);
      markDirty?.(true);
      vp.emit({ type: 'annotation-select', nativeId: null });
      return true;
    });
    host.querySelector<HTMLElement>('[data-action="delete-annotation"]')?.click();
    expect(vp.abortInteraction).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(save).not.toHaveBeenCalled();
    closing.resolve(undefined);
    await vi.waitFor(() => {
      expect(save).toHaveBeenCalledOnce();
    });
    await controller.close();
  });

  it('keeps automatic saving queued while an annotation activation owns the interaction', async () => {
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/Activation-save-barrier.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = viewport();
      const createdSession = session(pdf.path, createdViewport);
      const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const dirtyListeners: Array<(revision: number) => void> = [];
      const source: NativeEditableSaveSession = {
        baseToken,
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(async () => ({ revision: 1, baseToken, bytes: new Uint8Array([1]) })),
        commit: vi.fn(),
        destroy: vi.fn(),
      };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          dirtyListeners.push(onRevision);
          return source;
        },
      });
      const save = vi.fn(async () => ({
        verified: true as const,
        generation: 1,
        sha256: 'b'.repeat(64),
        byteSize: 5,
        committedAt: '2026-08-31T00:00:00.000Z' as never,
      }));
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        shell.createShell,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      const activationOwner = controller as unknown as {
        annotationActivationAbort: AbortController | null;
        cancelAnnotationActivation(): void;
      };
      activationOwner.annotationActivationAbort = new AbortController();

      dirtyListeners[0]?.(1);
      await vi.advanceTimersByTimeAsync(5_250);
      expect(save).not.toHaveBeenCalled();

      activationOwner.cancelAnnotationActivation();
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledOnce();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('promotes a deferred automatic save when Ctrl-S is pressed with the popover open', async () => {
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/Promoted-save.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = viewport();
      const createdSession = session(pdf.path, createdViewport);
      const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const dirtyListeners: Array<(revision: number) => void> = [];
      let dirty = true;
      const prepare = vi.fn(async () => ({
        revision: 1,
        baseToken,
        bytes: new Uint8Array([1]),
      }));
      const source: NativeEditableSaveSession = {
        baseToken,
        pendingRevision: 1,
        get isDirty() {
          return dirty;
        },
        prepare,
        commit: vi.fn(() => {
          dirty = false;
        }),
        destroy: vi.fn(),
      };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          dirtyListeners.push(onRevision);
          return source;
        },
      });
      const peerWrite = deferred<undefined>();
      const save = vi.fn(async (request: NativeDocumentSaveRequest, signal: AbortSignal) => {
        await peerWrite.promise;
        request.beforePrepare?.(signal);
        const prepared = await request.source.prepare(request.revision, signal);
        await request.source.commit(prepared, {
          sha256: 'b'.repeat(64),
          byteSize: 5,
          mtime: 20,
        });
        return {
          verified: true as const,
          generation: request.revision,
          sha256: 'b'.repeat(64),
          byteSize: 5,
          committedAt: '2026-08-31T00:00:00.000Z' as never,
        };
      });
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        shell.createShell,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      dirtyListeners[0]?.(1);
      await vi.advanceTimersByTimeAsync(750);
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledOnce();
      });
      shell.created.openAnnotationEditor({
        onClose: () => undefined,
        onCreate: () => 'dismissed',
        onDelete: () => false,
        onUpdate: () => false,
        palette: [],
        target: {
          annotation: annotationRecord('manual-promotion', 0, {
            kind: 'point',
            point: { x: 10, y: 20 },
          }),
          kind: 'readonly',
        },
      });
      peerWrite.resolve(undefined);
      await Promise.resolve();

      await controller.saveDocument();

      expect(save).toHaveBeenCalledTimes(2);
      expect(prepare).toHaveBeenCalledOnce();
      expect(shell.created.annotationEditorOpen).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps activation below the save and conflict boundary until one real color mutation', async () => {
    beginPluginActivation();
    endPluginActivation();
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/Activation-is-not-mutation.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = interactiveViewport();
      const createdSession = session(pdf.path, createdViewport);
      const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      let emitDirty: ((dirty: boolean) => void) | null = null;
      createdViewport.editor.onDirty = vi.fn((listener: (dirty: boolean) => void) => {
        emitDirty = listener;
        return () => {
          emitDirty = null;
        };
      });
      createdViewport.setParameter.mockImplementation(async () => {
        emitDirty?.(true);
      });
      let nativeSession: NativeEditableSaveSession | null = null;
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          nativeSession = retainedNativeSession(baseToken, createdViewport.editor, onRevision);
          return nativeSession;
        },
      });
      const save = vi.fn(async (request: NativeDocumentSaveRequest) => {
        const prepared = await request.source.prepare(
          request.revision,
          new AbortController().signal,
        );
        const token = { ...baseToken, sha256: 'b'.repeat(64), mtime: 20 };
        await request.source.commit(prepared, token);
        return {
          verified: true as const,
          generation: request.revision,
          ...token,
          committedAt: '2026-08-30T00:00:00.000Z' as never,
        };
      });
      const notices = vi.spyOn(Notice.prototype, 'constructor__');
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        shell.createShell,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      shell.send({ type: 'open-sidebar', tab: 'annotations' });
      createdViewport.emit({
        type: 'annotation-change',
        change: {
          operation: 'upsert',
          annotation: {
            nativeId: 'activation-highlight',
            pageIndex: 0,
            type: 'highlight',
            rects: [{ x: 10, y: 20, width: 100, height: 12 }],
            selectedText: 'Activation only',
            color: '#ffd400',
            comment: '',
            tags: [],
            links: [],
            writable: true,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(20);

      const activationCard = shell.created.sidebar?.annotationsPanel?.root.querySelector(
        '[data-annotation-id="activation-highlight"]',
      );
      if (activationCard !== null && activationCard !== undefined)
        openAnnotationContext(activationCard);
      await vi.waitFor(() => {
        expect(createdViewport.focusAnnotation).toHaveBeenCalledOnce();
      });
      await vi.advanceTimersByTimeAsync(750);

      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        committedRevision: 0,
        isDirty: false,
        newestGeneration: 0,
        pendingRevision: 0,
        savedGeneration: 0,
      });
      expect(save).not.toHaveBeenCalled();
      expect(notices).not.toHaveBeenCalled();

      await createdViewport.setParameter('highlight-color', '#64d8cb');
      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        isDirty: true,
        newestGeneration: 1,
        pendingRevision: 1,
      });
      await vi.advanceTimersByTimeAsync(750);

      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ path: pdf.path, revision: 1, source: nativeSession }),
      );
      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        committedRevision: 1,
        isDirty: false,
        pendingRevision: 1,
        savedGeneration: 1,
      });
      expect(notices).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes a typed read-only annotation save lifecycle and resets it on close', async () => {
    beginPluginActivation();
    endPluginActivation();
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/Save-lifecycle.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdSession = session(pdf.path);
      const dirtyListeners: Array<(revision: number) => void> = [];
      let committedRevision = 0;
      let pendingRevision = 0;
      let dirty = false;
      const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const source: NativeEditableSaveSession = {
        baseToken,
        get committedRevision() {
          return committedRevision;
        },
        get pendingRevision() {
          return pendingRevision;
        },
        get isDirty() {
          return dirty;
        },
        prepare: vi.fn(async (revision: number) => ({
          revision,
          baseToken,
          bytes: new Uint8Array([1]),
        })),
        commit: vi.fn((_prepared, _token) => {
          committedRevision = pendingRevision;
          dirty = false;
        }),
        destroy: vi.fn(),
      };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          dirtyListeners.push(onRevision);
          return source;
        },
      });
      const save = vi.fn(async (request: NativeDocumentSaveRequest) => {
        await request.source.commit(
          await request.source.prepare(request.revision, new AbortController().signal),
          baseToken,
        );
        return {
          verified: true as const,
          generation: request.revision,
          sha256: baseToken.sha256,
          byteSize: baseToken.byteSize,
          committedAt: '2026-08-27T00:00:00.000Z' as never,
        };
      });
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        undefined,
        undefined,
        { saveCoordinator: { save } },
      );

      expect(controller.annotationSaveLifecycleSnapshot()).toBeNull();
      await controller.open(pdf, createDiv());
      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        activeSerializations: 0,
        activeWrites: 0,
        committedRevision: 0,
        isDirty: false,
        newestGeneration: 0,
        paused: false,
        pendingRevision: 0,
        savedGeneration: 0,
      });

      pendingRevision = 1;
      dirty = true;
      dirtyListeners[0]?.(1);
      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        committedRevision: 0,
        isDirty: true,
        newestGeneration: 1,
        pendingRevision: 1,
        savedGeneration: 0,
      });
      await vi.advanceTimersByTimeAsync(750);
      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        committedRevision: 1,
        isDirty: false,
        newestGeneration: 1,
        pendingRevision: 1,
        savedGeneration: 1,
      });

      await controller.close();
      expect(controller.annotationSaveLifecycleSnapshot()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['metadata', 'native-text'] as const)(
    'flushes %s before manual save inside the debounce window',
    async (sourceKind) => {
      vi.useFakeTimers();
      try {
        const [pdf] = files('Books/Manual-editor-flush.pdf');
        if (pdf === undefined) throw new Error('Expected a PDF fixture.');
        const createdViewport = interactiveViewport();
        const createdSession = session(pdf.path, createdViewport);
        const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
        const dirtyListeners: Array<(revision: number) => void> = [];
        let dirty = false;
        const source: NativeEditableSaveSession = {
          baseToken,
          get pendingRevision() {
            return 1;
          },
          get isDirty() {
            return dirty;
          },
          prepare: vi.fn(async () => ({ revision: 1, baseToken, bytes: new Uint8Array([1]) })),
          commit: vi.fn(() => {
            dirty = false;
          }),
          destroy: vi.fn(),
        };
        Object.assign(createdSession.value, {
          createNativeEditableSession(onRevision: (revision: number) => void) {
            dirtyListeners.push(onRevision);
            return source;
          },
        });
        const save = vi.fn(async () => ({
          verified: true as const,
          generation: 1,
          sha256: 'b'.repeat(64),
          byteSize: 5,
          committedAt: '2026-08-28T00:00:00.000Z' as never,
        }));
        createdViewport.updateAnnotations.mockImplementation(() => {
          dirty = true;
          dirtyListeners[0]?.(1);
          return true;
        });
        createdViewport.commitNativeTextEdit.mockImplementation(() => {
          if (sourceKind !== 'native-text') return;
          dirty = true;
          dirtyListeners[0]?.(1);
        });
        const shell = capturingShellFactory();
        const controller = new ReaderController(
          new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
          shell.createShell,
          undefined,
          { saveCoordinator: { save } },
        );
        const host = createDiv();
        await controller.open(pdf, host);
        if (sourceKind === 'metadata') {
          createdViewport.emitAnnotationFocus({
            annotations: [
              annotationRecord('manual-edit', 0, { kind: 'point', point: { x: 1, y: 2 } }),
            ],
            editable: true,
            position: { x: 10, y: 20 },
          });
          const comment = host.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
          if (comment === null) throw new Error('Expected unified annotation editor.');
          comment.value = 'Save immediately';
          comment.dispatchEvent(new Event('input', { bubbles: true }));
        }

        await controller.saveDocument();

        if (sourceKind === 'metadata')
          expect(createdViewport.updateAnnotations).toHaveBeenCalledWith({
            annotations: [
              expect.objectContaining({ identity: { id: 'manual-edit', kind: 'stable' } }),
            ],
            comment: 'Save immediately',
          });
        else expect(createdViewport.updateAnnotations).not.toHaveBeenCalled();
        expect(createdViewport.commitNativeTextEdit).toHaveBeenCalledOnce();
        expect(save).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('flushes a dirty debounce generation before controlled close', async () => {
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/First.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdSession = session(pdf.path);
      const dirtyListeners: Array<(revision: number) => void> = [];
      const source = {
        baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      } satisfies NativeEditableSaveSession;
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          dirtyListeners.push(onRevision);
          return source;
        },
      });
      const save = vi.fn(async (request: NativeDocumentSaveRequest) => ({
        verified: true as const,
        generation: request.revision,
        sha256: 'b'.repeat(64),
        byteSize: 5,
        committedAt: '2026-08-13T00:00:00.000Z' as never,
      }));
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        undefined,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      dirtyListeners[0]?.(1);

      await controller.close();
      await vi.runAllTimersAsync();

      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]?.[0]).toMatchObject({ path: pdf.path, revision: 1, source });
      expect(source.destroy).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes unified metadata and keeps native lifecycle attached through an immediate close', async () => {
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/Close-editor-flush.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = interactiveViewport();
      const neutralized = deferred<undefined>();
      createdViewport.abortInteraction.mockImplementationOnce(() => neutralized.promise);
      const createdSession = session(pdf.path, createdViewport);
      const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const dirtyListeners: Array<(revision: number) => void> = [];
      const operations: string[] = [];
      let dirty = false;
      const destroy = vi.fn(() => {
        operations.push('destroy');
      });
      const source: NativeEditableSaveSession = {
        baseToken,
        get pendingRevision() {
          return 1;
        },
        get isDirty() {
          return dirty;
        },
        prepare: vi.fn(async () => ({ revision: 1, baseToken, bytes: new Uint8Array([1]) })),
        commit: vi.fn(() => {
          dirty = false;
        }),
        destroy,
      };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          dirtyListeners.push(onRevision);
          return source;
        },
      });
      createdViewport.updateAnnotations.mockImplementation(() => {
        operations.push('update');
        dirty = true;
        dirtyListeners[0]?.(1);
        return true;
      });
      const saved = deferred<{
        readonly verified: true;
        readonly generation: number;
        readonly sha256: string;
        readonly byteSize: number;
        readonly committedAt: never;
      }>();
      const save = vi.fn(() => {
        operations.push('save');
        return saved.promise;
      });
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        shell.createShell,
        undefined,
        { saveCoordinator: { save } },
      );
      const host = createDiv();
      await controller.open(pdf, host);
      createdViewport.emitAnnotationFocus({
        annotations: [annotationRecord('close-edit', 0, { kind: 'point', point: { x: 1, y: 2 } })],
        editable: true,
        position: { x: 10, y: 20 },
      });
      const comment = host.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
      if (comment === null) throw new Error('Expected unified annotation editor.');
      comment.value = 'Close immediately';
      comment.dispatchEvent(new Event('input', { bubbles: true }));

      const closing = controller.close();
      await vi.waitFor(() => {
        expect(createdViewport.abortInteraction).toHaveBeenCalledOnce();
      });
      expect(createdViewport.suspendInteractions).toHaveBeenCalledOnce();
      expect(host.inert).toBe(true);
      expect(save).not.toHaveBeenCalled();
      neutralized.resolve(undefined);
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledOnce();
      });
      expect(shell.created.annotationEditorOpen).toBe(false);
      comment.value = 'Late edit after close boundary';
      comment.dispatchEvent(new Event('input', { bubbles: true }));
      expect(createdViewport.updateAnnotations).toHaveBeenCalledOnce();
      expect(destroy).not.toHaveBeenCalled();
      saved.resolve({
        verified: true,
        generation: 1,
        sha256: 'b'.repeat(64),
        byteSize: 5,
        committedAt: '2026-08-28T00:00:00.000Z' as never,
      });
      await closing;

      expect(host.inert).toBe(false);
      expect(operations).toEqual(['update', 'save', 'destroy']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['pointer-away', 'focus-away'] as const)(
    'captures pending selection before %s navigation and waits for its verified save',
    async (dismissal) => {
      const [pdf] = files('Books/Close-pending-selection.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = interactiveViewport();
      const creation = deferred<DocumentAnnotation>();
      const creationState: {
        layerVisible: boolean;
        markDirty?: () => void;
        selectionCaptured?: boolean;
        signal?: AbortSignal;
      } = { layerVisible: true };
      createdViewport.commitSelection.mockImplementation((_token, _action, signal) => {
        if (signal === undefined) throw new Error('Expected a selection creation signal.');
        creationState.signal = signal;
        const captured = creationState.layerVisible;
        creationState.selectionCaptured = captured;
        const onAbort = () => {
          creation.reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        window.setTimeout(() => {
          if (!captured) {
            creation.reject(new DOMException('The PDF selection layer was hidden.', 'AbortError'));
            return;
          }
          creationState.markDirty?.();
          creation.resolve(
            annotationRecord('created-close-pending', 0, {
              kind: 'point',
              point: { x: 0, y: 0 },
            }),
          );
        }, 5);
        return creation.promise.finally(() => {
          signal.removeEventListener('abort', onAbort);
        });
      });
      const createdSession = session(pdf.path, createdViewport);
      const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      let dirty = false;
      let pendingRevision = 0;
      const commit = vi.fn(() => {
        dirty = false;
      });
      const destroy = vi.fn();
      const source: NativeEditableSaveSession = {
        baseToken,
        get isDirty() {
          return dirty;
        },
        get pendingRevision() {
          return pendingRevision;
        },
        prepare: vi.fn(async (revision: number) => ({
          baseToken,
          bytes: new Uint8Array([1]),
          revision,
        })),
        commit,
        destroy,
      };
      Object.assign(createdSession.value, {
        annotationCapabilities: { readOnlyReason: null },
        capabilities: new Set(['annotation-write']),
        createNativeEditableSession(onRevision: (revision: number) => void) {
          creationState.markDirty = () => {
            dirty = true;
            pendingRevision = 1;
            onRevision(1);
          };
          return source;
        },
      });
      const verified = deferred<{
        readonly verified: true;
        readonly generation: number;
        readonly sha256: string;
        readonly byteSize: number;
        readonly committedAt: never;
      }>();
      const save = vi.fn(async (request: NativeDocumentSaveRequest, signal: AbortSignal) => {
        const prepared = await request.source.prepare(request.revision, signal);
        const token = await verified.promise;
        await request.source.commit(prepared, {
          byteSize: token.byteSize,
          mtime: 20,
          sha256: token.sha256,
        });
        return token;
      });
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        shell.createShell,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      createdViewport.emitSelection(pdfSelection('close-pending-selection'));
      shell.created.root.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
      expect(createdViewport.commitSelection).toHaveBeenCalledOnce();
      creationState.layerVisible = false;
      const unrelated = document.body.createEl('button');
      if (dismissal === 'pointer-away') {
        unrelated.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      } else {
        unrelated.focus();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
      expect(
        shell.created.root.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.hidden,
      ).toBe(true);

      const closing = controller.close();
      const earlyState = await Promise.race([
        closing.then(
          () => 'closed' as const,
          () => 'failed' as const,
        ),
        new Promise<'pending'>((resolve) =>
          window.setTimeout(() => {
            resolve('pending');
          }, 0),
        ),
      ]);
      expect(earlyState).toBe('pending');
      expect(creationState.selectionCaptured).toBe(true);
      expect(creationState.signal?.aborted).toBe(false);
      expect(createdSession.close).not.toHaveBeenCalled();

      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledOnce();
      });
      expect(destroy).not.toHaveBeenCalled();
      expect(createdSession.close).not.toHaveBeenCalled();
      verified.resolve({
        verified: true,
        generation: 1,
        sha256: 'b'.repeat(64),
        byteSize: 5,
        committedAt: '2026-08-31T00:00:00.000Z' as never,
      });

      await closing;

      expect(commit).toHaveBeenCalledOnce();
      expect(destroy).toHaveBeenCalledOnce();
      expect(createdSession.close).toHaveBeenCalledOnce();
      expect(creationState.signal?.aborted).toBe(false);
      unrelated.remove();
    },
  );

  it('preserves the dirty source view when a switch-boundary flush fails', async () => {
    const [first, second] = files('Books/First.pdf', 'Books/Second.pdf');
    if (first === undefined || second === undefined) throw new Error('Expected PDF fixtures.');
    const firstViewport = viewport();
    const firstSession = session(first.path, firstViewport);
    const secondSession = session(second.path);
    const dirtyListeners: Array<(revision: number) => void> = [];
    let dirty = true;
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 1,
      get isDirty() {
        return dirty;
      },
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(firstSession.value, {
      createNativeEditableSession(onRevision: (revision: number) => void) {
        dirtyListeners.push(onRevision);
        return source;
      },
    });
    const firstAdapter = adapterFor(first.path, firstSession);
    const secondAdapter = adapterFor(second.path, secondSession);
    const recoveredSession = session(first.path);
    firstAdapter.open
      .mockResolvedValueOnce(firstSession.value)
      .mockResolvedValueOnce(recoveredSession.value);
    const cause = new Error('verified write failed');
    let broadcast: VerifiedReloadListener | undefined;
    const controller = new ReaderController(
      new DocumentAdapterRegistry([firstAdapter.value, secondAdapter.value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(async () => Promise.reject(cause)),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(first, createDiv());
    dirtyListeners[0]?.(1);

    await expect(controller.open(second, createDiv())).rejects.toBe(cause);

    expect(firstViewport.destroy).not.toHaveBeenCalled();
    expect(firstSession.close).not.toHaveBeenCalled();
    expect(source.destroy).not.toHaveBeenCalled();
    expect(secondAdapter.open).not.toHaveBeenCalled();

    if (broadcast === undefined) throw new Error('Expected the preserved lifecycle listener.');
    dirty = false;
    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 }, 2, {
      pendingRevision: 0,
      isDirty: false,
    } as NativeEditableSaveSession);

    expect(firstAdapter.open).toHaveBeenCalledTimes(2);
    expect(controller).toHaveProperty('session', recoveredSession.value);
  });

  it('completes controlled close inline after an explicit reload-discard conflict decision', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const dirtyListeners: Array<(revision: number) => void> = [];
    const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    const source = {
      baseToken,
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession(onRevision: (revision: number) => void) {
        dirtyListeners.push(onRevision);
        return source;
      },
    });
    const conflict = new SaveConflictError(pdf.path, baseToken, {
      sha256: 'b'.repeat(64),
      byteSize: 5,
      mtime: 20,
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      undefined,
      undefined,
      {
        saveCoordinator: { save: vi.fn(async () => Promise.reject(conflict)) },
        resolveSaveConflict: vi.fn(async () => 'reload-discard' as const),
      },
    );
    await controller.open(pdf, createDiv());
    dirtyListeners[0]?.(1);

    await expect(controller.close()).resolves.toBeUndefined();

    expect(source.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
  });

  it('accepts an own-view token but never destroys pending edits after another view saves', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    const acceptVerifiedReload = vi.fn();
    const source = {
      baseToken,
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload,
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(createdSession.value, {
      createNativeEditableSession() {
        return source;
      },
    });
    let broadcast: VerifiedReloadListener | undefined;
    const unregister = vi.fn();
    const register = vi.fn((_path: string, listener: VerifiedReloadListener) => {
      broadcast = listener;
      return unregister;
    });
    const createdAdapter = adapterFor(pdf.path, createdSession);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([createdAdapter.value]),
      undefined,
      undefined,
      { saveCoordinator: { save: vi.fn(), register } },
    );
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected a verified-save listener.');
    const verifiedToken: BaseToken = { sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 };

    await broadcast(verifiedToken, 1, source);
    expect(acceptVerifiedReload).toHaveBeenCalledWith(verifiedToken);

    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    await broadcast(verifiedToken, 2, {
      prepare: vi.fn(),
      commit: vi.fn(),
    });
    await Promise.resolve();
    expect(createdAdapter.open).toHaveBeenCalledOnce();
    expect(source.destroy).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledOnce();
    expect(unregister).not.toHaveBeenCalled();
  });

  it('accepts its own verified auto-restore without treating pending edits as a peer conflict', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const baseToken: BaseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    const acceptVerifiedReload = vi.fn();
    const source = {
      baseToken,
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload,
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const createdAdapter = adapterFor(pdf.path, createdSession);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const controller = new ReaderController(
      new DocumentAdapterRegistry([createdAdapter.value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected a verified-save listener.');
    const restoredToken: BaseToken = { ...baseToken, mtime: 20 };
    const recoverySource = Object.freeze({ kind: 'recovery', origin: source });

    await broadcast(restoredToken, 1, recoverySource);

    expect(acceptVerifiedReload).toHaveBeenCalledWith(restoredToken);
    expect(createdAdapter.open).toHaveBeenCalledOnce();
    expect(source.destroy).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it('invalidates and cancellably replaces stale annotations with ids from a verified reopened PDF', async () => {
    const [pdf] = files('Books/Committed.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    const pending = {
      ...annotationRecord('temporary', 0, { kind: 'point', point: { x: 1, y: 2 } }),
      identity: { kind: 'legacy' as const, fingerprint: 'pending' },
    };
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([pending]);
      },
    });
    const reopened = session(pdf.path);
    const committed = annotationRecord('committed-id', 0, { kind: 'point', point: { x: 1, y: 2 } });
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([committed]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 1,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const adapter = adapterFor(pdf.path, active);
    adapter.open.mockResolvedValueOnce(active.value).mockResolvedValueOnce(reopened.value);
    const invalidate = vi.fn(async () => undefined);
    const cache = {
      generation: vi.fn(() => 1),
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      invalidate,
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        annotationCache: cache,
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected save listener.');
    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    expect(adapter.open).toHaveBeenCalledOnce();
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['committed-id']);
    });
    expect(invalidate).toHaveBeenCalledWith(pdf.path);
    expect(reopened.close).toHaveBeenCalledOnce();
  });

  it('joins an in-flight persisted refresh when a deep-link intent arrives', async () => {
    const [pdf] = files('Books/Intent.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: vi.fn(async () => {
        throw new Error('The pre-save session must not be scanned after verification.');
      }),
    });
    const reopened = session(pdf.path);
    const extractionGate = deferred<void>();
    const committed = annotationRecord('committed-id', 0, {
      kind: 'point',
      point: { x: 1, y: 2 },
    });
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await extractionGate.promise;
        sink([committed]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 1,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const adapter = adapterFor(pdf.path, active);
    adapter.open.mockResolvedValueOnce(active.value).mockResolvedValueOnce(reopened.value);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected save listener.');
    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);

    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(2);
    });
    const navigation = controller.resolveAnnotationLink({
      id: 'committed-id',
      page: 1,
    });
    expect(adapter.open).toHaveBeenCalledTimes(2);
    extractionGate.resolve();
    await navigation;
    expect(adapter.open).toHaveBeenCalledTimes(2);
    expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['committed-id']);
    expect(reopened.close).toHaveBeenCalledOnce();
  });

  it('coalesces rapid verified saves into one persisted annotation scan', async () => {
    const [pdf] = files('Books/Coalesced.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([]);
      },
    });
    const reopened = session(pdf.path);
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotationRecord('newest-id', 0, { kind: 'point', point: { x: 2, y: 2 } })]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 2,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const adapter = adapterFor(pdf.path, active);
    adapter.open.mockResolvedValueOnce(active.value).mockResolvedValueOnce(reopened.value);
    const invalidateGate = deferred<void>();
    const invalidate = vi.fn(() => invalidateGate.promise);
    const cache = {
      generation: vi.fn(() => 1),
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      invalidate,
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        annotationCache: cache,
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    if (broadcast === undefined) throw new Error('Expected save listener.');
    const first = broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    const second = broadcast({ sha256: 'c'.repeat(64), byteSize: 6, mtime: 3 }, 2, source);
    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(2);
    });
    expect(adapter.open).toHaveBeenCalledOnce();
    invalidateGate.resolve();
    await Promise.all([first, second]);
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['newest-id']);
    });
    expect(adapter.open).toHaveBeenCalledTimes(2);
    expect(reopened.close).toHaveBeenCalledOnce();
  });

  it('keeps verified annotation scans off the real coordinator save queue and coalesces revisions', async () => {
    const [pdf] = files('Books/Coordinator.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([]);
      },
    });
    const reopened = session(pdf.path);
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotationRecord('newest-id', 0, { kind: 'point', point: { x: 2, y: 2 } })]);
      },
    });
    const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 };
    const source = {
      baseToken,
      pendingRevision: 2,
      isDirty: false,
      prepare: vi.fn(async (revision: number) => ({
        revision,
        baseToken,
        bytes: new Uint8Array([revision]),
      })),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    const adapter = adapterFor(pdf.path, active);
    adapter.open.mockResolvedValueOnce(active.value).mockResolvedValueOnce(reopened.value);
    const invalidations = [deferred<void>(), deferred<void>()];
    const invalidate = vi.fn(() => invalidations[invalidate.mock.calls.length - 1]?.promise);
    const cache = {
      generation: vi.fn(() => 1),
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      invalidate,
    } as unknown as AnnotationCache;
    const write = vi.fn(async (request: { bytes: Uint8Array }) => ({
      token: {
        sha256: String(request.bytes[0]).repeat(64),
        byteSize: request.bytes.byteLength,
        mtime: request.bytes[0] ?? 0,
      },
    }));
    const coordinator = new DocumentSaveCoordinator(
      { write },
      vi.fn(async () => undefined),
    );
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      { annotationCache: cache, saveCoordinator: coordinator },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    const signal = new AbortController().signal;
    const first = coordinator.save({ path: pdf.path, baseToken, revision: 1, source }, signal);
    await expect(first).resolves.toMatchObject({ generation: 1 });
    const second = coordinator.save({ path: pdf.path, baseToken, revision: 2, source }, signal);
    await expect(second).resolves.toMatchObject({ generation: 2 });
    expect(adapter.open).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledTimes(2);

    invalidations.forEach((gate) => {
      gate.resolve();
    });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['newest-id']);
    });
    expect(adapter.open).toHaveBeenCalledTimes(2);
    expect(reopened.close).toHaveBeenCalledOnce();
  });

  it('refreshes verified annotations when derived cache invalidation fails', async () => {
    const [pdf] = files('Books/Refresh-failure.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotationRecord('stale-id', 0, { kind: 'point', point: { x: 1, y: 2 } })]);
      },
    });
    const reopened = session(pdf.path);
    Object.assign(reopened.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([annotationRecord('refreshed-id', 0, { kind: 'point', point: { x: 3, y: 4 } })]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 1,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    let broadcast: VerifiedReloadListener | undefined;
    const adapter = adapterFor(pdf.path, active);
    adapter.open.mockResolvedValueOnce(active.value).mockResolvedValueOnce(reopened.value);
    const cause = new Error('annotation cache invalidation failed');
    const invalidate = vi.fn<AnnotationCache['invalidate']>().mockRejectedValue(cause);
    const cache = {
      generation: vi.fn(() => 1),
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      invalidate,
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        annotationCache: cache,
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['stale-id']);
    });
    if (broadcast === undefined) throw new Error('Expected save listener.');

    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith('[abyss-documents] Annotation cache invalidation failed', {
        path: pdf.path,
        cause,
      });
    });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['refreshed-id']);
    });
    expect(adapter.open).toHaveBeenCalledTimes(2);
    expect(
      shell.created.sidebar?.annotationsPanel?.root.querySelector('[role="alert"]'),
    ).toBeNull();
    expect(shell.created.sidebar?.annotationsPanel?.root.textContent).not.toMatch(
      /index|cache|reopen/i,
    );
    expect(reopened.close).toHaveBeenCalledOnce();
  });

  it('serializes verified extraction and discards superseded rows before newer acceptance', async () => {
    const [pdf] = files('Books/Race.pdf');
    if (pdf === undefined) throw new Error('Expected PDF.');
    const active = session(pdf.path);
    Object.assign(active.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        sink([]);
      },
    });
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 1 },
      pendingRevision: 2,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      acceptVerifiedReload: vi.fn(),
    } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
    Object.assign(active.value, { createNativeEditableSession: () => source });
    const first = session(pdf.path);
    const firstGate = deferred<void>();
    const older = {
      ...annotationRecord('older-id', 0, { kind: 'point', point: { x: 1, y: 1 } }),
      color: '#ff6666',
      comment: 'Revision 1',
    };
    Object.assign(first.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await firstGate.promise;
        sink([older]);
      },
    });
    const second = session(pdf.path);
    const secondGate = deferred<void>();
    const newer = {
      ...annotationRecord('newest-id', 0, { kind: 'point', point: { x: 2, y: 2 } }),
      color: '#2f80ed',
      comment: 'Revision 2',
    };
    Object.assign(second.value, {
      listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
        await secondGate.promise;
        sink([newer]);
      },
    });
    const adapter = adapterFor(pdf.path, active);
    adapter.open
      .mockResolvedValueOnce(active.value)
      .mockResolvedValueOnce(first.value)
      .mockResolvedValueOnce(second.value);
    let broadcast: VerifiedReloadListener | undefined;
    const cache = {
      generation: vi.fn(() => 1),
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      invalidate: vi.fn(async () => undefined),
    } as unknown as AnnotationCache;
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        annotationCache: cache,
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual([]);
    });
    if (broadcast === undefined) throw new Error('Expected listener.');
    const saveOne = broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 2 }, 1, source);
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(2);
    });
    const saveTwo = broadcast({ sha256: 'c'.repeat(64), byteSize: 6, mtime: 3 }, 2, source);
    await saveTwo;
    const rowMatrix = [
      {
        event: 'revision-2 broadcast while revision-1 extraction is pending',
        rows: projectedAnnotationMatrix(controller),
      },
    ];
    firstGate.resolve();
    await saveOne;
    await vi.waitFor(() => {
      expect(adapter.open).toHaveBeenCalledTimes(3);
    });
    rowMatrix.push({
      event: 'superseded revision-1 extraction discarded',
      rows: projectedAnnotationMatrix(controller),
    });
    secondGate.resolve();
    await vi.waitFor(() => {
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['newest-id']);
    });
    rowMatrix.push({
      event: 'revision-2 extraction accepted',
      rows: projectedAnnotationMatrix(controller),
    });
    expect({
      firstClosed: first.close.mock.calls.length,
      rowMatrix,
      secondClosed: second.close.mock.calls.length,
    }).toEqual({
      firstClosed: 1,
      rowMatrix: [
        {
          event: 'revision-2 broadcast while revision-1 extraction is pending',
          rows: [],
        },
        {
          event: 'superseded revision-1 extraction discarded',
          rows: [],
        },
        {
          event: 'revision-2 extraction accepted',
          rows: [
            {
              color: '#2f80ed',
              comment: 'Revision 2',
              key: 'annotation-row-0',
              nativeId: 'newest-id',
              provisionalId: undefined,
              writable: false,
            },
          ],
        },
      ],
      secondClosed: 1,
    });
  });

  describe('preview-only sidebar', () => {
    function previewSession(file: TFile, view: ReturnType<typeof viewport>) {
      const doc = session(file.path, view);
      Object.assign(doc.value, {
        descriptor: { ...doc.value.descriptor, pageCount: view.value.pageCount },
        capabilities: new Set(['page-navigation', 'page-previews']),
        renderPagePreview: async () => {},
      });
      return doc;
    }

    async function openPreviews() {
      const [file] = files('Books/Pages.cbz');
      if (file === undefined) throw new Error('Expected file');
      const view = viewport(40);
      const adapter = adapterFor(file.path, previewSession(file, view));
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapter.value]),
        shell.createShell,
      );
      const host = document.body.createDiv();
      await controller.open(file, host);
      view.emit({ type: 'page-change', pageIndex: 12 });
      const toggle = shell.created.toolbar.sidebarButton;
      toggle.focus();
      return { file, host, adapter, view, shell, controller, toggle };
    }

    it('starts keyboard navigation at the current page on the first opening', async () => {
      const { toggle, controller, host } = await openPreviews();
      toggle.click();
      expect(document.activeElement?.getAttribute('data-page-index')).toBe('12');
      expect(document.activeElement?.getAttribute('aria-current')).toBe('page');
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
      expect(document.activeElement?.getAttribute('data-page-index')).toBe('13');
      await controller.close();
      host.remove();
    });

    it('reveals the current preview without taking focus on a pointer click', async () => {
      const { toggle, controller, host } = await openPreviews();
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(document.activeElement).toBe(toggle);
      expect(
        host.querySelector('[aria-current="page"][tabindex="0"]')?.getAttribute('data-page-index'),
      ).toBe('12');
      await controller.close();
      host.remove();
    });

    it.each([true, false])(
      'seeds the resumed page before passive navigation with focus %s',
      async (active) => {
        const { toggle, controller, host, view, adapter, file } = await openPreviews();
        toggle.click();
        const elsewhere = document.body.createEl('button');
        if (!active) elsewhere.focus();
        Object.assign(view.value, { resumeLocation: { pageIndex: 23 } });
        const next = viewport(40);
        Object.assign(next.value, { restoreReadingAnchor: vi.fn() });
        adapter.open.mockResolvedValueOnce(previewSession(file, next).value);
        file.stat.mtime += 10;
        await controller.refreshChangedFile(file);
        expect(next.goTo).toHaveBeenCalledWith({ pageIndex: 23 }, { passive: true });
        const stop = host.querySelector('[aria-current="page"][tabindex="0"]');
        expect(stop?.getAttribute('data-page-index')).toBe('23');
        expect(document.activeElement).toBe(active ? stop : elsewhere);
        await controller.close();
        elsewhere.remove();
        host.remove();
      },
    );
  });

  it('refreshes an externally edited file at the same location, zoom and sidebar query', async () => {
    const [pdf] = files('Books/Updated.pdf');
    if (pdf === undefined) throw new Error('Expected file');
    const old = viewport();
    const next = viewport();
    const previous = session(pdf.path, old);
    const adapter = adapterFor(pdf.path, previous);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    const host = createDiv();
    await controller.open(pdf, host);
    const location = { pageIndex: 2, coordinateSpace: 'pdf-points-bottom-left', y: 411 } as const;
    old.emit({ type: 'reading-position', location });
    shell.send({ type: 'set-scale', scale: 1.5 });
    controller.searchDocument();
    const sidebar = () => shell.created.sidebar;
    const input = sidebar()?.searchPanel?.input;
    if (input === undefined) throw new Error('Expected input');
    input.value = 'Example';
    input.dispatchEvent(new Event('input'));
    adapter.open.mockResolvedValueOnce(session(pdf.path, next).value);
    pdf.stat.mtime += 10;
    await controller.refreshChangedFile(pdf);
    expect(previous.close).toHaveBeenCalledOnce();
    expect(next.setScale).toHaveBeenCalledWith(1.5);
    expect(next.goTo).toHaveBeenCalledWith(location);
    expect(sidebar()?.activeTab).toBe('search');
    expect(sidebar()?.searchPanel?.input.value).toBe('Example');
    expect(next.search).toHaveBeenCalledWith('Example');
    await controller.close();
    await controller.refreshChangedFile(pdf);
    expect(adapter.open).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous page until the replacement renders the resumed page', async () => {
    const [pdf] = files('Books/Updated.pdf');
    if (pdf === undefined) throw new Error('Missing fixture');
    const old = viewport();
    const next = viewport();
    const adapter = adapterFor(pdf.path, session(pdf.path, old));
    const factory = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      factory.createShell,
    );
    const host = document.body.createDiv();
    await controller.open(pdf, host);
    old.emit({ type: 'reading-position', location: { pageIndex: 2 } });
    const previous = factory.created.root;
    Object.defineProperty(previous, 'clientWidth', { value: 400 });
    Object.defineProperty(previous, 'clientHeight', { value: 600 });
    adapter.open.mockResolvedValueOnce(session(pdf.path, next).value);
    pdf.stat.mtime += 100;
    const reload = controller.refreshChangedFile(pdf);
    await vi.waitFor(() => {
      expect(next.goTo).toHaveBeenCalled();
    });
    next.emit({ type: 'annotation-layer-rendered', pageIndex: 0 });
    await Promise.resolve();
    expect(previous.isConnected).toBe(true);
    expect(old.destroy).not.toHaveBeenCalled();
    next.emit({ type: 'annotation-layer-rendered', pageIndex: 2 });
    await reload;
    expect(old.destroy).toHaveBeenCalledOnce();
    expect(previous.isConnected).toBe(false);
    expect(factory.created.root.isConnected).toBe(true);
    await controller.close();
    host.remove();
  });

  it('coalesces revisions during a gesture and rechecks the owner when it settles', async () => {
    const [pdf] = files('Books/Gesture.pdf');
    if (pdf === undefined) throw new Error('Missing fixture');
    const vp = interactiveViewport();
    const gate = deferred<void>();
    const waitForInteraction = vi.fn(async () => gate.promise);
    Object.assign(vp.interaction, { hasUncommittedInteraction: true, waitForInteraction });
    const first = session(pdf.path, vp);
    const adapter = adapterFor(pdf.path, first);
    const next = interactiveViewport();
    const second = session(pdf.path, next);
    const controller = new ReaderController(new DocumentAdapterRegistry([adapter.value]));
    await controller.open(pdf, createDiv());
    adapter.open.mockResolvedValueOnce(second.value);
    await controller.refreshChangedFile(pdf);
    await controller.refreshChangedFile(pdf);
    expect(waitForInteraction).toHaveBeenCalledOnce();
    expect(adapter.open).toHaveBeenCalledOnce();
    Object.assign(vp.interaction, { hasUncommittedInteraction: false });
    gate.resolve();
    await vi.waitFor(() => {
      expect(first.close).toHaveBeenCalledOnce();
    });
    expect(adapter.open).toHaveBeenCalledTimes(2);
    const pending = deferred<void>();
    const wait = vi.fn(async (_signal: AbortSignal) => pending.promise);
    Object.assign(next.interaction, { hasUncommittedInteraction: true, waitForInteraction: wait });
    await controller.refreshChangedFile(pdf);
    await controller.close();
    expect(wait.mock.lastCall?.[0].aborted).toBe(true);
    pending.resolve();
    await waitForAnimationFrame();
    expect(adapter.open).toHaveBeenCalledTimes(2);
  });

  it('does not discard the current document on partial sync or edits made while opening a new revision', async () => {
    const [pdf] = files('Books/Editing.pdf');
    if (pdf === undefined) throw new Error('Expected file');
    const first = session(pdf.path);
    const adapter = adapterFor(pdf.path, first);
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: pdf.stat.size, mtime: pdf.stat.mtime },
      pendingRevision: 1,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    };
    Object.assign(first.value, { createNativeEditableSession: () => source });
    const wait = vi.fn(async () => {});
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      undefined,
      undefined,
      { saveCoordinator: { save: vi.fn(), whenIdle: wait } },
    );
    const host = createDiv();
    await controller.open(pdf, host);
    await controller.refreshChangedFile(pdf);
    expect(wait).toHaveBeenCalledWith(pdf.path);
    expect(adapter.open).toHaveBeenCalledOnce();
    pdf.stat.mtime += 20;
    adapter.open.mockRejectedValueOnce(new Error('Incomplete file'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await controller.refreshChangedFile(pdf);
    expect(host.dataset['saveConflict']).toBe('true');
    expect(first.close).not.toHaveBeenCalled();
    const updated = session(pdf.path);
    adapter.open.mockImplementationOnce(async () => {
      source.isDirty = true;
      return updated.value;
    });
    await controller.refreshChangedFile(pdf);
    expect(updated.close).toHaveBeenCalledOnce();
    await controller.refreshChangedFile(pdf);
    expect(first.close).not.toHaveBeenCalled();
    expect(adapter.open).toHaveBeenCalledTimes(3);
    source.isDirty = false;
    await controller.close();
  });
  it('keeps dirty edits conflicted and reloads a clean peer after explicit recovery broadcasts', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession() {
        return source;
      },
    });
    let broadcast: VerifiedReloadListener | undefined;
    const createdAdapter = adapterFor(pdf.path, createdSession);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const controller = new ReaderController(
      new DocumentAdapterRegistry([createdAdapter.value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected a verified-save listener.');
    const recovered = { sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 };

    await broadcast(recovered, 0, NATIVE_RECOVERY_SOURCE);
    expect(createdAdapter.open).toHaveBeenCalledOnce();
    expect(source.destroy).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledOnce();

    Object.defineProperty(source, 'isDirty', { value: false });
    const reloadGate = deferred<void>();
    const reloaded = session(pdf.path);
    createdAdapter.open.mockImplementationOnce(async () => {
      await reloadGate.promise;
      return reloaded.value;
    });
    const reload = Promise.resolve(broadcast(recovered, 0, NATIVE_RECOVERY_SOURCE));
    let settled = false;
    reload.then(
      () => {
        settled = true;
      },
      () => undefined,
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    reloadGate.resolve();
    await reload;
    expect(createdAdapter.open).toHaveBeenCalledTimes(2);
    expect(createdSession.close).toHaveBeenCalledOnce();
    expect(controller).toHaveProperty('session', reloaded.value);
  });

  it('keeps a native-clean peer conflicted while the annotation popover has buffered edits', async () => {
    const [pdf] = files('Books/Buffered-peer-comment.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const native = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 0,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, { createNativeEditableSession: () => native });
    const createdAdapter = adapterFor(pdf.path, createdSession);
    const shell = capturingShellFactory();
    let broadcast: VerifiedReloadListener | undefined;
    const controller = new ReaderController(
      new DocumentAdapterRegistry([createdAdapter.value]),
      shell.createShell,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    const host = createDiv();
    await controller.open(pdf, host);
    if (broadcast === undefined) throw new Error('Expected verified reload listener.');
    shell.created.openAnnotationEditor({
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(() => true),
      palette: [],
      target: {
        annotation: annotationRecord('buffered-comment', 0, {
          kind: 'point',
          point: { x: 10, y: 20 },
        }),
        kind: 'annotation',
      },
    });
    const comment = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected annotation comment editor.');
    comment.value = 'Buffered but not yet native';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(shell.created.annotationEditorPendingChanges).toBe(true);
    await controller.refreshChangedFile(pdf);
    expect(comment.value).toBe('Buffered but not yet native');
    expect(createdAdapter.open).toHaveBeenCalledOnce();

    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 }, 1, {
      pendingRevision: 0,
      isDirty: false,
    } as NativeEditableSaveSession);

    expect(createdAdapter.open).toHaveBeenCalledOnce();
    expect(createdSession.close).not.toHaveBeenCalled();
    expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({ paused: true });
    shell.created.closeAnnotationEditor();
    host.remove();
  });

  it('ignores a stale verified-reload listener after a different document lifecycle replaces it', async () => {
    const [first, second] = files('Books/First.pdf', 'Books/Second.pdf');
    if (first === undefined || second === undefined) throw new Error('Expected PDF fixtures.');
    const firstSession = session(first.path);
    const secondSession = session(second.path);
    const firstNative = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 0,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    const secondNative = {
      baseToken: { sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 },
      pendingRevision: 0,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(firstSession.value, { createNativeEditableSession: () => firstNative });
    Object.assign(secondSession.value, { createNativeEditableSession: () => secondNative });
    const opened = vi.fn(async (file: TFile) =>
      file.path === first.path ? firstSession.value : secondSession.value,
    );
    const adapter: DocumentAdapter = {
      id: 'lifecycle-adapter',
      supports: () => true,
      open: opened,
    };
    const listeners: VerifiedReloadListener[] = [];
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            listeners.push(listener);
            return vi.fn();
          }),
        },
      },
    );
    const host = createDiv();
    await controller.open(first, host);
    const stale = listeners[0];
    if (stale === undefined) throw new Error('Expected the first lifecycle listener.');
    await controller.open(second, host);

    await stale({ sha256: 'c'.repeat(64), byteSize: 6, mtime: 30 }, 0, {
      pendingRevision: 0,
      isDirty: false,
    } as NativeEditableSaveSession);

    expect(opened).toHaveBeenCalledTimes(2);
    expect(controller).toHaveProperty('session', secondSession.value);
    expect(secondSession.close).not.toHaveBeenCalled();
  });

  it.each(['switch', 'close'] as const)(
    'does not let a clean peer reload supersede a newer user %s intent',
    async (intent) => {
      const [first, second] = files('Books/First.pdf', 'Books/Second.pdf');
      if (first === undefined || second === undefined) throw new Error('Expected PDF fixtures.');
      const firstSession = session(first.path);
      const secondSession = session(second.path);
      const firstNative = {
        baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
        pendingRevision: 0,
        isDirty: false,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      } satisfies NativeEditableSaveSession;
      const secondNative = {
        baseToken: { sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 },
        pendingRevision: 0,
        isDirty: false,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      } satisfies NativeEditableSaveSession;
      Object.assign(firstSession.value, { createNativeEditableSession: () => firstNative });
      Object.assign(secondSession.value, { createNativeEditableSession: () => secondNative });
      const listeners: VerifiedReloadListener[] = [];
      const controller = new ReaderController(
        new DocumentAdapterRegistry([
          {
            id: 'user-intent-wins-adapter',
            supports: () => true,
            open: vi.fn(async (file: TFile) =>
              file.path === first.path ? firstSession.value : secondSession.value,
            ),
          },
        ]),
        undefined,
        undefined,
        {
          saveCoordinator: {
            save: vi.fn(),
            register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
              listeners.push(listener);
              return vi.fn();
            }),
          },
        },
      );
      await controller.open(first, createDiv());
      const broadcast = listeners[0];
      if (broadcast === undefined) throw new Error('Expected first lifecycle listener.');

      const userIntent =
        intent === 'switch' ? controller.open(second, createDiv()) : controller.close();
      const peerReload = broadcast({ sha256: 'c'.repeat(64), byteSize: 6, mtime: 30 }, 1, {
        pendingRevision: 0,
        isDirty: false,
      } as NativeEditableSaveSession);
      await Promise.all([userIntent, peerReload]);

      if (intent === 'switch') {
        expect(controller).toHaveProperty('session', secondSession.value);
        expect(secondSession.close).not.toHaveBeenCalled();
      } else {
        expect(controller).toHaveProperty('session', null);
      }
    },
  );

  it('rechecks clean peer state inside the queued reload before discarding new edits', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected PDF fixture.');
    const createdSession = session(pdf.path);
    let dirty = false;
    const native = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 0,
      get isDirty() {
        return dirty;
      },
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, { createNativeEditableSession: () => native });
    const createdAdapter = adapterFor(pdf.path, createdSession);
    let broadcast: VerifiedReloadListener | undefined;
    const controller = new ReaderController(
      new DocumentAdapterRegistry([createdAdapter.value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, createDiv());
    if (broadcast === undefined) throw new Error('Expected verified reload listener.');

    const peerReload = broadcast({ sha256: 'c'.repeat(64), byteSize: 6, mtime: 30 }, 1, {
      pendingRevision: 0,
      isDirty: false,
    } as NativeEditableSaveSession);
    dirty = true;
    await peerReload;

    expect(createdAdapter.open).toHaveBeenCalledOnce();
    expect(createdSession.close).not.toHaveBeenCalled();
    expect(controller).toHaveProperty('session', createdSession.value);
  });

  it('shows actionable conflict state when clean-peer reload throws an unexpected AbortError', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 0,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession() {
        return source;
      },
    });
    let broadcast: VerifiedReloadListener | undefined;
    const recoveredSession = session(pdf.path);
    const unexpectedAbort = new Error('reload cleanup aborted unexpectedly');
    unexpectedAbort.name = 'AbortError';
    createdSession.close.mockRejectedValueOnce(unexpectedAbort);
    const createdAdapter = adapterFor(pdf.path, createdSession);
    createdAdapter.open
      .mockResolvedValueOnce(createdSession.value)
      .mockResolvedValueOnce(recoveredSession.value);
    const host = createDiv();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([createdAdapter.value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(pdf, host);
    if (broadcast === undefined) throw new Error('Expected a verified-save listener.');

    await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 }, 1, {
      prepare: vi.fn(),
      commit: vi.fn(),
    });
    await vi.waitFor(() => {
      expect(createdSession.close).toHaveBeenCalledOnce();
    });
    expect(createdAdapter.open).toHaveBeenCalledOnce();

    expect(host.dataset['saveConflict']).toBe('true');
    const message = notice.mock.calls[0]?.[0];
    expect(message).toBeInstanceOf(DocumentFragment);
    const retry = (message as DocumentFragment).querySelector<HTMLButtonElement>('button');
    expect(retry?.textContent).toBe('Retry');
    retry?.click();
    await vi.waitFor(() => {
      expect(createdAdapter.open).toHaveBeenCalledTimes(2);
    });
    expect(host.dataset['saveConflict']).toBeUndefined();
  });

  it('does not report a failed peer reload after a newer open request supersedes it', async () => {
    const [first, second] = files('Books/First.pdf', 'Books/Second.pdf');
    if (first === undefined || second === undefined) throw new Error('Expected PDF fixtures.');
    const firstSession = session(first.path);
    const secondSession = session(second.path);
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 0,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(firstSession.value, { createNativeEditableSession: () => source });
    const reloadGate = deferred<void>();
    const opened = vi
      .fn<(file: TFile) => Promise<DocumentSession>>()
      .mockResolvedValueOnce(firstSession.value)
      .mockImplementationOnce(async () => {
        await reloadGate.promise;
        throw new Error('stale reload parser failed');
      })
      .mockResolvedValueOnce(secondSession.value);
    const adapter: DocumentAdapter = {
      id: 'overlapping-reload-adapter',
      supports: () => true,
      open: opened,
    };
    let broadcast: VerifiedReloadListener | undefined;
    const host = createDiv();
    const newerHost = createDiv();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
            broadcast = listener;
            return vi.fn();
          }),
        },
      },
    );
    await controller.open(first, host);
    if (broadcast === undefined) throw new Error('Expected a verified-save listener.');

    const staleReload = broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 }, 1, {
      prepare: vi.fn(),
      commit: vi.fn(),
    });
    await vi.waitFor(() => {
      expect(opened).toHaveBeenCalledTimes(2);
    });
    const newerOpen = controller.open(second, newerHost);
    reloadGate.resolve();
    await staleReload;
    await newerOpen;

    expect(host.dataset['saveConflict']).toBeUndefined();
    expect(notice).not.toHaveBeenCalled();
    expect(controller).toHaveProperty('session', secondSession.value);
  });

  it.each(['overwrite', 'rebase'] as const)(
    'requires explicit conflict action before %s and uses the right revision',
    async (action) => {
      const [pdf] = files('Books/First.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const vp = viewport();
      const queueReadingPosition = vi.fn();
      const createdSession = session(pdf.path, vp);
      const listeners: Array<(revision: number) => void> = [];
      const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const source = {
        baseToken,
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      } satisfies NativeEditableSaveSession;
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          listeners.push(onRevision);
          return source;
        },
      });
      const latest = { sha256: 'c'.repeat(64), byteSize: 9, mtime: 30 };
      if (action === 'rebase')
        Object.assign(source, {
          queueReadingPosition,
          canRebase: async () => true,
          rebase: async () => {
            Object.assign(vp.value, { readingAnchor: null });
            return latest;
          },
        });
      const conflict = new SaveConflictError(pdf.path, baseToken, latest);
      const save = vi
        .fn<(request: NativeDocumentSaveRequest) => Promise<never>>()
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce({} as never);
      const unregister = vi.fn();
      const register = vi.fn(() => unregister);
      const resolveSaveConflict = vi.fn(async () => action);
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        undefined,
        undefined,
        { saveCoordinator: { save, register }, resolveSaveConflict },
      );
      await controller.open(pdf, createDiv());
      listeners[0]?.(1);
      const renamed = 'Books/Renamed.pdf';
      Object.assign(pdf, { path: renamed });
      Object.assign(createdSession.value.descriptor, { path: renamed });
      controller.fileRenamed(pdf);
      expect(unregister).toHaveBeenCalledOnce();
      expect(register.mock.lastCall).toEqual([renamed, expect.any(Function), expect.any(Function)]);
      const localPosition = {
        coordinateSpace: 'text',
        section: 0,
        address: 'epubcfi(/6/2)',
      } as const;
      Object.assign(vp.value, { readingAnchor: localPosition });
      await controller.saveDocument();
      expect(save.mock.calls[0]?.[0].path).toBe(renamed);

      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[0]?.[0].overwrite).toBeUndefined();
      if (action === 'overwrite') {
        expect(resolveSaveConflict).toHaveBeenCalledWith(pdf.path);
        expect(save.mock.calls[1]?.[0]).toMatchObject({ overwrite: latest, baseToken });
      } else {
        expect(resolveSaveConflict).toHaveBeenCalledWith(pdf.path, 'compatible');
        expect(save.mock.calls[1]?.[0].overwrite).toBeUndefined();
        expect(save.mock.calls[1]?.[0].baseToken).toBe(latest);
        expect(queueReadingPosition).toHaveBeenCalledWith(localPosition);
        queueReadingPosition.mockClear();
        await controller.close();
        expect(queueReadingPosition).not.toHaveBeenCalled();
      }
    },
  );

  it('pauses failed background autosave with one deduplicated Notice and diagnostic', async () => {
    vi.useFakeTimers();
    try {
      const [pdf] = files('Books/First.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdSession = session(pdf.path);
      const listeners: Array<(revision: number) => void> = [];
      const source = {
        baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      } satisfies NativeEditableSaveSession;
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          listeners.push(onRevision);
          return source;
        },
      });
      const cause = new Error('disk full');
      const save = vi.fn(async () => Promise.reject(cause));
      const notice = vi.spyOn(Notice.prototype, 'constructor__');
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        undefined,
        undefined,
        { saveCoordinator: { save } },
      );
      await controller.open(pdf, createDiv());
      listeners[0]?.(1);
      await vi.advanceTimersByTimeAsync(750);

      const message = notice.mock.calls[0]?.[0];
      expect(message).toBeInstanceOf(DocumentFragment);
      expect((message as DocumentFragment).textContent).toContain(
        'Could not autosave PDF annotations. disk full',
      );
      expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to autosave PDF annotations', {
        path: pdf.path,
        cause,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(notice).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes a real Retry action that resumes the paused scheduler snapshot', async () => {
    vi.useFakeTimers();
    try {
      beginPluginActivation();
      const [pdf] = files('Books/First.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdViewport = viewport();
      const createdSession = session(pdf.path, createdViewport);
      const original = {
        ...annotationRecord('stable-id', 0, { kind: 'point', point: { x: 1, y: 2 } }),
        comment: 'Original comment',
      };
      Object.assign(createdSession.value, {
        listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
          sink([original]);
        },
      });
      const reopened = session(pdf.path);
      Object.assign(reopened.value, {
        listAnnotations: async (_signal: AbortSignal, sink: AnnotationSink) => {
          sink([{ ...original, comment: 'Confirmed retry comment' }]);
        },
      });
      const listeners: Array<(revision: number) => void> = [];
      const source = {
        baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
        committedRevision: 0,
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
        acceptVerifiedReload: vi.fn(),
      } satisfies NativeEditableSaveSession & { acceptVerifiedReload(token: BaseToken): void };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          listeners.push(onRevision);
          return source;
        },
      });
      const save = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce({});
      let broadcast: VerifiedReloadListener | undefined;
      const notice = vi.spyOn(Notice.prototype, 'constructor__');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const adapter = adapterFor(pdf.path, createdSession);
      adapter.open
        .mockResolvedValueOnce(createdSession.value)
        .mockResolvedValueOnce(reopened.value);
      const shell = capturingShellFactory();
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapter.value]),
        shell.createShell,
        undefined,
        {
          saveCoordinator: {
            save,
            register: vi.fn((_path: string, listener: VerifiedReloadListener) => {
              broadcast = listener;
              return vi.fn();
            }),
          },
        },
      );
      await controller.open(pdf, createDiv());
      shell.send({ type: 'open-sidebar', tab: 'annotations' });
      await vi.waitFor(() => {
        expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['stable-id']);
      });
      createdViewport.emit({
        type: 'annotation-change',
        change: {
          operation: 'upsert',
          annotation: {
            nativeId: 'stable-id',
            pageIndex: 0,
            type: 'highlight',
            rects: [{ x: 1, y: 2, width: 1, height: 1 }],
            selectedText: 'stable-id',
            color: '#ffd400',
            comment: 'Pending retry comment',
            tags: [],
            links: [],
            writable: true,
          },
        },
      });
      listeners[0]?.(1);
      await vi.advanceTimersByTimeAsync(750);
      const message = notice.mock.calls[0]?.[0];
      expect(message).toBeInstanceOf(DocumentFragment);
      const retry = (message as DocumentFragment).querySelector<HTMLButtonElement>('button');
      expect(retry?.textContent).toBe('Retry');
      expect(readerPerformanceSnapshot().counters).toMatchObject({
        annotationSaveFailures: 1,
        annotationSaves: 0,
      });
      expect(shell.created.sidebar?.annotationsPanel?.visibleIds()).toEqual(['stable-id']);
      expect(shell.created.sidebar?.annotationsPanel?.root.textContent).toContain(
        'Pending retry comment',
      );

      retry?.click();
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledTimes(2);
        expect(readerPerformanceSnapshot().counters).toMatchObject({
          annotationSaveRecoveries: 1,
          annotationSaves: 1,
        });
      });
      if (broadcast === undefined) throw new Error('Expected verified-save listener.');
      await broadcast({ sha256: 'b'.repeat(64), byteSize: 5, mtime: 20 }, 1, source);
      await vi.waitFor(() => {
        expect(shell.created.sidebar?.annotationsPanel?.root.textContent).toContain(
          'Confirmed retry comment',
        );
      });
      expect({
        ids: shell.created.sidebar?.annotationsPanel?.visibleIds(),
        opens: adapter.open.mock.calls.length,
      }).toEqual({ ids: ['stable-id'], opens: 2 });
    } finally {
      endPluginActivation();
      vi.useRealTimers();
    }
  });

  it('waits for the newest native revision before acknowledging a retried save', async () => {
    vi.useFakeTimers();
    try {
      beginPluginActivation();
      const [pdf] = files('Books/Retry-newest-revision.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdSession = session(pdf.path);
      const baseToken = { byteSize: 4, mtime: 10, sha256: 'a'.repeat(64) };
      const firstPrepared = Uint8Array.of(37, 80, 68, 70, 1);
      const newestPrepared = Uint8Array.of(37, 80, 68, 70, 2);
      const retryWrite = deferred<void>();
      const newestWrite = deferred<void>();
      const nativeState: {
        emitDirty: ((dirty: boolean) => void) | null;
        session: (NativeEditableSaveSession & { readonly committedRevision: number }) | null;
      } = { emitDirty: null, session: null };
      const nativeBridge = {
        onDirty(listener: (dirty: boolean) => void) {
          nativeState.emitDirty = listener;
          return () => {
            nativeState.emitDirty = null;
          };
        },
        save: vi
          .fn<() => Promise<Uint8Array>>()
          .mockResolvedValueOnce(firstPrepared)
          .mockResolvedValueOnce(newestPrepared),
      };
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          nativeState.session = retainedNativeSession(baseToken, nativeBridge, onRevision);
          return nativeState.session;
        },
      });
      const committedBytes: Uint8Array[] = [];
      const write = vi.fn(async (request: { readonly bytes: Uint8Array }) => {
        committedBytes.push(Uint8Array.from(request.bytes));
        if (committedBytes.length === 1) throw new Error('one-shot write failure');
        if (committedBytes.length === 2) {
          await retryWrite.promise;
          return { token: { ...baseToken, sha256: 'b'.repeat(64) } };
        }
        await newestWrite.promise;
        return { token: { ...baseToken, sha256: 'c'.repeat(64) } };
      });
      const notice = vi.spyOn(Notice.prototype, 'constructor__');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        undefined,
        undefined,
        {
          saveCoordinator: new DocumentSaveCoordinator(
            { write },
            vi.fn(async () => undefined),
          ),
        },
      );
      await controller.open(pdf, createDiv());
      const emitNativeDirty = () => {
        const listener = nativeState.emitDirty;
        if (listener === null) throw new Error('Expected native dirty listener.');
        listener(true);
      };
      emitNativeDirty();
      await vi.advanceTimersByTimeAsync(750);
      expect(write.mock.calls[0]?.[0].bytes).toEqual(firstPrepared);
      const message = notice.mock.calls[0]?.[0];
      expect(message).toBeInstanceOf(DocumentFragment);
      const retry = (message as DocumentFragment).querySelector<HTMLButtonElement>('button');
      retry?.click();
      await vi.waitFor(() => {
        expect(write).toHaveBeenCalledTimes(2);
        expect(write.mock.calls[1]?.[0].bytes).toEqual(firstPrepared);
      });

      emitNativeDirty();
      expect(nativeState.session?.pendingRevision).toBe(2);
      expect(controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        newestGeneration: 2,
        pendingRevision: 2,
      });
      retryWrite.resolve();
      await vi.waitFor(() => {
        expect(write).toHaveBeenCalledTimes(3);
        expect(write.mock.calls[2]?.[0].bytes).toEqual(newestPrepared);
      });
      expect(readerPerformanceSnapshot().counters.annotationSaveRecoveries).toBe(0);

      newestWrite.resolve();
      await vi.waitFor(() => {
        expect(readerPerformanceSnapshot().counters).toMatchObject({
          annotationSaveRecoveries: 1,
          annotationSaves: 2,
        });
      });
      expect(committedBytes).toEqual([firstPrepared, firstPrepared, newestPrepared]);
      expect(nativeState.session?.committedRevision).toBe(2);
      await controller.close();
      expect(committedBytes[committedBytes.length - 1]).toEqual(newestPrepared);
    } finally {
      endPluginActivation();
      vi.useRealTimers();
    }
  });

  it('routes a manual save failure through the shared actionable Retry boundary', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const listeners: Array<(revision: number) => void> = [];
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession(onRevision: (revision: number) => void) {
        listeners.push(onRevision);
        return source;
      },
    });
    const save = vi.fn(async () => Promise.reject(new Error('manual disk failure')));
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      undefined,
      undefined,
      { saveCoordinator: { save } },
    );
    await controller.open(pdf, createDiv());
    listeners[0]?.(1);

    await expect(controller.saveDocument()).rejects.toThrow('manual disk failure');

    const message = notice.mock.calls[0]?.[0];
    expect(message).toBeInstanceOf(DocumentFragment);
    expect((message as DocumentFragment).querySelector('button')?.textContent).toBe('Retry');
  });

  it('offers explicitly confirmed last-verified recovery for an ambiguous write', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const listeners: Array<(revision: number) => void> = [];
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession(onRevision: (revision: number) => void) {
        listeners.push(onRevision);
        return source;
      },
    });
    const failure = Object.assign(new Error('ambiguous write'), {
      path: pdf.path,
      preimage: new Uint8Array([1, 2, 3, 4]),
      preparedBytes: new Uint8Array([5, 6, 7]),
      restored: false,
    });
    const current = { sha256: 'c'.repeat(64), byteSize: 2, mtime: 30 };
    const inspectRecovery = vi.fn(async () => current);
    const recover = vi.fn(async () => source.baseToken);
    const confirmSaveRecovery = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(async () => Promise.reject(failure)),
          inspectRecovery,
          recover,
        },
        confirmSaveRecovery,
      },
    );
    await controller.open(pdf, createDiv());
    listeners[0]?.(1);
    await expect(controller.saveDocument()).rejects.toBe(failure);
    const message = notice.mock.calls[0]?.[0] as DocumentFragment;
    const restore = message.querySelector<HTMLButtonElement>('button');
    expect(restore?.textContent).toBe('Restore last verified copy');

    restore?.click();
    await vi.waitFor(() => {
      expect(confirmSaveRecovery).toHaveBeenCalledOnce();
    });
    expect(recover).not.toHaveBeenCalled();
    restore?.click();
    await vi.waitFor(() => {
      expect(confirmSaveRecovery).toHaveBeenCalledTimes(2);
      expect(confirmSaveRecovery).toHaveBeenLastCalledWith(pdf.path, current);
      expect(recover).toHaveBeenCalledWith(failure, current, expect.any(AbortSignal));
    });
  });

  it.each(['cancel', 'reload-discard'] as const)(
    'does not overwrite after a %s conflict action',
    async (action) => {
      const [pdf] = files('Books/First.pdf');
      if (pdf === undefined) throw new Error('Expected a PDF fixture.');
      const createdSession = session(pdf.path);
      const listeners: Array<(revision: number) => void> = [];
      const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
      const source = {
        baseToken,
        pendingRevision: 1,
        isDirty: true,
        prepare: vi.fn(),
        commit: vi.fn(),
        destroy: vi.fn(),
      } satisfies NativeEditableSaveSession;
      Object.assign(createdSession.value, {
        createNativeEditableSession(onRevision: (revision: number) => void) {
          listeners.push(onRevision);
          return source;
        },
      });
      const save = vi.fn(async () =>
        Promise.reject(
          new SaveConflictError(pdf.path, baseToken, {
            sha256: 'c'.repeat(64),
            byteSize: 9,
            mtime: 30,
          }),
        ),
      );
      const controller = new ReaderController(
        new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
        undefined,
        undefined,
        { saveCoordinator: { save }, resolveSaveConflict: vi.fn(async () => action) },
      );
      await controller.open(pdf, createDiv());
      listeners[0]?.(1);

      await expect(controller.saveDocument()).rejects.toBeInstanceOf(SaveConflictError);
      expect(save).toHaveBeenCalledOnce();
      await Promise.resolve();
    },
  );

  it('does not present Retry after an explicitly confirmed reload-discard', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdSession = session(pdf.path);
    const listeners: Array<(revision: number) => void> = [];
    const baseToken = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    const source = {
      baseToken,
      pendingRevision: 1,
      isDirty: true,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession(onRevision: (revision: number) => void) {
        listeners.push(onRevision);
        return source;
      },
    });
    const save = vi.fn(async () =>
      Promise.reject(
        new SaveConflictError(pdf.path, baseToken, {
          sha256: 'b'.repeat(64),
          byteSize: 5,
          mtime: 20,
        }),
      ),
    );
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      undefined,
      undefined,
      {
        saveCoordinator: { save },
        resolveSaveConflict: vi.fn(async () => 'reload-discard' as const),
      },
    );
    await controller.open(pdf, createDiv());
    listeners[0]?.(1);

    await expect(controller.saveDocument()).rejects.toBeInstanceOf(SaveConflictError);
    expect(notice).not.toHaveBeenCalled();
  });

  it('cleans a partially activated native save lifecycle when broadcast registration throws', async () => {
    const [pdf] = files('Books/First.pdf');
    if (pdf === undefined) throw new Error('Expected a PDF fixture.');
    const createdViewport = viewport();
    const createdSession = session(pdf.path, createdViewport);
    const source = {
      baseToken: { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 },
      pendingRevision: 0,
      isDirty: false,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
    } satisfies NativeEditableSaveSession;
    Object.assign(createdSession.value, {
      createNativeEditableSession() {
        return source;
      },
    });
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(pdf.path, createdSession).value]),
      undefined,
      undefined,
      {
        saveCoordinator: {
          save: vi.fn(),
          register: vi.fn(() => {
            throw new Error('register rejected');
          }),
        },
      },
    );

    const failure = await controller.open(pdf, createDiv()).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(DocumentOpenError);
    const activationCause = (failure as DocumentOpenError).cause;
    expect(activationCause).toBeInstanceOf(Error);
    expect((activationCause as Error).message).toBe('register rejected');
    expect(source.destroy).toHaveBeenCalledOnce();
    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
    await controller.close();
    expect(createdViewport.destroy).toHaveBeenCalledOnce();
    expect(createdSession.close).toHaveBeenCalledOnce();
  });
});

describe('annotation editor checkpoints', () => {
  async function editComment() {
    const [file] = files('Books/Checkpoint.pdf');
    if (file === undefined) throw new Error('Missing PDF');
    const vp = interactiveViewport();
    const doc = session(file.path, vp);
    const token = { sha256: 'a'.repeat(64), byteSize: 4, mtime: 10 };
    vp.editor.onDirty = (listener) => {
      vp.updateAnnotations.mockImplementation(() => {
        listener(true);
        return true;
      });
      return () => undefined;
    };
    Object.assign(doc.value, {
      createNativeEditableSession: (revision: (value: number) => void) =>
        retainedNativeSession(token, vp.editor, revision),
    });
    const write = vi.fn(async () => ({ token }));
    const resolveSaveConflict = vi.fn(async () => 'cancel' as const);
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, doc).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: new DocumentSaveCoordinator({ write }, vi.fn()), resolveSaveConflict },
    );
    const host = document.body.createDiv();
    await controller.open(file, host);
    vp.emitAnnotationFocus({
      annotations: [annotationRecord('highlight', 0, { kind: 'point', point: { x: 1, y: 2 } })],
      editable: true,
      position: { x: 10, y: 20 },
    });
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (field === null) throw new Error('Missing comment');
    field.focus();
    field.value = 'Committed comment';
    field.dispatchEvent(new Event('input'));
    return { controller, field, file, host, resolveSaveConflict, shell, token, vp, write };
  }

  it('saves one committed comment across repeated background events and leaves the IME focused', async () => {
    const r = await editComment();
    r.field.dispatchEvent(new Event('compositionstart'));
    r.field.value += ' にh';
    r.field.dispatchEvent(new InputEvent('input', { isComposing: true }));
    r.controller.checkpointReadingPosition();
    r.controller.checkpointReadingPosition();
    await vi.waitFor(
      () => {
        expect(r.controller.annotationSaveLifecycleSnapshot()).toMatchObject({
          committedRevision: 1,
          isDirty: false,
          inFlight: false,
        });
      },
      { timeout: 500 },
    );
    expect(r.vp.updateAnnotations).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ comment: 'Committed comment' }),
    );
    expect(r.write).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(r.field);
    expect(r.field.value).toBe('Committed comment にh');
    r.field.value = 'Committed comment 日本';
    r.field.dispatchEvent(new Event('compositionend'));
    r.field.dispatchEvent(new Event('input'));
    await r.controller.close();
    expect(r.write).toHaveBeenCalledTimes(2);
    r.host.remove();
  });

  it.each([true, false])(
    'saves typing during a slow write only on another checkpoint (second event %s)',
    async (repeated) => {
      const r = await editComment();
      const writing = deferred<{ token: BaseToken }>();
      r.write.mockReturnValueOnce(writing.promise);
      r.controller.checkpointReadingPosition();
      await vi.waitFor(() => {
        expect(r.write).toHaveBeenCalledOnce();
      });
      r.field.value += ' continued';
      r.field.dispatchEvent(new Event('input'));
      await vi.waitFor(() => {
        expect(r.controller.annotationSaveLifecycleSnapshot()?.pendingRevision).toBe(2);
      });
      if (repeated) r.controller.checkpointReadingPosition();
      await waitForAnimationFrame();
      expect(r.write).toHaveBeenCalledOnce();
      writing.resolve({ token: r.token });
      if (!repeated) {
        await vi.waitFor(() => {
          expect(r.controller.annotationSaveLifecycleSnapshot()).toMatchObject({
            committedRevision: 1,
            pendingRevision: 2,
            isDirty: true,
            inFlight: false,
          });
        });
        expect(r.write).toHaveBeenCalledOnce();
        r.controller.checkpointReadingPosition();
      }
      await vi.waitFor(() => {
        expect(r.controller.annotationSaveLifecycleSnapshot()).toMatchObject({
          committedRevision: 2,
          isDirty: false,
          inFlight: false,
        });
      });
      expect(r.write).toHaveBeenCalledTimes(2);
      await r.controller.close();
      r.host.remove();
    },
  );

  async function checkpointDuringSerialization() {
    const r = await editComment();
    const serialization = deferred<Uint8Array>();
    const remount = deferred<void>();
    const save = vi.spyOn(r.vp.editor, 'save').mockReturnValueOnce(serialization.promise);
    r.controller.checkpointReadingPosition();
    await vi.waitFor(() => {
      expect(save).toHaveBeenCalledOnce();
    });
    Object.assign(r.vp.interaction, {
      hasUncommittedInteraction: true,
      waitForInteraction: () => remount.promise,
    });
    r.vp.updateAnnotations.mockReturnValueOnce(false);
    r.field.value += ' continued';
    r.field.dispatchEvent(new Event('input'));
    r.controller.checkpointReadingPosition();
    await waitForAnimationFrame();
    expect(r.vp.updateAnnotations).toHaveBeenCalledTimes(2);
    expect(r.shell.created.annotationEditorPendingChanges).toBe(true);
    expect(r.write).not.toHaveBeenCalled();
    return {
      ...r,
      serialization,
      remount() {
        Object.assign(r.vp.interaction, { hasUncommittedInteraction: false });
        remount.resolve();
      },
    };
  }

  it('saves the second checkpoint once after the detached editor remounts during serialization', async () => {
    const r = await checkpointDuringSerialization();
    r.field.dispatchEvent(new Event('compositionstart'));
    r.field.value += ' にh';
    r.field.dispatchEvent(new InputEvent('input', { isComposing: true }));
    r.remount();
    r.serialization.resolve(Uint8Array.of(1));
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()).toMatchObject({
        savedGeneration: 2,
        committedRevision: 2,
        isDirty: false,
        inFlight: false,
      });
    });
    expect(r.vp.updateAnnotations).toHaveBeenCalledTimes(3);
    expect(r.vp.updateAnnotations).toHaveBeenLastCalledWith(
      expect.objectContaining({ comment: 'Committed comment continued' }),
    );
    expect(document.activeElement).toBe(r.field);
    expect(r.field.value).toBe('Committed comment continued にh');
    await r.controller.close();
    expect(r.write).toHaveBeenCalledTimes(2);
    r.host.remove();
  });

  it('leaves a rejected update pending if the editor is still unavailable after serialization', async () => {
    const r = await checkpointDuringSerialization();
    r.vp.updateAnnotations.mockReturnValueOnce(false);
    r.remount();
    r.serialization.resolve(Uint8Array.of(1));
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()?.inFlight).toBe(false);
    });
    expect(r.vp.updateAnnotations).toHaveBeenCalledTimes(3);
    expect(r.shell.created.annotationEditorPendingChanges).toBe(true);
    expect(r.write).toHaveBeenCalledOnce();
    await r.controller.close();
    r.host.remove();
  });

  it.each(['editor', 'session'])(
    'does not flush a replacement %s when a deferred checkpoint resumes',
    async (replacement) => {
      const r = await checkpointDuringSerialization();
      if (replacement === 'session') {
        r.serialization.resolve(Uint8Array.of(1));
        await r.controller.open(r.file, r.host);
      }
      r.vp.emitAnnotationFocus({
        annotations: [annotationRecord('other', 0, { kind: 'point', point: { x: 2, y: 3 } })],
        editable: true,
        position: { x: 20, y: 30 },
      });
      const field = r.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
      if (field === null) throw new Error('Missing replacement comment');
      field.value = 'New editor';
      field.dispatchEvent(new Event('input'));
      r.remount();
      if (replacement === 'editor') r.serialization.resolve(Uint8Array.of(1));
      await waitForAnimationFrame();
      expect(r.shell.created.annotationEditorPendingChanges).toBe(true);
      expect(r.write).toHaveBeenCalledTimes(replacement === 'session' ? 2 : 1);
      await r.controller.close();
      r.host.remove();
    },
  );

  it('keeps a deferred comment pending if serialization failed and autosave paused', async () => {
    const r = await checkpointDuringSerialization();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    r.serialization.reject(new Error('serialization failed'));
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(true);
    });
    r.remount();
    await waitForAnimationFrame();
    expect(r.shell.created.annotationEditorPendingChanges).toBe(true);
    expect(r.vp.updateAnnotations).toHaveBeenCalledTimes(2);
    expect(r.write).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(notice).toHaveBeenCalledOnce();
    const message = notice.mock.calls[0]?.[0] as DocumentFragment;
    message.querySelector<HTMLButtonElement>('[data-action="retry-save"]')?.click();
    await r.controller.close();
    r.host.remove();
  });

  it.each(['idle', 'writing'])(
    'does not retry a rejected comment update outside serialization (%s)',
    async (stage) => {
      const r = await editComment();
      const writing = deferred<{ token: BaseToken }>();
      if (stage === 'writing') {
        r.write.mockReturnValueOnce(writing.promise);
        r.controller.checkpointReadingPosition();
        await vi.waitFor(() => {
          expect(r.write).toHaveBeenCalledOnce();
        });
        r.field.value += ' continued';
        r.field.dispatchEvent(new Event('input'));
      }
      Object.assign(r.vp.interaction, {
        hasUncommittedInteraction: stage === 'idle',
        waitForInteraction: async () => undefined,
      });
      r.vp.updateAnnotations.mockReturnValueOnce(false);
      r.controller.checkpointReadingPosition();
      writing.resolve({ token: r.token });
      await waitForAnimationFrame();
      expect(r.shell.created.annotationEditorPendingChanges).toBe(true);
      expect(r.write).toHaveBeenCalledTimes(stage === 'idle' ? 0 : 1);
      await r.controller.close();
      r.host.remove();
    },
  );

  it('pauses on a hidden conflict without prompting or retrying until the user asks', async () => {
    const r = await editComment();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const cause = new SaveConflictError(r.file.path, r.token, { ...r.token, mtime: 11 });
    r.write.mockRejectedValueOnce(cause);
    r.controller.setReadingActive(false);
    r.controller.checkpointReadingPosition();
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(true);
    });
    r.controller.checkpointReadingPosition();
    await waitForAnimationFrame();
    expect(r.resolveSaveConflict).not.toHaveBeenCalled();
    expect(r.write).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), { path: r.file.path, cause });
    expect(notice).toHaveBeenCalledOnce();
    const message = notice.mock.calls[0]?.[0] as DocumentFragment;
    message.querySelector<HTMLButtonElement>('[data-action="retry-save"]')?.click();
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(false);
    });
    await r.controller.close();
    r.host.remove();
  });

  it('reports a failed Mod+S write only once across the view, scheduler and editor close', async () => {
    const r = await editComment();
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pending = deferred<{ token: BaseToken }>();
    r.write.mockReturnValueOnce(pending.promise);
    const register = vi.spyOn(Scope.prototype, 'register');
    const leaf = WorkspaceLeaf.create2__(App.createConfigured__()).asOriginalType3__();
    const view = new AbyssDocumentView(leaf, { createController: () => r.controller });
    view.file = r.file;
    const save = register.mock.calls.find(([, key]) => key === 's')?.[2];
    if (save === undefined) throw new Error('Missing Mod+S callback');
    expect(save(new KeyboardEvent('keydown'), {} as never)).toBe(false);
    await vi.waitFor(() => {
      expect(r.write).toHaveBeenCalledOnce();
    });
    r.shell.created.closeAnnotationEditor();
    await waitForAnimationFrame();
    const cause = new Error('readback failed');
    pending.reject(cause);
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(true);
    });
    await waitForAnimationFrame();
    expect(notice).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), { path: r.file.path, cause });
    const message = notice.mock.calls[0]?.[0] as DocumentFragment;
    message.querySelector<HTMLButtonElement>('[data-action="retry-save"]')?.click();
    await vi.waitFor(() => {
      expect(r.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(false);
    });
    await r.controller.close();
    view.unload();
    r.host.remove();
  });

  it('reports an editor flush error independently and retains the draft', async () => {
    const r = await editComment();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cause = new Error('editor unavailable');
    r.vp.updateAnnotations.mockImplementationOnce(() => {
      throw cause;
    });
    r.controller.checkpointReadingPosition();
    await waitForAnimationFrame();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ path: r.file.path, cause }),
    );
    expect(r.write).not.toHaveBeenCalled();
    expect(r.shell.created.annotationEditorPendingChanges).toBe(true);
    await r.controller.close();
    r.host.remove();
  });
});

describe('reader capabilities', () => {
  it('does not impose page controls, settings, annotation tools or shortcuts on a minimal session', async () => {
    const [file] = files('Books/Flow.epub');
    if (file === undefined) throw new Error('Missing fixture');
    const vp = viewport();
    const source = session(file.path, vp);
    const listAnnotations = vi.fn(async () => undefined);
    const createNativeEditableSession = vi.fn(() => null);
    Object.assign(source.value, {
      capabilities: new Set(),
      listAnnotations,
      createNativeEditableSession,
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: { save: vi.fn(), register: vi.fn() } },
    );
    await controller.open(file, createDiv());
    expect(createNativeEditableSession).not.toHaveBeenCalled();
    await controller.resolveAnnotationLink({ id: 'disabled', page: 1 });
    expect(listAnnotations).not.toHaveBeenCalled();
    controller.refreshReadingSettings();
    controller.showOutline();
    controller.searchDocument();
    shell.send({ type: 'toggle-sidebar' });
    shell.send({ type: 'next-page' });
    shell.send({ type: 'zoom-step', direction: 1 });
    shell.send({ type: 'set-scale', scale: 1 });
    shell.send({ type: 'set-profile', profile: 'dark' });
    shell.send({ type: 'set-layout', layout: { pages: 'facing', scrolling: 'continuous' } });
    const key = new KeyboardEvent('keydown', {
      ctrlKey: true,
      key: 'f',
      bubbles: true,
      cancelable: true,
    });
    shell.created.documentHost.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(vp.setLayout).not.toHaveBeenCalled();
    expect(vp.setReadingColors).not.toHaveBeenCalled();
    expect(vp.goTo).not.toHaveBeenCalled();
    expect(vp.setScale).not.toHaveBeenCalled();
    expect(vp.stepScale).not.toHaveBeenCalled();
    expect(shell.created.sidebar).toBeNull();
    expect(shell.created.annotationToolbar).toBeNull();
    expect(shell.created.toolbar.root.hidden).toBe(true);
    await controller.close();
  });

  it('leaves Save to the host when a writable adapter has no active save session', async () => {
    const [file] = files('Books/Alternate.epub');
    if (file === undefined) throw new Error('Missing fixture');
    const vp = interactiveViewport();
    const source = session(file.path, vp);
    const createNativeEditableSession = vi.fn(() => null);
    Object.assign(source.value, { createNativeEditableSession });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
      shell.createShell,
      undefined,
      { saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(file, createDiv());
    expect(createNativeEditableSession).toHaveBeenCalledTimes(1);
    expect(shell.created.features.writable).toBe(true);
    expect(controller.canSaveDocument()).toBe(false);
    await controller.close();
  });

  it('keeps a restricted session read-only even when its adapter supplies editing operations', async () => {
    const [file] = files('Books/Signed.pdf');
    if (file === undefined) throw new Error('Missing fixture');
    const vp = interactiveViewport();
    const source = session(file.path, vp);
    Object.assign(source.value, {
      annotationCapabilities: {
        readOnlyReason: { code: 'signed-document', message: 'Signed PDF' },
      },
    });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
      shell.createShell,
    );
    await controller.open(file, createDiv());
    await controller.saveDocument();
    expect(vp.commitNativeTextEdit).not.toHaveBeenCalled();
    expect(controller.canSaveDocument()).toBe(false);
    expect(shell.created.features.writable).toBe(false);
    expect(shell.created.features.tabs).toContain('annotations');
    await controller.close();
  });

  it('uses editor tools only and never exports partial snapshots or edits cards without interactions', async () => {
    const [file] = files('Books/Partial.epub');
    if (file === undefined) throw new Error('Missing fixture');
    const vp = editableViewport();
    Object.assign(vp.editor, { supportedTools: ['ink'] });
    const source = session(file.path, vp);
    const listAnnotations = vi.fn(async () => undefined);
    Object.assign(source.value, {
      capabilities: new Set(['annotation-write', 'annotation-snapshots']),
      listAnnotations,
    });
    const shell = capturingShellFactory();
    const editPreferences = vi.fn(async () => false);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
      shell.createShell,
      undefined,
      { editPreferences, annotationExporter: { run: vi.fn() } },
    );
    await controller.open(file, createDiv());
    expect.soft(shell.created.features.exportAnnotations).toBe(false);
    expect.soft(shell.created.annotationToolbar?.hasTool('highlight')).toBe(false);
    expect(shell.created.annotationToolbar?.hasTool('ink')).toBe(true);
    shell.send({ type: 'edit-preferences', section: 'tools' });
    expect.soft(editPreferences).not.toHaveBeenCalled();
    shell.send({ type: 'open-sidebar', tab: 'annotations' });
    vp.emit({
      type: 'annotation-change',
      change: {
        operation: 'upsert',
        annotation: {
          nativeId: 'native',
          type: 'ink',
          pageIndex: 0,
          rects: [{ x: 1, y: 1, width: 20, height: 30 }],
          tags: [],
          links: [],
          writable: true,
          canComment: true,
        },
      },
    });
    await waitForAnimationFrame();
    const card = shell.created.root.querySelector('[data-annotation-id="native"]');
    expect(card).not.toBeNull();
    expect.soft(card?.hasAttribute('data-comment-editable')).toBe(false);
    expect(listAnnotations).not.toHaveBeenCalled();
    await controller.close();
  });

  it('preserves only supported reading controls after a file changes format capabilities', async () => {
    const [file] = files('Books/Reload.epub');
    if (file === undefined) throw new Error('Missing fixture');
    const adapter = adapterFor(file.path, session(file.path));
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
    );
    await controller.open(file, createDiv());
    shell.send({ type: 'set-scale', scale: 1.75 });
    const vp = viewport();
    const next = session(file.path, vp);
    Object.assign(next.value, { capabilities: new Set() });
    adapter.open.mockResolvedValueOnce(next.value);
    await controller.refreshChangedFile(file);
    expect.soft(vp.setScale).not.toHaveBeenCalled();
    expect(vp.goTo).not.toHaveBeenCalled();
    await controller.close();
  });

  it('selects the first supported tab and omits unavailable panels, shortcuts and tools', async () => {
    const [file] = files('Books/Search.epub');
    if (file === undefined) throw new Error('Missing fixture');
    const vp = viewport();
    const source = session(file.path, vp);
    Object.assign(source.value, { capabilities: new Set(['text-search']) });
    const shell = capturingShellFactory();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, source).value]),
      shell.createShell,
    );
    await controller.open(file, createDiv());
    shell.send({ type: 'toggle-sidebar' });
    const sidebar = shell.created.sidebar;
    expect(sidebar?.tabLabels).toEqual(['Search']);
    expect(sidebar?.activeTab).toBe('search');
    expect(
      sidebar?.root.querySelector('[role="tablist"], [role="tab"], [role="tabpanel"]'),
    ).toBeNull();
    expect(sidebar?.searchPanel?.root.getAttribute('role')).toBe('region');
    expect(shell.created.annotationToolbar).toBeNull();
    expect(shell.created.root.querySelector<HTMLElement>('[data-control="overflow"]')?.hidden).toBe(
      true,
    );
    expect(sidebar?.outlinePanel).toBeUndefined();
    const input = sidebar?.searchPanel?.input;
    if (input === undefined) throw new Error('Missing search field');
    input.value = 'term';
    input.dispatchEvent(new Event('input'));
    vp.emit({
      type: 'search-results',
      results: {
        query: 'term',
        complete: true,
        hits: [{ id: 'term', pageIndex: 0, matchIndex: 0, preview: 'term', previewMatches: [] }],
      },
    });
    const result = shell.created.root.querySelector('[data-search-result]');
    expect(result?.getAttribute('aria-label')).toBe('term');
    expect(result?.textContent).toBe('term');
    await controller.close();
  });
});

it('reserves the toolbar during a slow open but exposes it only when the session can act', async () => {
  const [file] = files('Books/Slow.pdf');
  if (file === undefined) throw new Error('Missing fixture');
  const source = session(file.path);
  const gate = deferred<void>();
  const adapter = adapterFor(file.path, source);
  adapter.open.mockImplementation(async () => {
    await gate.promise;
    return source.value;
  });
  const shell = capturingShellFactory();
  const controller = new ReaderController(
    new DocumentAdapterRegistry([adapter.value]),
    shell.createShell,
  );
  const opening = controller.open(file, createDiv());
  await vi.waitFor(() => {
    expect(adapter.open).toHaveBeenCalledOnce();
  });
  expect(shell.created.root.getAttribute('aria-busy')).toBe('true');
  gate.resolve();
  await opening;
  expect(shell.created.root.hasAttribute('aria-busy')).toBe(false);
  shell.created.toolbar.sidebarButton.click();
  expect(shell.created.sidebar?.isOpen).toBe(true);
  await controller.close();
});

it.each([true, false])(
  'checks OCR capabilities and cancels recognition on close (%s)',
  async (supported) => {
    const [file] = files('Books/OCR.pdf');
    if (file === undefined) throw new Error('Missing fixture');
    const view = interactiveViewport();
    const doc = session(file.path, view);
    const token = { sha256: 'f'.repeat(64), byteSize: 2, mtime: 10 };
    const position = vi.fn();
    Object.assign(doc.value, {
      capabilities: new Set([...doc.value.capabilities, 'ocr']),
      ocr: supported ? { sample: vi.fn(), process: vi.fn() } : undefined,
      createNativeEditableSession: (onRevision: (revision: number) => void) =>
        Object.assign(retainedNativeSession(token, view.editor, onRevision), {
          queueReadingPosition: position,
        }),
    });
    const shell = capturingShellFactory();
    const openOcr = vi.fn<(context: OcrContext) => void>();
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapterFor(file.path, doc).value]),
      shell.createShell,
      undefined,
      { openOcr, saveCoordinator: { save: vi.fn() } },
    );
    await controller.open(file, createDiv());
    expect(shell.created.features.ocr).toBe(supported ? true : undefined);
    shell.send({ type: 'ocr' });
    expect(openOcr).toHaveBeenCalledTimes(supported ? 1 : 0);
    const ctx = openOcr.mock.calls[0]?.[0];
    if (ctx !== undefined) {
      expect(ctx.ready()).toBe(true);
      expect(ctx.pageIndex).toBe(0);
      vi.useFakeTimers();
      try {
        const location = { pageIndex: 2 };
        Object.assign(view.value, { readingAnchor: location });
        view.emit({ type: 'reading-position', location });
        expect(await ctx.flush()).toEqual(token);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(position).not.toHaveBeenCalled();
        // The freshly mounted reader restores its anchor passively.
        Object.assign(view.value, { readingAnchor: null });
        await ctx.refresh(token);
        ctx.finish();
        await vi.advanceTimersByTimeAsync(31_000);
        expect(position).toHaveBeenCalledWith(location);
      } finally {
        vi.useRealTimers();
      }
      expect(() => {
        ctx.resumeCopy(file, { ...token, mtime: 12 });
      }).toThrow();
      expect(() => {
        ctx.resumeCopy(file, token);
      }).not.toThrow();
      await expect(ctx.refresh({ ...token, mtime: 18 })).rejects.toThrow();
    }
    await controller.close();
    if (ctx !== undefined) expect(ctx.signal.aborted).toBe(true);
  },
);
it('navigates a text book and keeps type size, spread and progress independent of PDF settings', async () => {
  const [file] = files('Night.epub');
  if (file === undefined) throw new Error('Missing fixture');
  const vp = viewport(0);
  const turn = vi.fn(async () => undefined);
  const goToFraction = vi.fn(async () => undefined);
  Object.assign(vp.value, { turn, goToFraction });
  const doc = session(file.path, vp);
  const notice = vi.spyOn(Notice.prototype, 'constructor__');
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const listAnnotations = vi.fn(async (_signal: AbortSignal, sink: AnnotationSink) => {
    sink([]);
  });
  Object.assign(doc.value, {
    capabilities: new Set(['reflow', 'page-layout', 'zoom', 'outline', 'existing-annotations']),
    liveAnnotations: true,
    listAnnotations,
    readingWarning: 'Signed book',
  });
  const host = createDiv();
  const capture = capturingShellFactory();
  const state = profileState();
  const updateReflow = vi.fn(async () => undefined);
  const profile = Object.assign(state.value, { updateReflow });
  const reader = new ReaderController(
    new DocumentAdapterRegistry([adapterFor(file.path, doc).value]),
    capture.createShell,
    profile,
  );
  await reader.open(file, host);
  expect(capture.created.features.reflow).toBe(true);
  vp.emit({ type: 'reading-tap', count: 1 });
  vp.emit({ type: 'reader-shortcut', action: 'undo-annotation' });
  vp.emit({ type: 'reader-shortcut', action: 'save' });
  vp.emit({ type: 'reader-shortcut', action: 'search' });
  expect(notice).toHaveBeenCalledWith('Signed book', undefined);
  expect(await reader.resolveAnnotationLink({ id: 'missing' })).toBe(false);
  expect(listAnnotations).toHaveBeenCalled();
  vp.emit({ type: 'reader-error', message: 'Missing chapter', cause: new Error() });
  expect(notice).toHaveBeenCalledWith('Missing chapter', undefined);
  expect(log).toHaveBeenCalled();
  goToFraction.mockRejectedValueOnce(new Error('Cannot resolve position'));
  capture.send({ type: 'go-to-fraction', fraction: 0.9 });
  await vi.waitFor(() => {
    expect(notice).toHaveBeenCalledWith('Could not open that passage.', undefined);
  });
  vp.emit({ type: 'annotations-updated', annotations: [] });
  vp.emit({ type: 'reading-progress', fraction: 0.55, chapter: 'Stars' });
  expect(host.querySelector('[data-control=progress]')?.textContent).toBe('55%');
  capture.send({ type: 'next-page' });
  expect(turn).toHaveBeenCalledWith(1);
  capture.send({ type: 'go-to-fraction', fraction: 0.3 });
  expect(goToFraction).toHaveBeenCalledWith(0.3);
  vp.emit({ type: 'scale-change', scale: 1.3 });
  expect(updateReflow).toHaveBeenCalledWith({
    layout: { pages: 'facing', scrolling: 'page-by-page' },
    scale: 1.3,
  });
  capture.send({ type: 'set-layout', layout: { pages: 'single', scrolling: 'continuous' } });
  expect(state.updateLayout).not.toHaveBeenCalled();
  reader.refreshReadingSettings('layout');
  reader.refreshReadingSettings('reflow');
  expect(vp.setScale).toHaveBeenCalledWith(1);
  expect(vp.setLayout).toHaveBeenLastCalledWith({
    pages: 'facing',
    scrolling: 'page-by-page',
  });
  await reader.close();
});

describe('plain text editing', () => {
  async function mount() {
    const [file] = files('Books/Story.txt');
    if (file === undefined) throw new Error('Missing fixture');
    const vp = viewport(0);
    const editor = {
      editing: true,
      composing: false,
      setEditing: vi.fn((v: boolean) => {
        editor.editing = v;
      }),
      flush: vi.fn(),
    };
    Object.assign(vp.value, { textEditor: editor });
    const book = session(file.path, vp);
    const baseToken = { sha256: 'first', byteSize: file.stat.size, mtime: file.stat.mtime };
    const native = {
      baseToken,
      isDirty: false,
      pendingRevision: 0,
      prepare: vi.fn(),
      commit: vi.fn(),
      destroy: vi.fn(),
      recoveryBytes: new Uint8Array([75]),
    };
    const change = { notify: vi.fn<(revision: number) => void>() as (revision: number) => void };
    Object.assign(book.value, {
      capabilities: new Set(['text-write']),
      createNativeEditableSession(onRevision: (revision: number) => void) {
        change.notify = onRevision;
        return native;
      },
    });
    const edit = () => {
      native.isDirty = true;
      change.notify(++native.pendingRevision);
    };
    const save = vi.fn(async () => {
      native.isDirty = false;
      return {} as never;
    });
    const resolveSaveConflict = vi.fn<() => Promise<'cancel'>>().mockResolvedValue('cancel');
    const saveTextCopy = vi.fn(async () => undefined);
    const offerTextCopy = vi.fn(async () => undefined);
    const shell = capturingShellFactory();
    const adapter = adapterFor(file.path, book);
    const controller = new ReaderController(
      new DocumentAdapterRegistry([adapter.value]),
      shell.createShell,
      undefined,
      {
        saveCoordinator: { save },
        resolveSaveConflict,
        saveTextCopy,
        offerTextCopy,
      },
    );
    const host = createDiv();
    await controller.open(file, host);
    const conflict = new SaveConflictError(file.path, baseToken, {
      ...baseToken,
      sha256: 'foreign',
    });
    return {
      controller,
      host,
      file,
      native,
      editor,
      shell,
      save,
      edit,
      resolveSaveConflict,
      saveTextCopy,
      offerTextCopy,
      conflict,
      adapter,
    };
  }
  it('only writes committed revisions, flushing changes at mode switches and blur', async () => {
    const r = await mount();
    expect(r.controller.canSaveDocument()).toBe(true);
    expect(r.controller.editsText()).toBe(true);
    expect(r.shell.created.root.hasAttribute('data-text-editor')).toBe(true);
    expect(r.host.querySelector('[data-control=text-edit]')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    await r.controller.saveDocument();
    expect(r.save).not.toHaveBeenCalled();
    r.edit();
    r.shell.send({ type: 'text-edit' });
    expect(r.editor.editing).toBe(false);
    await vi.waitFor(() => {
      expect(r.save).toHaveBeenCalledOnce();
    });
    r.shell.send({ type: 'text-edit' });
    expect(r.editor.editing).toBe(true);
    r.edit();
    r.controller.checkpointReadingPosition();
    await vi.waitFor(() => {
      expect(r.save).toHaveBeenCalledTimes(2);
    });
    r.editor.flush.mockImplementationOnce(r.edit);
    await r.controller.close();
    expect(r.save).toHaveBeenCalledTimes(3);
  });
  it('provides a copy of the latest draft and allows manual retry after write errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notices = vi.spyOn(Notice.prototype, 'constructor__');
    const r = await mount();
    r.save.mockRejectedValueOnce(new Error('disk full'));
    r.edit();
    await expect(r.controller.saveDocument()).rejects.toThrow('disk full');
    r.edit();
    Object.assign(r.native, { recoveryBytes: Uint8Array.of(42) });
    const copy = notices.mock.calls.flatMap(([m]) =>
      m instanceof DocumentFragment
        ? Array.from(m.querySelectorAll<HTMLButtonElement>('[data-action=save-text-copy]'))
        : [],
    );
    expect(copy).toHaveLength(1);
    copy[0]?.click();
    expect(r.saveTextCopy).toHaveBeenCalledWith(r.file.path, r.native.recoveryBytes);
    await r.controller.saveDocument();
    expect(r.save).toHaveBeenCalledTimes(2);
    expect(r.controller.annotationSaveLifecycleSnapshot()?.paused).toBe(false);
    await r.controller.close();
  });
  it('saves text even when the translation popup is visible', async () => {
    const r = await mount();
    vi.spyOn(r.shell.created, 'annotationEditorOpen', 'get').mockReturnValue(true);
    vi.useFakeTimers();
    try {
      r.edit();
      await vi.advanceTimersByTimeAsync(5100);
      expect(r.save).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await r.controller.close();
    }
  });
  it('writes a separate copy before a conflicting reload', async () => {
    const r = await mount();
    r.save.mockRejectedValueOnce(r.conflict);
    r.edit();
    await expect(r.controller.saveDocument()).rejects.toThrow();
    expect(r.resolveSaveConflict).not.toHaveBeenCalled();
    expect(r.saveTextCopy).toHaveBeenCalledWith(r.file.path, r.native.recoveryBytes);
    expect(r.save).toHaveBeenCalledOnce();
    expect(r.adapter.open).toHaveBeenCalledTimes(2);
    await r.controller.close();
  });
  it('protects the last revision while a failed close is writing its recovery copy', async () => {
    const r = await mount();
    r.save.mockRejectedValueOnce(new Error('locked'));
    const blocked: boolean[] = [];
    r.offerTextCopy.mockImplementationOnce(async () => {
      blocked.push(r.host.inert);
      Object.assign(r.native, { recoveryBytes: Uint8Array.of(81) });
      r.edit();
    });
    r.edit();
    await r.controller.close();
    expect(r.offerTextCopy).toHaveBeenLastCalledWith(r.host, r.file.path, Uint8Array.of(81));
    expect(blocked).toEqual([true]);
    expect(r.host.inert).toBe(false);
    expect(r.native.destroy).toHaveBeenCalledOnce();
  });
  it('retains the latest draft in the running plugin on a failed close', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await mount();
    r.save.mockRejectedValueOnce(new Error('disk full'));
    r.edit();
    await r.controller.close();
    expect(r.offerTextCopy).toHaveBeenCalledWith(r.host, r.file.path, r.native.recoveryBytes);
    expect(r.native.destroy).toHaveBeenCalled();
  });
  it('protects edits made while a recovery copy is being written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await mount();
    r.save.mockRejectedValueOnce(r.conflict);
    r.saveTextCopy.mockImplementationOnce(async () => {
      r.edit();
    });
    r.edit();
    await expect(r.controller.saveDocument()).rejects.toThrow();
    expect(r.adapter.open).toHaveBeenCalledTimes(1);
    expect(r.native.pendingRevision).toBe(2);
    await r.controller.close();
    expect(r.offerTextCopy).toHaveBeenCalledOnce();
  });
  it('checks a same-stat external revision and keeps editing mode on replacement', async () => {
    const r = await mount();
    r.shell.send({ type: 'text-edit' });
    r.editor.composing = true;
    await r.controller.refreshChangedFile(r.file);
    expect(r.adapter.open).toHaveBeenCalledTimes(1);
    r.editor.composing = false;
    await r.controller.refreshChangedFile(r.file);
    expect(r.adapter.open).toHaveBeenCalledTimes(2);
    expect(r.editor.editing).toBe(false);
    await r.controller.close();
  });
});
