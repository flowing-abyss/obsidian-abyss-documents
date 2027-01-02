import { Menu, type TFile } from 'obsidian';
import {
  App,
  FileView as MockFileView,
  TFile as MockTFile,
  WorkspaceLeaf as MockWorkspaceLeaf,
  Notice,
  Scope,
} from 'obsidian-test-mocks/obsidian';
import { describe, expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import { DocumentImportOffer, DocumentOpenError } from '../document-core/errors.js';
import type { AnnotationHrefReference } from './annotation-transfer.js';
import {
  ANNOTATION_LINK_RESOLVED_EVENT,
  AbyssDocumentView,
  DOCUMENT_VIEW_TYPE,
  type ReaderViewController,
} from './document-view.js';
import type {
  AnnotationLoadTestSnapshot,
  AnnotationSaveLifecycleSnapshot,
} from './reader-controller.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function viewFixture(controller: ReaderViewController, path = 'Books/Guide.pdf') {
  const app = App.createConfigured__({ files: { [path]: '' } });
  const source = app.vault.getAbstractFileByPath(path);
  if (!(source instanceof MockTFile)) throw new Error(`Expected a test file at ${path}.`);
  const leaf = MockWorkspaceLeaf.create2__(app).asOriginalType3__();
  const view = new AbyssDocumentView(leaf, { createController: () => controller });
  return { file: source.asOriginalType2__(), leaf, view };
}

function controller() {
  const lifecycle: AnnotationSaveLifecycleSnapshot = {
    activeSerializations: 0,
    activeWrites: 0,
    committedRevision: 3,
    failures: 0,
    inFlight: false,
    isDirty: false,
    newestGeneration: 2,
    paused: false,
    pendingRevision: 3,
    recoveries: 0,
    savedGeneration: 2,
    saves: 1,
  };
  const annotationSaveLifecycleSnapshot = vi.fn(() => lifecycle);
  const annotationLoadTestSnapshot: AnnotationLoadTestSnapshot = {
    cacheReadFaults: 1,
    extractionFaults: 1,
    loadsFailed: 1,
    loadsSettled: 1,
    loadsStarted: 1,
  };
  const setAnnotationLoadTestFault = vi.fn();
  const open = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const showOutline = vi.fn();
  const searchDocument = vi.fn();
  const refreshReadingSettings = vi.fn();
  const saveDocument = vi.fn(async () => undefined);
  const resolveAnnotationLink = vi.fn(async (_reference: AnnotationHrefReference) => true);
  const reader: ReaderViewController = {
    annotationLoadTestSnapshot: () => annotationLoadTestSnapshot,
    annotationSaveLifecycleSnapshot,
    open,
    close,
    refreshReadingSettings,
    resolveAnnotationLink,
    saveDocument,
    searchDocument,
    showOutline,
    setAnnotationLoadTestFault,
  };
  return {
    annotationLoadTestSnapshot,
    annotationSaveLifecycleSnapshot,
    close,
    open,
    reader,
    refreshReadingSettings,
    resolveAnnotationLink,
    saveDocument,
    searchDocument,
    showOutline,
    setAnnotationLoadTestFault,
  };
}

