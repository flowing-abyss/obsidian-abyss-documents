import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import { describe, expect, it, vi } from 'vitest';
import { AutosaveScheduler } from '../../autosave-scheduler.js';
import { asAnnotationId, type DocumentAnnotation } from '../../document-core/annotations.js';
import type { AnnotationEditorPopoverRequest } from '../../reader/annotation-editor-popover.js';
import { AnnotationInteractionController } from '../../reader/annotation-interaction-controller.js';
import { ReaderShell } from '../../reader/reader-shell.js';
import { PdfAnnotationEditor, type PdfAnnotationInteraction } from './pdf-annotation-editor.js';
import { PdfCommentBridge, type PdfCommentEditor } from './pdf-comment-bridge.js';
import type { PdfTextSelection } from './pdf-selection-observer.js';

const palette = [
  { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
  { color: '#5fb236', meaning: 'Definition', name: 'Green' },
] as const;

function textSelection(token: string): PdfTextSelection {
  return {
    clientRect: { bottom: 40, height: 20, left: 10, right: 110, top: 20, width: 100 },
    clientRects: [{ bottom: 40, height: 20, left: 10, right: 110, top: 20, width: 100 }],
    input: 'pointer',
    pageIndex: 0,
    text: 'Selected text',
    token,
  };
}

function nativeAnnotation(comment = '', id = 'created-native'): DocumentAnnotation {
  const available = { available: true } as const;
  return {
    anchor: {
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'point', point: { x: 10, y: 20 } },
      kind: 'fixed-page',
      pageIndex: 0,
    },
    author: '',
    capabilities: {
      color: available,
      comment: available,
      conversions: { highlight: available, underline: available },
      deletion: available,
      geometry: available,
      metadata: available,
    },
    color: '#ffd400',
    comment,
    createdAt: null,
    identity: { id: asAnnotationId(id), kind: 'stable' },
    links: [],
    modifiedAt: null,
    selectedText: 'Selected text',
    tags: [],
    type: 'highlight',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class IntegrationEventBus {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  on(name: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(name) ?? new Set<(event: unknown) => void>();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  off(name: string, listener: (event: unknown) => void): void {
    this.listeners.get(name)?.delete(listener);
  }

  dispatch(name: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
  }
}

function oneShotFixture(options: { readonly deferNeutralMode?: boolean } = {}) {
  const eventBus = new IntegrationEventBus();
  const selectionListeners = new Set<(selection: PdfTextSelection | null) => void>();
  let materialized: DocumentAnnotation | null = null;
  let materializedCount = 0;
  let selectionLive = true;
  let viewHidden = false;
  const annotationStorage = {
    onAnnotationEditor: null as ((type: number | null) => void) | null,
    onResetModified: null as (() => void) | null,
    onSetModified: null as (() => void) | null,
  };
  const viewer = { currentMode: 0, annotationEditorMode: 0 };
  Object.defineProperty(viewer, 'annotationEditorMode', {
    configurable: true,
    get: () => viewer.currentMode,
    set: (request: { readonly mode: number }) => {
      viewer.currentMode = request.mode;
      if (options.deferNeutralMode === true && request.mode === 0) return;
      queueMicrotask(() => {
        eventBus.dispatch('annotationeditormodechanged', { mode: request.mode, source: viewer });
      });
    },
  });
  const manager = {
    addCommands: vi.fn(),
    commentSelection: vi.fn(),
    delete: vi.fn(),
    disableUserSelect: vi.fn(),
    endCurrentEditing: vi.fn(),
    firstSelectedEditor: undefined,
    hasSelection: false,
    getEditor: vi.fn(),
    getLayer: vi.fn(),
    highlightSelection: vi.fn(() => {
      if (!selectionLive) return;
      const capturedBeforeNavigation = !viewHidden;
      selectionLive = false;
      viewer.annotationEditorMode = { mode: 9 } as never;
      queueMicrotask(() => {
        if (!capturedBeforeNavigation) return;
        materializedCount += 1;
        materialized = nativeAnnotation(
          '',
          materializedCount === 1 ? 'created-native' : `created-native-${materializedCount}`,
        );
        annotationStorage.onAnnotationEditor?.(9);
        annotationStorage.onSetModified?.();
      });
    }),
    redo: vi.fn(),
    unselectAll: vi.fn(),
    undo: vi.fn(),
    updateParams: vi.fn(),
  };
  const transactionOrder: string[] = [];
  const interaction = new PdfAnnotationEditor({
    annotationRoot: createDiv(),
    annotationEditorParamsType: {
      FREETEXT_COLOR: 12,
      FREETEXT_OPACITY: 13,
      FREETEXT_SIZE: 11,
      HIGHLIGHT_COLOR: 31,
      HIGHLIGHT_FREE: 33,
      HIGHLIGHT_THICKNESS: 32,
      INK_COLOR: 21,
      INK_OPACITY: 23,
      INK_THICKNESS: 22,
    },
    annotationEditorType: { DISABLE: -1, FREETEXT: 3, HIGHLIGHT: 9, INK: 15, NONE: 0 },
    commentBridge: {
      beginPersistence: () => undefined,
      deleteAnnotations: () => {
        if (materialized === null) return false;
        transactionOrder.push('native-rollback');
        materialized = null;
        return true;
      },
      endPersistence: () => undefined,
      focusAnnotation: async () => true,
      nativeEditorIds: () =>
        materialized?.identity.kind === 'stable'
          ? new Set([`runtime-${String(materialized.identity.id)}`])
          : new Set<string>(),
      normalizeCreatedAnnotation: () => nativeAnnotation(),
      normalizeSelectionHighlight: () => materialized,
      onAnnotationFocus: () => () => undefined,
      reserveNextDialog: () => ({
        closed: Promise.resolve('external'),
        opened: Promise.resolve(nativeAnnotation()),
      }),
      updateAnnotations: () => true,
    },
    eventBus,
    pdf: { annotationStorage } as unknown as PDFDocumentProxy,
    selectionObserver: {
      invalidate: vi.fn(),
      onSelection(listener: (selection: PdfTextSelection | null) => void) {
        selectionListeners.add(listener);
        return () => selectionListeners.delete(listener);
      },
      validate: () => (selectionLive ? 'current' : 'stale'),
    },
    viewer,
  });
  eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
  const opened: AnnotationEditorPopoverRequest[] = [];
  const closeAnnotationEditor = vi.fn(() => true);
  const committed: Array<{
    readonly annotation: DocumentAnnotation;
    readonly color: string;
    readonly token: string;
  }> = [];
  const discarded: string[] = [];
  const failed: unknown[] = [];
  const started: string[] = [];
  const controller = new AnnotationInteractionController(
    interaction,
    {
      closeAnnotationEditor,
      flushAnnotationEditor: async () => true,
      openAnnotationEditor(request) {
        opened.push(request);
        return true;
      },
      setQuickHighlightState: vi.fn(),
    },
    palette,
    {
      onFailure: (_action, cause) => failed.push(cause),
      onSelectionCreateCommit: (creation, annotation) =>
        committed.push({
          annotation,
          color: creation.color,
          token: creation.selection.token,
        }),
      onSelectionCreateDiscard: (creation) => {
        transactionOrder.push('projection-discard');
        discarded.push(creation.selection.token);
      },
      onSelectionCreateStart: (creation) => {
        transactionOrder.push('projection-start');
        started.push(creation.selection.token);
      },
    },
  );
  return {
    closeAnnotationEditor,
    committed,
    controller,
    discarded,
    dispatchMode(mode: number) {
      eventBus.dispatch('annotationeditormodechanged', { mode, source: viewer });
    },
    emitSelection(selection: PdfTextSelection | null) {
      selectionLive = selection !== null;
      if (selection !== null) materialized = null;
      for (const listener of selectionListeners) listener(selection);
    },
    failed,
    hideViewAndInvalidateSelection() {
      viewHidden = true;
      selectionLive = false;
    },
    manager,
    opened,
    interaction,
    started,
    transactionOrder,
  };
}

describe('PDF annotation interaction integration', () => {
  it('keeps a committed selection editor through unowned native popup teardown', async () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const bridge = new PdfCommentBridge(shell.documentHost);
    let emitSelection: ((selection: PdfTextSelection | null) => void) | null = null;
    const interaction: PdfAnnotationInteraction = {
      abortInteraction: async () => undefined,
      commitSelection: async () => nativeAnnotation('Neutral comment'),
      deleteAnnotations: () => true,
      focusAnnotation: async () => 'cancelled',
      onAnnotationFocus: (listener) => bridge.onAnnotationFocus(listener),
      onColor: () => () => undefined,
      onMode(listener) {
        listener('neutral');
        return () => undefined;
      },
      onSelection(listener) {
        emitSelection = listener;
        return () => {
          emitSelection = null;
        };
      },
      releaseSelection: () => true,
      retainSelection: () => true,
      setQuickHighlight: async () => undefined,
      updateAnnotations: () => true,
    };
    const controller = new AnnotationInteractionController(interaction, shell, palette);
    const publishSelection = (selection: PdfTextSelection | null): void => {
      if (emitSelection === null) throw new Error('Expected the selection subscription.');
      emitSelection(selection);
    };
    try {
      publishSelection(textSelection('committed-popup-owner'));
      const popover = host.querySelector<HTMLElement>('[data-annotation-editor-popover]');
      const input = popover?.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
      if (popover === null || input === undefined || input === null)
        throw new Error('Expected the unified selection editor.');
      input.value = 'Neutral comment';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() => {
        expect(popover.querySelector('[data-action="delete-annotation"]')).not.toBeNull();
      });

      // PDF.js calls this before selecting a native editor, including after its
      // NONE transition already released the bridge's previous popup owner.
      bridge.destroyPopup();
      publishSelection(null);

      expect(host.querySelector('[data-annotation-editor-popover]')).toBe(popover);
      expect(popover.isConnected).toBe(true);
      expect(popover.hidden).toBe(false);
      expect(input.value).toBe('Neutral comment');
      expect(popover.querySelector('[data-action="delete-annotation"]')).not.toBeNull();

      document.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
      );
      expect(popover.hidden).toBe(true);
    } finally {
      controller.destroy();
      bridge.dispose();
      shell.destroy();
      host.remove();
    }
  });

  it('closes genuinely published imported details when their bridge popup is destroyed', async () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const bridge = new PdfCommentBridge(shell.documentHost);
    const interaction: PdfAnnotationInteraction = {
      commitSelection: async () => 'dismissed',
      deleteAnnotations: () => false,
      focusAnnotation: async () => 'cancelled',
      onAnnotationFocus: (listener) => bridge.onAnnotationFocus(listener),
      onColor: () => () => undefined,
      onMode(listener) {
        listener('neutral');
        return () => undefined;
      },
      onSelection: () => () => undefined,
      setQuickHighlight: async () => undefined,
      updateAnnotations: () => false,
    };
    const controller = new AnnotationInteractionController(interaction, shell, palette);
    const node = shell.documentHost
      .createDiv({ cls: 'annotationLayer' })
      .createDiv({ cls: 'textAnnotation' });
    node.dataset['annotationId'] = 'imported-details';
    node.dataset['comment'] = 'Imported comment';
    vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 20, y: 30, width: 40, height: 50 }),
    );
    try {
      bridge.focusFromPointer(node);
      const popover = host.querySelector<HTMLElement>('[data-annotation-editor-popover]');
      if (popover === null) throw new Error('Expected the imported annotation details.');
      expect(popover.hidden).toBe(false);
      expect(popover.getAttribute('aria-label')).toBe('Annotation details');

      bridge.destroyPopup();

      expect(popover.hidden).toBe(true);
    } finally {
      controller.destroy();
      bridge.dispose();
      shell.destroy();
      host.remove();
    }
  });

  it('keeps the selection editor open through its real one-shot native mode transaction', async () => {
    const test = oneShotFixture();
    const selection = textSelection('real-one-shot');
    test.emitSelection(selection);
    const request = test.opened[0];
    if (request === undefined) throw new Error('Expected a unified selection request.');

    await expect(
      request.onCreate({ color: '#ffd400', comment: '', selection }),
    ).resolves.toMatchObject({ identity: { id: 'created-native', kind: 'stable' } });

    expect(test.closeAnnotationEditor).not.toHaveBeenCalled();
    test.controller.destroy();
  });

  it('captures selection geometry before immediate navigation hides the PDF view', async () => {
    const test = oneShotFixture();
    const selection = textSelection('immediate-navigation');
    test.emitSelection(selection);
    const request = test.opened[0];
    if (request === undefined) throw new Error('Expected a unified selection request.');

    const creating = request.onCreate({ color: '#ffd400', comment: '', selection });
    const capturedInCreationStack = test.manager.highlightSelection.mock.calls.length === 1;
    test.hideViewAndInvalidateSelection();

    await expect(creating).resolves.toMatchObject({
      identity: { id: 'created-native', kind: 'stable' },
    });
    expect(capturedInCreationStack).toBe(true);
    expect(test.closeAnnotationEditor).not.toHaveBeenCalled();
    test.controller.destroy();
  });

  it('runs two armed Sticky Highlight gestures as two complete PDF.js transactions', async () => {
    const test = oneShotFixture();
    const dirty: boolean[] = [];
    test.interaction.onDirty((value) => dirty.push(value));

    expect(test.controller.requestTool('highlight', '#ffd400')).toBe(true);
    await vi.waitFor(() => {
      expect(test.controller.quickHighlightArmed).toBe(true);
    });
    expect(test.opened).toEqual([]);

    test.emitSelection(textSelection('sticky-first'));
    await vi.waitFor(() => {
      expect(test.committed).toHaveLength(1);
    });
    expect(test.controller.quickHighlightArmed).toBe(true);

    expect(test.controller.selectColor('#5fb236')).toBe(true);
    test.emitSelection(textSelection('sticky-second'));
    await vi.waitFor(() => {
      expect(test.committed).toHaveLength(2);
    });

    expect(test.manager.highlightSelection).toHaveBeenCalledTimes(2);
    expect(dirty).toEqual([true, true]);
    expect(test.started).toEqual(['sticky-first', 'sticky-second']);
    expect(
      test.committed.map(({ annotation, color, token }) => ({
        color,
        id: annotation.identity.kind === 'stable' ? String(annotation.identity.id) : 'legacy',
        kind: annotation.identity.kind,
        token,
      })),
    ).toEqual([
      {
        color: '#ffd400',
        id: 'created-native',
        kind: 'stable',
        token: 'sticky-first',
      },
      {
        color: '#5fb236',
        id: 'created-native-2',
        kind: 'stable',
        token: 'sticky-second',
      },
    ]);
    expect(test.discarded).toEqual([]);
    expect(test.failed).toEqual([]);
    expect(test.opened.map((request) => request.target)).toEqual(
      test.committed.map(({ annotation }) => ({ kind: 'annotation', annotation })),
    );
    expect(test.controller.quickHighlightArmed).toBe(true);
    test.controller.destroy();
  });

  it('waits for native rollback before acknowledging a cancelled Sticky Highlight discard', async () => {
    const test = oneShotFixture({ deferNeutralMode: true });
    test.controller.requestTool('highlight');
    await vi.waitFor(() => {
      expect(test.controller.quickHighlightArmed).toBe(true);
    });

    test.emitSelection(textSelection('sticky-cancelled-after-materialization'));
    await vi.waitFor(() => {
      expect(test.manager.highlightSelection).toHaveBeenCalledOnce();
      expect(test.started).toEqual(['sticky-cancelled-after-materialization']);
    });

    expect(test.controller.requestTool('select')).toBe(true);
    test.dispatchMode(0);
    await vi.waitFor(() => {
      expect(test.discarded).toEqual(['sticky-cancelled-after-materialization']);
    });

    expect(test.transactionOrder).toEqual([
      'projection-start',
      'native-rollback',
      'projection-discard',
    ]);
    expect(test.committed).toEqual([]);
    expect(test.controller.quickHighlightArmed).toBe(false);
    test.controller.destroy();
  });

  it('publishes only editable focus while PDF.js materializes a persisted highlight', async () => {
    const host = document.body.createDiv();
    const annotationLayer = host.createDiv({ cls: 'annotationLayer' });
    const imported = annotationLayer.createDiv({ cls: 'highlightAnnotation' });
    imported.dataset['annotationId'] = 'persisted-highlight';
    const editorLayer = host.createDiv({ cls: 'annotationEditorLayer' });
    const eventBus = new IntegrationEventBus();
    const annotationStorage = {
      onAnnotationEditor: null as ((type: number | null) => void) | null,
      onResetModified: null as (() => void) | null,
      onSetModified: null as (() => void) | null,
    };
    const manager = {
      addCommands: vi.fn(),
      commentSelection: vi.fn(),
      delete: vi.fn(),
      disableUserSelect: vi.fn(),
      endCurrentEditing: vi.fn(),
      firstSelectedEditor: undefined as PdfCommentEditor | undefined,
      hasSelection: false,
      getEditor: vi.fn<(id: string) => PdfCommentEditor | undefined>(),
      getLayer: vi.fn(),
      highlightSelection: vi.fn(),
      redo: vi.fn(),
      setSelected: vi.fn(),
      unselectAll: vi.fn(),
      undo: vi.fn(),
      updateParams: vi.fn(),
    };
    const activationOrder: string[] = [];
    const viewer = { currentMode: 0, annotationEditorMode: 0 };
    const bridge = new PdfCommentBridge(host);
    Object.defineProperty(viewer, 'annotationEditorMode', {
      configurable: true,
      get: () => viewer.currentMode,
      set: (request: { readonly editId?: string; readonly mode: number }) => {
        viewer.currentMode = request.mode;
        if (request.editId === 'persisted-highlight') {
          const node = editorLayer.createDiv({ cls: 'highlightEditor selectedEditor' });
          node.id = 'runtime-highlight';
          vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(
            DOMRect.fromRect({ height: 28, width: 160, x: 80, y: 120 }),
          );
          const native: PdfCommentEditor = {
            comment: '',
            editorType: 'highlight',
            elementBeforePopup: node,
            getData: () => ({ id: 'persisted-highlight' }),
            mode: 9,
            propertiesToUpdate: [],
            select: vi.fn(),
            uid: 'persisted-highlight',
          };
          manager.firstSelectedEditor = native;
          manager.getEditor.mockImplementation((id) =>
            id === 'runtime-highlight' ? native : undefined,
          );
          bridge.toggleCommentPopup(native, true, true, false);
          window.setTimeout(() => {
            activationOrder.push('pdfjs-focus');
          }, 0);
        }
        queueMicrotask(() => {
          eventBus.dispatch('annotationeditormodechanged', { mode: request.mode, source: viewer });
          eventBus.dispatch('editingstateschanged', {
            details: { hasSelectedEditor: manager.firstSelectedEditor !== undefined },
            source: manager,
          });
        });
      },
    });
    const editor = new PdfAnnotationEditor({
      annotationRoot: host,
      annotationEditorParamsType: {
        FREETEXT_COLOR: 12,
        FREETEXT_OPACITY: 13,
        FREETEXT_SIZE: 11,
        HIGHLIGHT_COLOR: 31,
        HIGHLIGHT_FREE: 33,
        HIGHLIGHT_THICKNESS: 32,
        INK_COLOR: 21,
        INK_OPACITY: 23,
        INK_THICKNESS: 22,
      },
      annotationEditorType: { DISABLE: -1, FREETEXT: 3, HIGHLIGHT: 9, INK: 15, NONE: 0 },
      commentBridge: bridge,
      eventBus,
      pdf: { annotationStorage, numPages: 1 } as unknown as PDFDocumentProxy,
      selectionObserver: {
        invalidate: vi.fn(),
        onSelection: () => () => undefined,
        validate: () => 'current',
      },
      viewer,
    });
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    const annotation = nativeAnnotation('', 'persisted-highlight');
    editor.setAnnotationProjection([{ annotation, stableId: 'persisted-highlight' }]);
    const shell = new ReaderShell(host);
    const controller = new AnnotationInteractionController(editor, shell, palette);
    const focusKinds: boolean[] = [];
    editor.onAnnotationFocus((focus) => {
      if (focus !== null) {
        activationOrder.push('bridge-focus');
        focusKinds.push(focus.editable);
      }
    });

    await expect(
      editor.focusAnnotation('persisted-highlight', { kind: 'root-click' }),
    ).resolves.toBe('editable');

    expect(focusKinds).toEqual([true]);
    expect(activationOrder).toEqual(['pdfjs-focus', 'bridge-focus']);
    expect(manager.setSelected).not.toHaveBeenCalled();
    expect(imported.isConnected).toBe(true);
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    expect(document.activeElement).toBe(field);
    expect(field?.selectionStart).toBe(0);
    controller.destroy();
    editor.destroy();
    bridge.dispose();
    shell.destroy();
    host.remove();
  });

  it('keeps one shell editor and its native target open through autosave teardown', async () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const eventBus = new IntegrationEventBus();
    const saveGate = deferred<Uint8Array>();
    const saveDocument = vi.fn(() => saveGate.promise);
    const annotationStorage = {
      onAnnotationEditor: null as ((type: number | null) => void) | null,
      onResetModified: null as (() => void) | null,
      onSetModified: null as (() => void) | null,
    };
    const nativeModeRequests: number[] = [];
    const viewer = { currentMode: 9, annotationEditorMode: 9 };
    Object.defineProperty(viewer, 'annotationEditorMode', {
      configurable: true,
      get: () => viewer.currentMode,
      set: (request: { readonly mode: number }) => {
        nativeModeRequests.push(request.mode);
        viewer.currentMode = request.mode;
        eventBus.dispatch('annotationeditormodechanged', { mode: request.mode, source: viewer });
      },
    });
    let commentValue = 'Before autosave';
    const setCommentButtonStates = vi.fn();
    const nativeNode = shell.documentHost
      .createDiv({ cls: 'annotationEditorLayer' })
      .createDiv({ cls: 'highlightEditor selectedEditor' });
    nativeNode.id = 'autosave-target';
    vi.spyOn(nativeNode, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 28, width: 160, x: 80, y: 120 }),
    );
    const native: PdfCommentEditor = {
      get comment() {
        return commentValue;
      },
      set comment(value: unknown) {
        commentValue = typeof value === 'string' ? value : '';
      },
      editorType: 'highlight',
      elementBeforePopup: nativeNode,
      getData: () => ({ color: [255, 212, 0], contentsObj: { str: commentValue } }),
      getNonHCMColor: () => [255, 212, 0],
      mode: 9,
      propertiesToUpdate: [],
      select: vi.fn(),
      setCommentButtonStates,
      uid: 'autosave-target',
    };
    const manager = {
      addCommands: vi.fn(),
      commentSelection: vi.fn(),
      delete: vi.fn(),
      disableUserSelect: vi.fn(),
      endCurrentEditing: vi.fn(),
      firstSelectedEditor: native,
      hasSelection: true,
      getEditor: vi.fn((id: string) => (id === 'autosave-target' ? native : undefined)),
      getLayer: vi.fn(),
      highlightSelection: vi.fn(),
      redo: vi.fn(),
      setSelected: vi.fn(),
      unselectAll: vi.fn(),
      undo: vi.fn(),
      updateParams: vi.fn(),
    };
    let notifyNativeMutation = (): void => undefined;
    const bridge = new PdfCommentBridge(shell.documentHost, {
      onNativeMutation: () => {
        notifyNativeMutation();
      },
    });
    manager.updateParams.mockImplementation(() => {
      bridge.updatePopupColor(native);
    });
    let focusedAnnotationId: string | null = null;
    const stopFocus = bridge.onAnnotationFocus((focus) => {
      const annotation = focus?.annotations[0];
      focusedAnnotationId = annotation?.identity.kind === 'stable' ? annotation.identity.id : null;
    });
    manager.endCurrentEditing.mockImplementation(() => {
      bridge.destroyPopup();
    });
    const editor = new PdfAnnotationEditor({
      annotationRoot: host,
      annotationEditorParamsType: {
        FREETEXT_COLOR: 12,
        FREETEXT_OPACITY: 13,
        FREETEXT_SIZE: 11,
        HIGHLIGHT_COLOR: 31,
        HIGHLIGHT_FREE: 33,
        HIGHLIGHT_THICKNESS: 32,
        INK_COLOR: 21,
        INK_OPACITY: 23,
        INK_THICKNESS: 22,
      },
      annotationEditorType: { DISABLE: -1, FREETEXT: 3, HIGHLIGHT: 9, INK: 15, NONE: 0 },
      commentBridge: bridge,
      eventBus,
      pdf: { annotationStorage, saveDocument } as unknown as PDFDocumentProxy,
      selectionObserver: {
        invalidate: vi.fn(),
        onSelection: () => () => undefined,
        validate: () => 'current',
      },
      viewer,
    });
    notifyNativeMutation = () => {
      editor.notifyNativeMutation();
    };
    eventBus.dispatch('annotationeditoruimanager', { source: viewer, uiManager: manager });
    const controller = new AnnotationInteractionController(editor, shell, palette);
    await editor.editAnnotation({
      editComment: false,
      id: 'autosave-target',
      kind: 'highlight',
    });
    expect(editor.hasContextualEdit).toBe(true);
    let revision = 0;
    const scheduler = new AutosaveScheduler(async () => {
      await editor.save(new AbortController().signal);
    });
    const stopDirty = editor.onDirty((dirty) => {
      if (dirty) scheduler.markDirty(++revision);
    });
    bridge.focusFromPointer(nativeNode);
    await vi.advanceTimersByTimeAsync(0);
    const element = host.querySelector<HTMLElement>('[data-annotation-editor-popover]');
    if (element === null) throw new Error('Expected the shell-owned native editor.');
    const comment = element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected the shell-owned comment field.');
    comment.value = 'Still focused after autosave';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

    expect(commentValue).toBe('Still focused after autosave');
    expect(manager.updateParams).toHaveBeenCalledExactlyOnceWith(31, '#5fb236');
    expect(comment.value).toBe('Still focused after autosave');
    expect(host.querySelector('[data-annotation-editor-popover]')).toBe(element);

    await vi.advanceTimersByTimeAsync(1_050);

    expect(saveDocument).toHaveBeenCalledOnce();
    expect(manager.endCurrentEditing).toHaveBeenCalledOnce();
    expect(nativeModeRequests).toEqual([0]);
    expect(viewer.currentMode).toBe(0);
    expect(host.querySelector('[data-annotation-editor-popover]')).toBe(element);
    expect(element.isConnected).toBe(true);
    expect(element.hidden).toBe(false);
    expect(comment.value).toBe('Still focused after autosave');
    expect(focusedAnnotationId).toBe('autosave-target');
    saveGate.resolve(new Uint8Array([37, 80, 68, 70]));
    await scheduler.flush();
    expect(nativeModeRequests).toEqual([0, 9]);
    expect(viewer.currentMode).toBe(9);
    expect(editor.hasContextualEdit).toBe(true);
    expect(manager.setSelected).toHaveBeenCalledWith(native);
    expect(host.querySelector('[data-annotation-editor-popover]')).toBe(element);
    expect(element.isConnected).toBe(true);
    expect(element.hidden).toBe(false);
    expect(comment.value).toBe('Still focused after autosave');
    expect(focusedAnnotationId).toBe('autosave-target');
    expect(setCommentButtonStates).toHaveBeenLastCalledWith({ hasPopup: true, selected: true });
    expect(setCommentButtonStates).toHaveBeenCalledTimes(2);
    element.querySelector<HTMLButtonElement>('[data-action="delete-annotation"]')?.click();
    expect(manager.delete).toHaveBeenCalledOnce();

    stopFocus();
    stopDirty();
    scheduler.destroy();
    controller.destroy();
    editor.destroy();
    bridge.dispose();
    shell.destroy();
    host.remove();
    vi.useRealTimers();
  });
});