describe('AbyssDocumentView', () => {
  it('offers PDF actions and the actual file in the breadcrumb menu', async () => {
    const controls = controller();
    const { view, leaf, file } = viewFixture(controls.reader);
    await view.setState({ file: file.path }, { history: false });
    vi.spyOn(MockFileView.prototype, 'onPaneMenu').mockImplementation(() => undefined);
    const entries = captureMenuItems();
    const trigger = vi.spyOn(view.app.workspace, 'trigger');
    const menu = new Menu();
    view.onPaneMenu(menu, 'more-options');
    expect(trigger).toHaveBeenCalledWith('file-menu', menu, file, 'more-options', leaf);
    entries.find((item) => item.title === 'Search PDF')?.click();
    entries.find((item) => item.title === 'Show outline')?.click();
    expect(controls.searchDocument).toHaveBeenCalledOnce();
    expect(controls.showOutline).toHaveBeenCalledOnce();
    expect(entries.map((item) => item.title)).not.toContain('Reading mode');
  });

  it('limits the native file actions to the open PDF and the supported capabilities', async () => {
    const controls = controller();
    const setReadingMode = vi.fn();
    const entries = captureMenuItems();
    const menu = new Menu();
    vi.spyOn(MockFileView.prototype, 'onPaneMenu').mockImplementation(() => undefined);
    document.body.addClass('is-mobile');
    try {
      const { view, file, leaf } = viewFixture({
        ...controls.reader,
        canSaveDocument: () => true,
        setReadingMode,
        supportsTab: () => false,
      });
      Object.assign(view.contentEl, { showPopover: vi.fn() });
      view.load();
      view.onPaneMenu(menu, 'more-options');
      await view.setState({ file: file.path }, { history: false });
      view.onPaneMenu(menu, 'tab-header');
      expect(entries).toEqual([]);
      view.onPaneMenu(menu, 'more-options');
      expect(entries.map((item) => item.title)).toEqual(['Save PDF', 'Reading mode']);
      view.app.workspace.trigger('active-leaf-change', leaf);
      for (const entry of entries) entry.click();
      expect(controls.saveDocument).toHaveBeenCalledOnce();
      expect(setReadingMode).toHaveBeenCalledWith(true);
      view.app.workspace.trigger('active-leaf-change', null);
      expect(setReadingMode).toHaveBeenLastCalledWith(false);
      view.unload();
    } finally {
      document.body.removeClass('is-mobile');
    }
  });

  it('debounces vault updates only for the open file and cancels them on unload', async () => {
    vi.useFakeTimers();
    try {
      const fixture = controller();
      const refresh = vi.fn(async () => {});
      const prepareFileRefresh = vi.fn((_file: TFile) => refresh);
      const fileRenamed = vi.fn();
      const { file, view } = viewFixture({
        ...fixture.reader,
        fileRenamed,
        prepareFileRefresh,
      });
      view.load();
      await view.setState({ file: file.path }, { history: false });
      const vault = view.app.vault;
      vault.trigger('rename', file, 'Old.pdf');
      expect(fileRenamed).toHaveBeenCalledWith(file);
      vault.trigger('modify', { path: 'other.pdf' });
      await vi.advanceTimersByTimeAsync(500);
      expect(refresh).not.toHaveBeenCalled();
      vault.trigger('modify', file);
      vault.trigger('modify', file);
      expect(prepareFileRefresh).toHaveBeenLastCalledWith(file);
      expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(refresh).toHaveBeenCalledOnce();
      vault.trigger('modify', file);
      await view.onUnloadFile(file);
      await vi.advanceTimersByTimeAsync(500);
      expect(refresh).toHaveBeenCalledOnce();
      view.unload();
    } finally {
      vi.useRealTimers();
    }
  });
  it('exposes only the typed read-only save lifecycle through the public view boundary', () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);

    expect(fixture.view.annotationSaveLifecycleSnapshot()).toEqual(
      reader.annotationSaveLifecycleSnapshot(),
    );
  });

  it('forwards only the narrow typed annotation-load test fault through the public view', () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);

    fixture.view.setAnnotationLoadTestFault({ cacheRead: 'fail', extractionDelayMs: 350 });
    fixture.view.setAnnotationLoadTestFault(null);

    expect(reader.setAnnotationLoadTestFault.mock.calls).toEqual([
      [{ cacheRead: 'fail', extractionDelayMs: 350 }],
      [null],
    ]);
  });

  it('exposes read-only annotation-load fault telemetry through the public view boundary', () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);

    expect(fixture.view.annotationLoadTestSnapshot()).toEqual(reader.annotationLoadTestSnapshot);
  });

  it('forwards canonical deep-link state after the PDF is mounted and rejects malformed state', async () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);
    await fixture.view.setState(
      {
        file: fixture.file.path,
        subpath: '#page=2&annotation=12R',
      },
      { history: false },
    );
    expect(reader.resolveAnnotationLink).toHaveBeenCalledWith({
      id: '12R',
      page: 2,
    });

    fixture.view.setEphemeralState({ subpath: '#page=0&annotation=x' });
    expect(reader.resolveAnnotationLink).toHaveBeenCalledOnce();
  });

  it('acknowledges only a successfully resolved annotation link with its exact path and subpath', async () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);
    const subpath = '#page=2&annotation=12R';
    const resolved = vi.fn();
    const dispatchEvent = vi.spyOn(fixture.view.contentEl, 'dispatchEvent');
    fixture.view.contentEl.ownerDocument.body.append(fixture.view.contentEl);
    fixture.view.contentEl.ownerDocument.addEventListener(ANNOTATION_LINK_RESOLVED_EVENT, resolved);
    reader.resolveAnnotationLink.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await fixture.view.setState({ file: fixture.file.path, subpath }, { history: false });
    expect(resolved).not.toHaveBeenCalled();

    fixture.view.setEphemeralState({ subpath });
    await vi.waitFor(() => {
      expect(reader.resolveAnnotationLink).toHaveBeenCalledTimes(2);
      expect(dispatchEvent).toHaveBeenCalledOnce();
      expect(resolved).toHaveBeenCalledOnce();
    });
    const event = resolved.mock.calls[0]?.[0] as CustomEvent<unknown> | undefined;
    expect(event?.detail).toEqual({ path: fixture.file.path, subpath });
    fixture.view.contentEl.ownerDocument.removeEventListener(
      ANNOTATION_LINK_RESOLVED_EVENT,
      resolved,
    );
    fixture.view.contentEl.remove();
  });
  it('identifies the PDF document view and uses the current basename as its title', async () => {
    const fixture = viewFixture(controller().reader);

    expect(fixture.view.getViewType()).toBe(DOCUMENT_VIEW_TYPE);
    expect(fixture.view.getDisplayText()).toBe('Document');

    await fixture.view.setState({ file: fixture.file.path }, { history: false });

    expect(fixture.view.getDisplayText()).toBe('Guide');
  });

  it('opens through the controller after the FileView adopts the file', async () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);

    await fixture.view.setState({ file: fixture.file.path }, { history: false });

    expect(reader.open).toHaveBeenCalledWith(fixture.file, fixture.view.contentEl);
    expect(fixture.view.file).toBe(fixture.file);
  });

  it('is the single open-failure boundary with a notice, diagnostic log, and retry', async () => {
    const cause = new DocumentOpenError('Books/Guide.pdf', 'The PDF is damaged.');
    const reader = controller();
    reader.open.mockRejectedValueOnce(cause).mockResolvedValueOnce(undefined);
    const fixture = viewFixture(reader.reader);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      fixture.view.setState({ file: fixture.file.path }, { history: false }),
    ).resolves.toBeUndefined();

    expect(notice).toHaveBeenCalledWith('Could not open Guide.pdf. The PDF is damaged.', undefined);
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to open document', {
      path: 'Books/Guide.pdf',
      cause,
    });
    const retry = fixture.view.contentEl.querySelector<HTMLButtonElement>('[data-action="retry"]');
    expect(retry?.textContent).toBe('Retry');

    retry?.click();
    await vi.waitFor(() => {
      expect(reader.open).toHaveBeenCalledTimes(2);
    });
    expect(fixture.view.contentEl.querySelector('[data-action="retry"]')).toBeNull();
  });

  it('does not stack duplicate notices when retry repeats the same open failure', async () => {
    const cause = new DocumentOpenError('Books/Guide.pdf', 'The PDF is damaged.');
    const reader = controller();
    reader.open.mockRejectedValue(cause);
    const fixture = viewFixture(reader.reader);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await fixture.view.setState({ file: fixture.file.path }, { history: false });
    fixture.view.contentEl.querySelector<HTMLButtonElement>('[data-action="retry"]')?.click();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledTimes(2);
    });

    expect(notice).toHaveBeenCalledOnce();
    expect(fixture.view.contentEl.querySelectorAll('[data-reader-error="open"]')).toHaveLength(1);
  });

  it('keeps links usable when an older open finishes after the current one', async () => {
    const first = deferred<undefined>();
    const reader = controller();
    reader.open.mockImplementationOnce(() => first.promise);
    const { view, file } = viewFixture(reader.reader);
    const firstOpen = view.setState({ file: file.path }, { history: false });
    await vi.waitFor(() => {
      expect(reader.open).toHaveBeenCalledOnce();
    });

    await view.onLoadFile(file);
    first.resolve(undefined);
    await firstOpen;

    view.setEphemeralState({ subpath: '#page=2&annotation=12R' });
    expect(reader.resolveAnnotationLink).toHaveBeenCalledExactlyOnceWith({
      id: '12R',
      page: 2,
    });
  });

  it('silences a stale same-file rejection after a newer open wins', async () => {
    const first = deferred<undefined>();
    const second = deferred<undefined>();
    const reader = controller();
    reader.open
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const fixture = viewFixture(reader.reader);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const firstOpen = fixture.view.setState({ file: fixture.file.path }, { history: false });
    await vi.waitFor(() => {
      expect(reader.open).toHaveBeenCalledOnce();
    });
    const secondOpen = fixture.view.onLoadFile(fixture.file);
    await vi.waitFor(() => {
      expect(reader.open).toHaveBeenCalledTimes(2);
    });

    second.resolve(undefined);
    await secondOpen;
    first.reject(new DOMException('Superseded', 'AbortError'));
    await firstOpen;

    expect(notice).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(fixture.view.contentEl.querySelector('[data-action="retry"]')).toBeNull();
  });

  it('checkpoints only the PDF that just lost focus and stops observing on unload', () => {
    const checkpointReadingPosition = vi.fn();
    const { view, leaf } = viewFixture({ ...controller().reader, checkpointReadingPosition });
    const workspace = view.app.workspace;
    const note = workspace.getLeaf('tab');
    view.load();
    workspace.trigger('active-leaf-change', leaf);
    workspace.trigger('active-leaf-change', leaf);
    expect(checkpointReadingPosition).not.toHaveBeenCalled();
    workspace.trigger('active-leaf-change', note);
    workspace.trigger('active-leaf-change', note);
    workspace.trigger('active-leaf-change', null);
    expect(checkpointReadingPosition).toHaveBeenCalledOnce();
    workspace.trigger('active-leaf-change', leaf);
    workspace.trigger('active-leaf-change', null);
    expect(checkpointReadingPosition).toHaveBeenCalledTimes(2);
    workspace.trigger('active-leaf-change', leaf);
    view.unload();
    workspace.trigger('active-leaf-change', note);
    expect(checkpointReadingPosition).toHaveBeenCalledTimes(2);
  });

  it('recognizes a leaf already active when the PDF view is constructed', () => {
    const app = App.createConfigured__({ files: {} });
    const workspace = app.workspace.asOriginalType2__();
    const leaf = workspace.getLeaf('tab');
    const checkpointReadingPosition = vi.fn();
    vi.spyOn(workspace, 'getMostRecentLeaf').mockReturnValue(leaf);
    const view = new AbyssDocumentView(leaf, {
      createController: () => ({ ...controller().reader, checkpointReadingPosition }),
    });
    view.load();
    workspace.trigger('active-leaf-change', null);
    expect(checkpointReadingPosition).toHaveBeenCalledOnce();
    view.unload();
  });

  it('does not resume translation in the most recent PDF when a sidebar has focus', () => {
    const setTranslationActive = vi.fn();
    const { view, leaf } = viewFixture({ ...controller().reader, setTranslationActive });
    const workspace = view.app.workspace;
    vi.spyOn(workspace, 'getMostRecentLeaf').mockReturnValue(leaf);
    const active = vi.spyOn(workspace, 'getActiveViewOfType').mockReturnValue(null);
    const owner = view.contentEl.doc;
    view.load();
    vi.spyOn(owner, 'hidden', 'get').mockReturnValue(false);
    owner.dispatchEvent(new Event('visibilitychange'));
    expect(setTranslationActive).toHaveBeenLastCalledWith(false);
    active.mockReturnValue(view);
    owner.dispatchEvent(new Event('visibilitychange'));
    expect(setTranslationActive).toHaveBeenLastCalledWith(true);
    view.unload();
  });

  it('requests a reading position checkpoint only when moving to the background', () => {
    const checkpointReadingPosition = vi.fn();
    const { view } = viewFixture({ ...controller().reader, checkpointReadingPosition });
    const owner = view.contentEl.doc;
    view.load();
    const hidden = vi.spyOn(owner, 'hidden', 'get').mockReturnValue(false);
    owner.dispatchEvent(new Event('visibilitychange'));
    expect(checkpointReadingPosition).not.toHaveBeenCalled();
    hidden.mockReturnValue(true);
    owner.dispatchEvent(new Event('visibilitychange'));
    view.unload();
    owner.dispatchEvent(new Event('visibilitychange'));
    expect(checkpointReadingPosition).toHaveBeenCalledOnce();
  });

  it('waits for the last reading position on immediate reopen, without holding up other files', async () => {
    const closing = controller();
    const first = viewFixture(closing.reader);
    const opened = controller();
    const second = viewFixture(opened.reader);
    await first.view.onLoadFile(first.file);
    const gate = deferred<undefined>();
    closing.close.mockImplementationOnce(() => gate.promise);
    const close = first.view.onUnloadFile(first.file);
    const reopen = second.view.onLoadFile(first.file);
    const unrelated = viewFixture(controller().reader, 'Other.pdf');
    await unrelated.view.onLoadFile(unrelated.file);
    expect(opened.open).not.toHaveBeenCalled();
    gate.resolve(undefined);
    await Promise.all([close, reopen]);
    expect(opened.open).toHaveBeenCalledOnce();
  });

  it('closes the controller before delegating file unload', async () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);
    await fixture.view.setState({ file: fixture.file.path }, { history: false });

    await fixture.view.onUnloadFile(fixture.file);

    expect(reader.close).toHaveBeenCalledOnce();
  });

  it('keeps the file loaded when controller close rejects', async () => {
    const reader = controller();
    const cause = new DOMException('Pending annotation creation.', 'InvalidStateError');
    reader.close.mockRejectedValueOnce(cause);
    const fixture = viewFixture(reader.reader);
    await fixture.view.setState({ file: fixture.file.path }, { history: false });
    const unload = vi.spyOn(MockFileView.prototype, 'onUnloadFile');

    await expect(fixture.view.onUnloadFile(fixture.file)).rejects.toBe(cause);

    expect(unload.mock.calls).toHaveLength(0);
    expect(fixture.view.file).toBe(fixture.file);
  });

  it('forwards outline and document-search commands to its reader controller', () => {
    const reader = controller();
    const fixture = viewFixture(reader.reader);

    fixture.view.showOutline();
    fixture.view.searchDocument();
    fixture.view.refreshReadingSettings();

    expect(reader.showOutline).toHaveBeenCalledOnce();
    expect(reader.searchDocument).toHaveBeenCalledOnce();
    expect(reader.refreshReadingSettings).toHaveBeenCalledOnce();
  });

  it('registers view-local Mod+F through the Obsidian scope', () => {
    const reader = controller();
    const register = vi.spyOn(Scope.prototype, 'register');

    viewFixture(reader.reader);

    expect(register).toHaveBeenCalledWith(['Mod'], 'f', expect.any(Function));
    const callback = register.mock.calls[0]?.[2];
    if (callback === undefined) throw new Error('Expected the scoped search callback.');
    expect(callback(new KeyboardEvent('keydown'), {} as never)).toBe(false);
    expect(reader.searchDocument).toHaveBeenCalledOnce();
  });

  it('registers view-local Mod+S and leaves Notice ownership to the shared controller boundary', async () => {
    const reader = controller();
    const cause = new Error('vault rejected write');
    reader.saveDocument.mockRejectedValue(cause);
    const register = vi.spyOn(Scope.prototype, 'register');
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = viewFixture(reader.reader);

    const callback = register.mock.calls.find(([, key]) => key === 's')?.[2];
    if (callback === undefined) throw new Error('Expected the scoped save callback.');
    expect(callback(new KeyboardEvent('keydown'), {} as never)).toBe(false);
    await vi.waitFor(() => {
      expect(reader.saveDocument).toHaveBeenCalledOnce();
    });

    expect(notice).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[abyss-documents] Failed to save PDF annotations', {
      path: null,
      cause,
    });
    expect(fixture.view.contentEl.querySelector('[data-autosave]')).toBeNull();
  });

  it('contains an unexpected rejection at the view-local save callback', async () => {
    const reader = controller();
    const cause = new Error('unexpected boundary rejection');
    const register = vi.spyOn(Scope.prototype, 'register');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = viewFixture(reader.reader);
    Object.assign(fixture.view, {
      saveAtBoundary: vi.fn(async () => Promise.reject(cause)),
    });
    const callback = register.mock.calls.find(([, key]) => key === 's')?.[2];
    if (callback === undefined) throw new Error('Expected the scoped save callback.');

    callback(new KeyboardEvent('keydown'), {} as never);

    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith(
        '[abyss-documents] Failed to contain document save boundary',
        {
          cause,
        },
      );
    });
  });

  it('ignores unrelated clicks and presents a safe reason for a non-error failure', async () => {
    const reader = controller();
    reader.open.mockRejectedValueOnce('worker disappeared');
    const fixture = viewFixture(reader.reader);
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    fixture.view.contentEl.click();
    await fixture.view.setState({ file: fixture.file.path }, { history: false });

    expect(reader.open).toHaveBeenCalledOnce();
    expect(notice).toHaveBeenCalledWith('Could not open Guide.pdf. Unknown failure.', undefined);
    expect(log).toHaveBeenCalledOnce();
  });
});

it('lets Obsidian handle Mod+S when the active document cannot save', () => {
  const reader = controller();
  const register = vi.spyOn(Scope.prototype, 'register');
  viewFixture({ ...reader.reader, canSaveDocument: () => false });
  const callback = register.mock.calls.find(([, key]) => key === 's')?.[2];
  if (callback === undefined) throw new Error('Expected the save callback.');
  expect(callback(new KeyboardEvent('keydown'), {} as never)).toBe(true);
  expect(reader.saveDocument).not.toHaveBeenCalled();
});

it('contains a failed link lookup and does not acknowledge the broken link', async () => {
  const reader = controller();
  const fixture = viewFixture(reader.reader);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const dispatch = vi.spyOn(fixture.view.contentEl, 'dispatchEvent');
  reader.resolveAnnotationLink.mockRejectedValueOnce(new Error('Read failed'));
  await fixture.view.setState(
    { file: fixture.file.path, subpath: '#page=2&annotation=12R' },
    { history: false },
  );
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('annotation link'),
    expect.objectContaining({ path: fixture.file.path }),
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it('focuses an active document on load and tab return without stealing an input or a background leaf', async () => {
  const reader = controller();
  const { view, file, leaf } = viewFixture(reader.reader);
  const workspace = view.app.workspace;
  const other = workspace.getLeaf('tab');
  const active = vi.spyOn(workspace, 'getMostRecentLeaf').mockReturnValue(leaf);
  document.body.append(view.contentEl);
  const input = document.body.createEl('input');
  const viewport = view.contentEl.createDiv({
    attr: { 'data-document-viewport': '', tabindex: '-1' },
  });
  view.load();
  try {
    await view.onLoadFile(file);
    expect(document.activeElement).toBe(viewport);
    input.focus();
    await view.onLoadFile(file);
    expect(document.activeElement).toBe(input);
    input.blur();
    active.mockReturnValue(other);
    await view.onLoadFile(file);
    expect(document.activeElement).toBe(document.body);
    workspace.trigger('active-leaf-change', other);
    active.mockReturnValue(leaf);
    workspace.trigger('active-leaf-change', leaf);
    expect(document.activeElement).toBe(viewport);
  } finally {
    view.unload();
    view.contentEl.remove();
    input.remove();
  }
});

it('labels position-only saves and routes them to the same action as Mod+S', async () => {
  const controls = controller();
  const entries = captureMenuItems();
  vi.spyOn(MockFileView.prototype, 'onPaneMenu').mockImplementation(() => undefined);
  const { view, file } = viewFixture(
    {
      ...controls.reader,
      canSaveDocument: () => true,
      savesPositionOnly: () => true,
      supportsTab: () => false,
    },
    'Books/Pages.cbz',
  );
  view.load();
  await view.setState({ file: file.path }, { history: false });
  view.onPaneMenu(new Menu(), 'more-options');
  expect(entries.map((entry) => entry.title)).toEqual(['Save reading position']);
  entries[0]?.click();
  expect(controls.saveDocument).toHaveBeenCalledOnce();
  view.unload();
});

describe('in-reader conversion', () => {
  function control<T extends HTMLElement>(parent: HTMLElement, selector: string): T {
    const found = parent.querySelector<T>(selector);
    if (found === null) throw new Error(`Missing ${selector}`);
    return found;
  }
  async function conversion() {
    const source = 'Books/Source.cbr';
    const target = 'Books/Source.cbz';
    const controls = controller();
    const { view, leaf, file } = viewFixture(controls.reader, source);
    const copy = await view.app.vault.create(target, '');
    const trashOriginal = vi.fn(async (_signal: AbortSignal) => {});
    const run = vi.fn<DocumentImportOffer['run']>(async () => ({ file: copy, trashOriginal }));
    const notice = vi.spyOn(Notice.prototype, 'constructor__');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    controls.open.mockRejectedValueOnce(
      new DocumentImportOffer(
        source,
        target,
        { title: 'Convert this archive', description: 'Read the new copy.' },
        run,
      ),
    );
    Object.assign(leaf, { view });
    const active = vi.spyOn(view.app.workspace, 'getActiveViewOfType').mockReturnValue(view);
    const open = vi.spyOn(leaf, 'openFile').mockImplementation(async (next) => {
      await view.setState({ file: next.path }, { history: false });
    });
    view.load();
    await view.setState({ file: file.path }, { history: false });
    const panel = control<HTMLElement>(view.contentEl, '[data-reader-import]');
    const choice = control<HTMLSelectElement>(panel, 'select[aria-label="Original file"]');
    const select = (value: string): void => {
      choice.value = value;
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const convert = control<HTMLButtonElement>(panel, '[data-action="convert"]');
    const cancel = control<HTMLButtonElement>(panel, '[data-action="cancel"]');
    return {
      active,
      notice,
      log,
      open,
      run,
      trashOriginal,
      copy,
      view,
      file,
      panel,
      choice,
      select,
      convert,
      cancel,
      controls,
    };
  }

  it('offers only conversion actions without an error, keeps by default and opens once', async () => {
    const f = await conversion();
    expect(f.notice).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
    expect(f.panel.querySelector('h3')?.textContent).toBe('Convert this archive');
    expect(f.panel.textContent).toContain('Read the new copy.');
    expect(f.panel.textContent).not.toContain('Books/');
    expect(f.panel.textContent).not.toContain('local trash');
    expect(f.convert.title).toContain('Books/Source.cbz');
    expect(f.convert.getAttribute('aria-description')).toContain('Books/Source.cbz');
    expect(f.convert.textContent).toBe('Convert');
    expect(f.convert.classList.contains('mod-cta')).toBe(true);
    expect(f.panel.querySelectorAll('button:not([hidden])')).toHaveLength(1);
    expect(Array.from(f.choice.options, (option) => option.text)).toEqual([
      'Keep original',
      'Replace original',
    ]);
    expect(f.choice.value).toBe('keep');
    expect(f.cancel.hidden).toBe(true);
    f.convert.click();
    f.convert.click();
    expect(f.convert.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(f.view.file).toBe(f.copy);
    });
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.trashOriginal).not.toHaveBeenCalled();
    f.view.unload();
  });
  it('shows which original will go to local trash only while replacement is selected', async () => {
    const f = await conversion();
    f.select('replace');
    expect(f.panel.textContent).toMatch(/Source.cbr.*local trash.*after.*opens/);
    expect(f.panel.textContent).not.toContain('Books/');
    expect(f.convert.getAttribute('aria-description')).toContain('Source.cbr');
    f.select('keep');
    expect(f.panel.textContent).not.toContain('local trash');
    expect(f.convert.getAttribute('aria-description')).not.toContain('Source.cbr');
    expect(f.run).not.toHaveBeenCalled();
    f.view.unload();
  });

  it('shows real byte progress only during conversion, with immediate and indeterminate stages', async () => {
    const f = await conversion();
    const converted = deferred<Awaited<ReturnType<DocumentImportOffer['run']>>>();
    const opening = deferred<void>();
    f.run.mockReturnValueOnce(converted.promise);
    f.open.mockReturnValueOnce(opening.promise);
    const progress = control<HTMLProgressElement>(f.panel, 'progress');
    const status = control<HTMLElement>(f.panel, '[role=status]');
    expect(progress.hidden).toBe(true);
    f.convert.click();
    expect(f.cancel.hidden).toBe(false);
    expect(f.cancel.textContent).toBe('Cancel');
    expect(f.choice.disabled).toBe(true);
    expect(status.textContent).toMatch(/Reading/);
    expect(progress.hidden).toBe(false);
    expect(progress.getAttribute('aria-label')).toBeTruthy();
    expect(progress.hasAttribute('value')).toBe(false);
    const report = f.run.mock.calls[0]?.[2];
    report?.({ stage: 'converting', processed: 145, total: 500 });
    expect(status.textContent).toMatch(/Converting.*29%/);
    expect(progress.position).toBeCloseTo(0.29);
    report?.({ stage: 'verifying' });
    expect(progress.hasAttribute('value')).toBe(false);
    expect(status.textContent).toMatch(/Verifying/);
    report?.({ stage: 'saving' });
    expect(progress.hasAttribute('value')).toBe(false);
    expect(status.textContent).toMatch(/Saving/);
    converted.resolve({ file: f.copy, trashOriginal: f.trashOriginal });
    await vi.waitFor(() => {
      expect(status.textContent).toMatch(/Opening/);
    });
    report?.({ stage: 'converting', processed: 125, total: 250 });
    expect(status.textContent).toMatch(/Opening/);
    expect(progress.hasAttribute('value')).toBe(false);
    opening.reject(new Error('Cannot open'));
    await vi.waitFor(() => {
      expect(progress.hidden).toBe(true);
    });
    expect(f.cancel.hidden).toBe(true);
    expect(status.textContent).toContain('Cannot open');
    f.view.unload();
  });

  it('moves keyboard focus to Cancel and restores the safe selector after failure', async () => {
    const f = await conversion();
    document.body.append(f.view.contentEl);
    try {
      f.run.mockRejectedValueOnce(new Error('Read failed'));
      f.select('replace');
      f.convert.focus();
      f.convert.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
      f.convert.click();
      expect(document.activeElement).toBe(f.cancel);
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(f.choice);
      });
      expect(f.choice.value).toBe('keep');
    } finally {
      f.view.unload();
      f.view.contentEl.remove();
    }
  });

  it('ignores stale worker progress after Escape, through a fresh attempt and unload', async () => {
    const f = await conversion();
    const first = deferred<never>();
    const second = deferred<never>();
    f.run.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    f.select('replace');
    f.convert.click();
    const stale = f.run.mock.calls[0]?.[2];
    f.cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(f.run.mock.calls[0]?.[0].aborted).toBe(true);
    stale?.({ stage: 'saving' });
    expect(f.panel.textContent).not.toContain('Saving');
    first.reject(new Error('aborted'));
    await vi.waitFor(() => {
      expect(f.panel.textContent).toContain('cancelled');
    });
    expect(f.panel.textContent).not.toContain(f.file.path);
    expect(f.panel.querySelector('[role=status]')?.textContent).toBe(
      'Conversion cancelled. Original kept.',
    );
    expect(f.choice.value).toBe('keep');
    f.convert.click();
    stale?.({ stage: 'saving' });
    expect(f.panel.textContent).toContain('Reading');
    f.view.unload();
    f.run.mock.calls[1]?.[2]?.({ stage: 'saving' });
    expect(f.panel.textContent).not.toContain('Saving');
    second.reject(new Error('aborted'));
    expect(f.open).not.toHaveBeenCalled();
    expect(f.trashOriginal).not.toHaveBeenCalled();
  });

  it.each(['ready', 'failed', 'switched', 'unloaded'])(
    'carries the opening status through a replacement view mount until %s',
    async (outcome) => {
      const f = await conversion();
      const leaf = f.view.leaf;
      const mounted = deferred<undefined>();
      const mounting = deferred<AbyssDocumentView>();
      f.open.mockImplementationOnce(async (next) => {
        await f.view.onUnloadFile(f.file);
        f.view.unload();
        const view = new AbyssDocumentView(leaf, { createController: () => f.controls.reader });
        Object.assign(leaf, { view });
        f.active.mockReturnValue(view);
        view.load();
        document.body.append(view.contentEl);
        f.controls.open.mockImplementationOnce(async () => {
          mounting.resolve(view);
          return mounted.promise;
        });
        await view.setState({ file: next.path }, { history: false });
      });
      f.select('replace');
      f.convert.click();
      const replacement = await mounting.promise;
      try {
        expect(f.view.contentEl.contains(f.panel)).toBe(false);
        const status = replacement.contentEl.querySelector('[role=status]');
        expect(status?.textContent ?? '').toMatch(/Opening/);
        expect(status?.isConnected).toBe(true);
        expect(f.trashOriginal).not.toHaveBeenCalled();
        if (outcome === 'switched') replacement.app.workspace.trigger('active-leaf-change', null);
        if (outcome === 'unloaded') await replacement.onUnloadFile(f.copy);
        if (outcome === 'switched' || outcome === 'unloaded')
          expect(status?.isConnected).toBe(false);
        if (outcome === 'failed') mounted.reject(new Error('Cannot open this copy'));
        else mounted.resolve(undefined);
        await vi.waitFor(() => {
          expect(f.convert.disabled).toBe(false);
        });
        expect(status?.isConnected).toBe(false);
        expect(f.trashOriginal).toHaveBeenCalledTimes(outcome === 'ready' ? 1 : 0);
        if (outcome === 'failed')
          expect(replacement.contentEl.textContent).toContain('Cannot open this copy');
      } finally {
        mounted.resolve(undefined);
        replacement.unload();
        replacement.contentEl.remove();
      }
    },
  );

  it('moves an explicitly selected source to trash only after the new view mounts', async () => {
    const f = await conversion();
    const mount = deferred<void>();
    f.controls.open.mockReturnValueOnce(mount.promise.then(() => undefined));
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.open).toHaveBeenCalledExactlyOnceWith(f.copy);
    });
    expect(f.trashOriginal).not.toHaveBeenCalled();
    mount.resolve();
    await vi.waitFor(() => {
      expect(f.trashOriginal).toHaveBeenCalledOnce();
    });
    expect(f.notice).not.toHaveBeenCalled();
    f.view.unload();
  });
  it.each(['cancel', 'close'])('aborts on %s and ignores a late worker result', async (action) => {
    const f = await conversion();
    f.select('replace');
    f.convert.click();
    if (action === 'cancel') f.cancel.click();
    else await f.view.onUnloadFile(f.file);
    await Promise.resolve();
    expect(f.run.mock.calls[0]?.[0].aborted).toBe(true);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.trashOriginal).not.toHaveBeenCalled();
    f.view.unload();
  });
  it('keeps the original and reports a saved copy on failed open', async () => {
    const f = await conversion();
    f.open.mockRejectedValueOnce(new Error('Unavailable'));
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.log).toHaveBeenCalledOnce();
    });
    expect(f.trashOriginal).not.toHaveBeenCalled();
    expect(f.panel.textContent).toMatch(/Source.cbz.*Source.cbr/);
    f.view.unload();
  });

  it('keeps a failed mount actionable with one in-reader message and no trash or toast', async () => {
    const f = await conversion();
    f.controls.open.mockRejectedValueOnce(new Error('Cannot mount'));
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.log).toHaveBeenCalledOnce();
    });
    expect(f.trashOriginal).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
    expect(f.view.contentEl.querySelector('[data-reader-error]')?.textContent).toMatch(
      /Source.cbz.*Source.cbr.*Cannot mount/,
    );
    f.view.unload();
  });
  it('reports a failed local trash exactly once without an automatic retry', async () => {
    const f = await conversion();
    f.trashOriginal.mockRejectedValueOnce(new Error('Read only'));
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.log).toHaveBeenCalledOnce();
    });
    expect(f.trashOriginal).toHaveBeenCalledOnce();
    expect(f.notice).toHaveBeenCalledOnce();
    expect(f.notice.mock.calls[0]?.[0]).toMatch(/Source.cbz.*Source.cbr.*trash/);
    f.view.unload();
  });
  it('cancels the final verification if navigation unloads the mounted copy', async () => {
    const f = await conversion();
    const checking = deferred<void>();
    f.trashOriginal.mockReturnValueOnce(checking.promise);
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.trashOriginal).toHaveBeenCalledOnce();
    });
    await f.view.onUnloadFile(f.copy);
    expect(f.trashOriginal.mock.calls[0]?.[0].aborted).toBe(true);
    checking.resolve();
    f.view.unload();
  });
  it('never trashes on a silent failed open or a different active document', async () => {
    const f = await conversion();
    f.open.mockResolvedValueOnce(undefined);
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.log).toHaveBeenCalledOnce();
    });
    expect(f.trashOriginal).not.toHaveBeenCalled();
    expect(f.panel.textContent).toContain('did not open');
    f.view.unload();
  });
  it('stops work on active leaf change, clears consent and reports a pre-creation failure inline', async () => {
    const f = await conversion();
    f.view.app.workspace.trigger('active-leaf-change', f.view.leaf);
    f.run.mockRejectedValueOnce(new Error('Insufficient space'));
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.convert.disabled).toBe(false);
    });
    expect(f.choice.value).toBe('keep');
    expect(f.choice.disabled).toBe(false);
    expect(f.panel.textContent).not.toContain('local trash');
    expect(f.panel.textContent).toContain('Insufficient space');
    expect(f.notice).not.toHaveBeenCalled();
    f.run.mockRejectedValueOnce(new Error('stale'));
    f.convert.click();
    f.view.app.workspace.trigger('active-leaf-change', null);
    await vi.waitFor(() => {
      expect(f.panel.textContent).toContain('cancelled');
    });
    expect(f.open).not.toHaveBeenCalled();
    f.view.unload();
  });
  it('suppresses unavailable actions and lets the user dismiss conversion before it starts', async () => {
    const f = await conversion();
    vi.spyOn(MockFileView.prototype, 'onPaneMenu').mockImplementation(() => undefined);
    const entries = captureMenuItems();
    f.view.onPaneMenu(new Menu(), 'more-options');
    expect(entries).toEqual([]);
    const detach = vi.spyOn(f.view.leaf, 'detach').mockImplementation(() => {});
    f.choice.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(detach).toHaveBeenCalledOnce();
    expect(f.run).not.toHaveBeenCalled();
    f.view.unload();
  });

  it.each(['active', 'switched', 'inactive'])(
    'requires an uninterrupted active leaf through replacement when %s',
    async (mode) => {
      const f = await conversion();
      const leaf = f.view.leaf;
      const workspace = f.view.app.workspace;
      const opened = deferred<AbyssDocumentView>();
      f.open.mockImplementationOnce(async (next) => {
        await f.view.onUnloadFile(f.file);
        f.view.unload();
        f.active.mockReturnValue(null);
        if (mode === 'switched') workspace.trigger('active-leaf-change', null);
        const replacement = new AbyssDocumentView(leaf, {
          createController: () => f.controls.reader,
        });
        Object.assign(leaf, { view: replacement });
        replacement.load();
        await replacement.setState({ file: next.path }, { history: false });
        if (mode !== 'inactive') f.active.mockReturnValue(replacement);
        if (mode === 'switched') workspace.trigger('active-leaf-change', leaf);
        opened.resolve(replacement);
      });
      f.select('replace');
      f.convert.click();
      const replacement = await opened.promise;
      await vi.waitFor(() => {
        expect(f.convert.disabled).toBe(false);
      });
      expect(f.trashOriginal).toHaveBeenCalledTimes(mode === 'active' ? 1 : 0);
      if (mode === 'switched') expect(f.run.mock.calls[0]?.[0].aborted).toBe(true);
      if (mode === 'active') {
        workspace.trigger('active-leaf-change', null);
        expect(f.trashOriginal.mock.calls[0]?.[0].aborted).toBe(false);
      }
      replacement.unload();
    },
  );

  it('keeps a failed mount actionable after switching tabs during open', async () => {
    const f = await conversion();
    const workspace = f.view.app.workspace;
    workspace.trigger('active-leaf-change', f.view.leaf);
    const mounting = deferred<undefined>();
    f.controls.open.mockReturnValueOnce(mounting.promise);
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.controls.open).toHaveBeenCalledTimes(2);
    });
    workspace.trigger('active-leaf-change', null);
    mounting.reject(new Error('Cannot mount in background'));
    await vi.waitFor(() => {
      expect(f.convert.disabled).toBe(false);
    });
    workspace.trigger('active-leaf-change', f.view.leaf);
    expect(f.notice).not.toHaveBeenCalled();
    const failure = control<HTMLElement>(f.view.contentEl, '[data-reader-error]');
    expect(failure.textContent).toMatch(/Source.cbz.*Source.cbr.*Cannot mount in background/);
    control<HTMLButtonElement>(failure, '[data-action=retry]').click();
    await vi.waitFor(() => {
      expect(f.controls.open).toHaveBeenCalledTimes(3);
    });
    expect(f.trashOriginal).not.toHaveBeenCalled();
    f.view.unload();
  });

  it('cancels work on switching leaves while a verified copy is awaiting the final checks', async () => {
    const f = await conversion();
    const checking = deferred<void>();
    f.trashOriginal.mockReturnValueOnce(checking.promise);
    f.select('replace');
    f.convert.click();
    await vi.waitFor(() => {
      expect(f.trashOriginal).toHaveBeenCalledOnce();
    });
    f.view.app.workspace.trigger('active-leaf-change', null);
    expect(f.trashOriginal.mock.calls[0]?.[0].aborted).toBe(true);
    checking.resolve();
    f.view.unload();
  });
});

it('resolves PDF annotation subpaths and book mark IDs without accepting stale passage state', async () => {
  const reader = controller();
  const { view, file } = viewFixture(reader.reader);
  await view.setState({ file: file.path }, { history: false });
  const passage = {
    section: 1,
    source: '2',
    exact: 'EAST',
    prefix: '',
    suffix: '',
    start: 2,
    end: 6,
    kind: 'annotation',
    heading: '',
    version: 'v2',
  };
  const state = {
    hybridSearchPath: file.path,
    hybridSearchPassage: passage,
    subpath: '#page=2&annotation=10R',
  };
  view.setEphemeralState({ ...state, hybridSearchPath: 'Other.pdf' });
  view.setEphemeralState({ ...state, hybridSearchPassage: { ...passage, start: -1 } });
  expect(reader.resolveAnnotationLink).not.toHaveBeenCalled();
  view.setEphemeralState(state);
  expect(reader.resolveAnnotationLink).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: '10R', page: 2 }),
  );
  view.setEphemeralState({ ...state, hybridSearchPassage: { ...passage, annotation: '7R' } });
  expect(reader.resolveAnnotationLink).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: '7R', page: 2 }),
  );
});
