import { Menu, Platform } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import type { TextSelection } from '../document-core/annotation-interaction.js';
import { asAnnotationId, type DocumentAnnotation } from '../document-core/annotations.js';
import type { AnnotationEditorPopoverRequest } from './annotation-editor-popover.js';
import { ReaderShell } from './reader-shell.js';

function selection(): TextSelection {
  return {
    clientRect: { bottom: 40, height: 20, left: 10, right: 110, top: 20, width: 100 },
    clientRects: [{ bottom: 40, height: 20, left: 10, right: 110, top: 20, width: 100 }],
    input: 'pointer',
    pageIndex: 0,
    text: 'Selected text',
    token: 'selection-token',
  };
}

function annotation(id: string): DocumentAnnotation {
  return {
    identity: { id: asAnnotationId(id), kind: 'stable' },
    type: 'highlight',
    anchor: {
      kind: 'fixed-page',
      pageIndex: 0,
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'point', point: { x: 10, y: 20 } },
    },
    color: '#ffd400',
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

function annotationEditorRequest(
  target: DocumentAnnotation,
  onClose: AnnotationEditorPopoverRequest['onClose'] = vi.fn(),
): AnnotationEditorPopoverRequest {
  return {
    onClose,
    onCreate: vi.fn(),
    onDelete: vi.fn(),
    onUpdate: vi.fn(),
    palette: [],
    position: { x: 40, y: 132 },
    target: { annotation: target, kind: 'annotation' },
  };
}

function openAnnotationSidebar(shell: ReaderShell, annotations: readonly DocumentAnnotation[]) {
  const sidebar = shell.openSidebar('annotations', {
    onClose: vi.fn(),
    onOutlineNavigate: vi.fn(),
    onSearchNavigate: vi.fn(),
    onSearchQuery: vi.fn(),
    onTabChange: vi.fn(),
  });
  sidebar.annotationsPanel?.setProjectedAnnotations(
    annotations.map((value, index) => ({
      annotation: value,
      key: `row-${String(index + 1)}`,
      nativeId: `native-${String(index + 1)}`,
      writable: true,
    })),
  );
  return sidebar;
}

function openFromSidebar(
  shell: ReaderShell,
  request: AnnotationEditorPopoverRequest,
  rowId: string,
): boolean {
  return shell.openAnnotationEditor(request, {
    preserveResolvedRow: true,
    sidebarInvokerRowId: rowId,
  });
}

describe('ReaderShell', () => {
  const press = (key: string, extra: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key,
      ...extra,
    });
    document.activeElement?.dispatchEvent(event);
    return event.defaultPrevented;
  };
  it('zooms with bare equals and minus only when a zoomable document has reading focus', () => {
    const send = vi.fn();
    const shell = new ReaderShell(document.body.createDiv(), send);
    shell.configureSurface({ ...shell.features, writable: false }, undefined);
    const page = shell.documentHost;

    page.focus();
    expect(press('=')).toBe(true);
    expect(press('-', { repeat: true })).toBe(true);
    expect(send.mock.calls).toEqual([
      [{ type: 'zoom-step', direction: 1 }],
      [{ type: 'zoom-step', direction: -1 }],
    ]);
    send.mockClear();
    for (const extra of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
      { isComposing: true },
    ])
      expect(press('=', extra)).toBe(false);
    page.createEl('input').focus();
    expect(press('=')).toBe(false);
    page.createEl('div', { attr: { contenteditable: 'true', tabindex: '0' } }).focus();
    expect(press('-')).toBe(false);
    shell.toolbar.sidebarButton.focus();
    expect(press('=')).toBe(false);
    page.focus();
    shell.root.setAttribute('aria-busy', 'true');
    expect(press('-')).toBe(false);
    shell.root.removeAttribute('aria-busy');
    shell.configureSurface({ ...shell.features, zoom: false }, undefined);
    expect(press('=')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    shell.destroy();
  });

  it.each(['-', '='])('keeps %s working when zoom replaces the focused text layer', (key) => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host, () => {
      layer.remove();
    });
    const viewport = shell.documentHost.createDiv({
      attr: { 'data-document-viewport': '', tabindex: '0' },
    });
    const layer = viewport.createDiv({ attr: { tabindex: '0' } });
    layer.focus();
    expect(press(key)).toBe(true);
    expect(press(key)).toBe(true);
    expect(press(key, { repeat: true })).toBe(true);
    expect(document.activeElement).toBe(viewport);
    shell.destroy();
    host.remove();
  });

  it('returns reading focus after activating any pinned tool and accepts consecutive shortcuts', () => {
    const send = vi.fn();
    const shell = new ReaderShell(document.body.createDiv(), send);
    const tools = [
      'highlight',
      'ink',
      'freetext',
      'area',
      'underline',
      'text-note',
      'strikeout',
      'arrow',
    ] as const;
    const toolbar = shell.configureAnnotationToolbar([], null, false, tools);
    const viewport = shell.documentHost.createDiv({
      attr: { 'data-document-viewport': '', tabindex: '0' },
    });
    for (const tool of [...tools, 'select']) {
      const button = toolbar.root.querySelector<HTMLButtonElement>(
        `[data-annotation-tool="${tool}"]`,
      );
      if (button === null) throw new Error(`Missing ${tool} button`);
      button.focus();
      expect(press('1')).toBe(false);
      button.click();
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ tool }));
      expect(document.activeElement).toBe(viewport);
      expect(press('1')).toBe(true);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'select' }));
      expect(press('3')).toBe(true);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'ink' }));
    }
    shell.destroy();
  });

  it('can leave an armed tool after placing a note without stealing comment or drawing keystrokes', () => {
    const send = vi.fn();
    const shell = new ReaderShell(document.body.createDiv(), send);
    const toolbar = shell.configureAnnotationToolbar([], null, false, ['ink', 'text-note']);
    toolbar.setTool('text-note');
    const page = shell.documentHost.createDiv({
      attr: { 'data-document-viewport': '', tabindex: '0' },
    });
    let drawing = true;
    shell.configureSurface(shell.features, {
      isDrawing: () => drawing,
      isSelectedEditor: () => false,
      isFocusSink: () => false,
      isInactiveLayer: () => false,
    });
    page.focus();
    expect(press('1')).toBe(false);
    drawing = false;
    const request = annotationEditorRequest({ ...annotation('note'), type: 'text-note' });
    shell.openAnnotationEditor(request);
    shell.root.querySelector('textarea')?.focus();
    expect(press('1')).toBe(false);
    page.focus();
    expect(press('9')).toBe(false);
    expect(press('-')).toBe(false);
    expect(shell.annotationEditorOpen).toBe(true);
    expect(press('1')).toBe(true);
    expect(shell.annotationEditorOpen).toBe(false);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'select' }));
    shell.destroy();
  });

  it('switches away from a selected native drawing when its non-editable layer holds focus', () => {
    const send = vi.fn();
    const shell = new ReaderShell(document.body.createDiv(), send);
    shell.configureAnnotationToolbar([], null, false, ['ink', 'area']).setTool('ink');
    const editor = shell.documentHost.createDiv({ attr: { tabindex: '0' } });
    shell.configureSurface(shell.features, {
      isSelectedEditor: (node) => editor.contains(node),
      isFocusSink: (node) => node === editor,
      isInactiveLayer: () => false,
    });
    editor.focus();
    expect(press('-')).toBe(false);
    expect(press('3')).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'area' }));
    expect(document.activeElement).toBe(shell.documentHost);
    shell.destroy();
  });

  it('finishes a pending comment and only applies the latest tool without taking focus back', async () => {
    const send = vi.fn();
    const shell = new ReaderShell(document.body.createDiv(), send);
    const toolbar = shell.configureAnnotationToolbar([], null, false, ['ink', 'text-note']);
    let finish!: (note: DocumentAnnotation) => void;
    const creating = new Promise<DocumentAnnotation>((resolve) => {
      finish = resolve;
    });
    const onUpdate = vi.fn(() => true);
    shell.openAnnotationEditor({
      ...annotationEditorRequest(annotation('pending')),
      palette: [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      target: { kind: 'selection', selection: selection() },
      onCreate: () => creating,
      onUpdate,
    });
    const comment = shell.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    const ink = toolbar.root.querySelector<HTMLButtonElement>('[data-annotation-tool="ink"]');
    if (comment === null || ink === null) throw new Error('Missing controls');
    comment.focus();
    comment.value = 'Keep draft';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    ink.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    ink.focus();
    ink.click();
    expect(shell.annotationEditorPendingChanges).toBe(true);
    expect(press('1')).toBe(true);
    expect(send).not.toHaveBeenCalled();
    const input = shell.root.createEl('input');
    input.focus();
    finish(annotation('created'));
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledOnce();
    });
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ comment: 'Keep draft' }));
    expect(send).toHaveBeenCalledWith({ type: 'set-annotation-tool', tool: 'select' });
    expect(document.activeElement).toBe(input);
    shell.destroy();
  });

  it('numbers pinned tool slots in order only while reading the focused document', () => {
    const send = vi.fn();
    const shell = new ReaderShell(document.body.createDiv(), send);
    const toolbar = shell.configureAnnotationToolbar([], null, false, [
      'underline',
      'ink',
      'ellipse',
      'arrow',
    ]);
    toolbar.setTool('arrow');
    const page = shell.documentHost;

    page.focus();
    expect(press('1')).toBe(true);
    expect(press('2')).toBe(true);
    expect(press('3')).toBe(true);
    expect(press('4')).toBe(true);
    expect(press('5')).toBe(false);
    expect(
      toolbar.root.querySelector('[data-annotation-tool=arrow]')?.getAttribute('aria-keyshortcuts'),
    ).toContain('4');
    expect(send.mock.calls.map(([intent]) => (intent as { tool: string }).tool)).toEqual([
      'select',
      'underline',
      'ink',
      'arrow',
    ]);
    for (const extra of [
      { ctrlKey: true },
      { shiftKey: true },
      { metaKey: true },
      { altKey: true },
      { repeat: true },
      { isComposing: true },
    ])
      expect(press('2', extra)).toBe(false);
    page.createEl('input').focus();
    expect(press('2')).toBe(false);
    shell.toolbar.sidebarButton.focus();
    expect(press('2')).toBe(false);
    shell.configureAnnotationToolbar([], null, false, ['strikeout']);
    page.focus();
    expect(press('3')).toBe(false);
    expect(press('2')).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'strikeout' }));
    shell.openAnnotationEditor(annotationEditorRequest(annotation('one')));
    page.focus();
    expect(press('2')).toBe(false);
    shell.destroy();
  });
  it('offers only translation in More for a narrow read-only selection surface', () => {
    const entries = captureMenuItems();
    const host = document.body.createDiv();
    const send = vi.fn();
    const shell = new ReaderShell(host, send);
    const root = shell.toolbar.root;
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 44));
    shell.configureSurface(
      {
        tabs: [],
        pages: false,
        layout: false,
        zoom: false,
        appearance: false,
        annotationTools: false,
        writable: false,
        exportAnnotations: false,
        translation: true,
      },
      undefined,
    );
    shell.toolbar.setPreferences({ background: '#ffffff', foreground: '#000000' }, []);
    const more = root.querySelector<HTMLButtonElement>('[data-control=overflow]');
    expect(root.hidden).toBe(false);
    expect(more?.hidden).toBe(false);
    more?.click();
    expect(entries.map((entry) => entry.title)).toEqual(['Translation…']);
    entries[0]?.click();
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'edit-preferences',
      section: 'translation',
    });
    shell.configureSurface({ ...shell.features, translation: false }, undefined);
    expect(root.hidden).toBe(true);
    shell.destroy();
    host.remove();
  });

  it('keeps Customize tools reachable at 320px with no pinned tools and ignores stale choices', () => {
    const entries = captureMenuItems();
    const host = document.body.createDiv();
    const send = vi.fn();
    const shell = new ReaderShell(host, send);
    const root = shell.toolbar.root;
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 44));
    shell.toolbar.setPreferences({ background: '#ffffff', foreground: '#000000' }, []);
    shell.configureAnnotationToolbar([], null, false, ['ink', 'arrow']);
    const more = root.querySelector<HTMLButtonElement>('[data-control=overflow]');
    more?.click();
    const arrow = entries.find((entry) => entry.title === 'Arrow');
    expect(arrow).toBeDefined();
    more?.click();
    entries.length = 0;
    shell.configureAnnotationToolbar([], null, false, []);
    arrow?.click();
    expect(send).not.toHaveBeenCalled();
    const select = root.querySelector<HTMLButtonElement>('[data-annotation-tool=select]');
    select?.focus();
    select?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(document.activeElement).toBe(more);
    more?.click();
    expect(entries.some((entry) => entry.section === 'abyss-documents-tools')).toBe(false);
    entries.find((entry) => entry.title === 'Customize tools…')?.click();
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'edit-preferences', section: 'tools' });
    shell.destroy();
    host.remove();
  });

  it('changes pen settings independently and retains them across toolbar updates', () => {
    const entries = captureMenuItems();
    const host = document.body.createDiv();
    const send = vi.fn();
    const shell = new ReaderShell(host, send);
    const open = () =>
      shell.root
        .querySelector<HTMLButtonElement>('[data-annotation-tool=ink]')
        ?.dispatchEvent(new MouseEvent('contextmenu'));
    const toolbar = shell.configureAnnotationToolbar([], null, true);
    open();
    expect(entries.find((entry) => entry.title === 'Opacity · 100%')?.checked).toBe(true);
    entries.find((entry) => entry.title === 'Thickness · 4 pt')?.click();
    expect(send).toHaveBeenCalledWith({ type: 'set-pen-style', thickness: 4, opacity: 100 });
    toolbar.setPenStyle(4, 100);
    shell.configureAnnotationToolbar([], null, true, ['ink']);
    entries.length = 0;
    open();
    expect(entries.find((entry) => entry.title === 'Thickness · 4 pt')?.checked).toBe(true);
    entries.find((entry) => entry.title === 'Opacity · 50%')?.click();
    expect(send).toHaveBeenLastCalledWith({ type: 'set-pen-style', thickness: 4, opacity: 50 });
    shell.destroy();
    host.remove();
  });

  it('switches shapes and colors on the same focusable button, including after a toolbar refresh', () => {
    const entries = captureMenuItems();
    const host = document.body.createDiv();
    const send = vi.fn();
    const shell = new ReaderShell(host, send);
    const tools = ['rectangle', 'ellipse', 'arrow'] as const;
    const palette = [{ color: '#123456', name: 'Blue', meaning: '' }];
    const toolbar = shell.configureAnnotationToolbar(palette, null, false, tools);
    const button = toolbar.root.querySelector<HTMLButtonElement>(
      '[data-annotation-tool="rectangle"]',
    );
    if (button === null) throw new Error('Missing shape button');
    expect(toolbar.root.querySelectorAll('button')).toHaveLength(2);
    button.focus();
    button.dispatchEvent(new MouseEvent('contextmenu'));
    expect(entries.map((item) => item.title)).toEqual(['Rectangle', 'Ellipse', 'Arrow', 'Blue']);
    expect(entries[0]?.checked).toBe(true);
    entries[2]?.click();
    expect(send).toHaveBeenLastCalledWith({
      type: 'set-annotation-tool',
      tool: 'arrow',
      color: '#123456',
    });
    toolbar.setTool('arrow');
    expect(toolbar.root.querySelector('[data-annotation-tool=arrow]')).toBe(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('Arrow, Blue (2)');
    expect(button.querySelectorAll('.abyss-reader-tool-color')).toHaveLength(1);
    toolbar.setTool('select');
    button.click();
    expect(send).toHaveBeenLastCalledWith({
      type: 'set-annotation-tool',
      tool: 'arrow',
      color: '#123456',
    });
    entries.length = 0;
    const refreshed = shell.configureAnnotationToolbar(palette, null, false, tools);
    const next = refreshed.root.querySelector<HTMLButtonElement>('[data-annotation-tool=arrow]');
    next?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(entries.find((i) => i.title === 'Arrow')?.checked).toBe(true);
    entries.find((i) => i.title === 'Blue')?.click();
    expect(send).toHaveBeenLastCalledWith({
      type: 'set-annotation-color',
      tool: 'arrow',
      color: '#123456',
    });
    shell.destroy();
    host.remove();
  });

  it.each([
    ['area', 'Area'],
    ['underline', 'Underline'],
    ['text-note', 'Sticky Note'],
    ['strikeout', 'Strikethrough'],
    ['rectangle', 'Rectangle'],
    ['ellipse', 'Ellipse'],
    ['arrow', 'Arrow'],
  ] as const)('activates and recolors %s from one accessible button', (tool, label) => {
    const entries = captureMenuItems();
    const host = document.body.createDiv();
    const send = vi.fn();
    const shell = new ReaderShell(host, send);
    const toolbar = shell.configureAnnotationToolbar(
      [
        { color: '#123456', name: 'Blue', meaning: '' },
        { color: '#aa0000', name: 'Red', meaning: '' },
      ],
      null,
      false,
      [tool],
    );
    const button = toolbar.root.querySelector<HTMLButtonElement>(
      `[data-annotation-tool="${tool}"]`,
    );
    expect(button?.getAttribute('aria-label')).toBe(`${label}, Blue (2)`);
    button?.click();
    expect(send).toHaveBeenLastCalledWith({ type: 'set-annotation-tool', tool, color: '#123456' });
    toolbar.setTool(tool);
    expect(button?.getAttribute('aria-pressed')).toBe('true');
    button?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    entries.find((entry) => entry.title === 'Red')?.click();
    expect(send).toHaveBeenLastCalledWith({ type: 'set-annotation-color', tool, color: '#aa0000' });
    toolbar.setColor(tool, '#aa0000');
    expect(button?.getAttribute('aria-label')).toBe(`${label}, Red (2)`);
    button?.click();
    expect(send).toHaveBeenLastCalledWith({ type: 'set-annotation-tool', tool: 'select' });
    shell.destroy();
    host.remove();
  });

  it('docks the shared editor with the sidebar and limits direct actions to the bound row', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const item = annotation('sidebar');
    const panel = openAnnotationSidebar(shell, [item]).annotationsPanel;
    panel?.selectAnnotation('native-1', false);
    const request = annotationEditorRequest(item);
    openFromSidebar(shell, request, 'row-1');
    shell.applySidebarAction('row-1', 'comment');
    const comment = panel?.root.querySelector<HTMLTextAreaElement>('textarea');
    expect(
      comment?.closest<HTMLElement>('.abyss-annotation-card-row')?.dataset['annotationRowId'],
    ).toBe('row-1');
    expect(comment?.closest('[draggable=true]')).toBeNull();
    panel?.setCurrentPage(2);
    expect(document.activeElement).toBe(comment);
    shell.applySidebarAction('stale', 'delete');
    expect(request.onDelete).not.toHaveBeenCalled();
    shell.applySidebarAction('row-1', 'delete');
    expect(request.onDelete).toHaveBeenCalledWith([item]);
    shell.openAnnotationEditor(request);
    expect(panel?.root.querySelector('textarea')).toBeNull();
    shell.destroy();
    host.remove();
  });
  it('keeps an unsaved docked comment visible on a backdrop tap until a retry succeeds', () => {
    const mobile = Platform.isMobile;
    Platform.isMobile = true;
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const onUpdate = vi.fn(() => false);
    try {
      const item = annotation('sidebar');
      const sidebar = openAnnotationSidebar(shell, [item]);
      sidebar.annotationsPanel?.selectAnnotation('native-1', false);
      openFromSidebar(shell, { ...annotationEditorRequest(item), onUpdate }, 'row-1');
      shell.applySidebarAction('row-1', 'comment');
      const comment = sidebar.root.querySelector('textarea');
      const backdrop = host.querySelector<HTMLElement>('.abyss-sidebar-dismiss');
      if (comment === null || backdrop === null) throw new Error('Missing mobile editor');
      comment.value = 'Draft';
      comment.dispatchEvent(new Event('input'));
      backdrop.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      backdrop.click();
      expect(sidebar.root.hidden).toBe(false);
      expect(shell.annotationEditorPendingChanges).toBe(true);
      expect(comment.value).toBe('Draft');
      sidebar.open('outline');
      expect(sidebar.activeTab).toBe('annotations');
      expect(document.activeElement).toBe(comment);
      onUpdate.mockReturnValue(true);
      backdrop.click();
      expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ comment: 'Draft' }));
      expect(sidebar.root.hidden).toBe(true);
      expect(shell.annotationEditorOpen).toBe(false);
    } finally {
      onUpdate.mockReturnValue(true);
      shell.destroy();
      host.remove();
      Object.assign(Platform, { isMobile: mobile });
    }
  });

  it.each([true, false])(
    'lets a docked palette handle Escape before reading mode (composing=%s)',
    (composing) => {
      document.body.addClass('is-mobile');
      const host = document.body.createDiv();
      const shell = new ReaderShell(host);
      Object.assign(shell.root, { showPopover: vi.fn(), hidePopover: vi.fn() });
      try {
        shell.setReadingMode(true);
        const item = annotation('sidebar');
        const sidebar = openAnnotationSidebar(shell, [item]);
        sidebar.annotationsPanel?.selectAnnotation('native-1', false);
        openFromSidebar(
          shell,
          {
            ...annotationEditorRequest(item),
            palette: [{ color: '#ffd400', name: 'Yellow', meaning: '' }],
          },
          'row-1',
        );
        const swatch = sidebar.root.querySelector<HTMLButtonElement>('[data-editor-color]');
        if (swatch === null) throw new Error('Missing docked swatch');
        const event = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          isComposing: composing,
        });
        swatch.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(!composing);
        expect(shell.annotationEditorOpen).toBe(composing);
        expect(sidebar.isOpen).toBe(true);
        expect(shell.root.hasAttribute('popover')).toBe(true);
        if (composing) {
          shell.closeAnnotationEditor();
          shell.documentHost.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              bubbles: true,
              isComposing: true,
            }),
          );
          expect(shell.root.hasAttribute('popover')).toBe(true);
        }
      } finally {
        shell.destroy();
        host.remove();
        document.body.removeClass('is-mobile');
      }
    },
  );

  it('keeps focus for repeated turns when the renderer detaches the focused page', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => {
      intents.push(intent);
      layer.remove();
    });
    shell.setLayout({ pages: 'facing', scrolling: 'page-by-page' });
    const view = shell.documentHost.createDiv({
      attr: { 'data-document-viewport': '', tabindex: '-1' },
    });
    const layer = view.createDiv({ attr: { tabindex: '0' } });
    layer.focus();
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft']) {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    }
    expect(intents).toEqual([
      { type: 'next-page' },
      { type: 'next-page' },
      { type: 'previous-page' },
    ]);
    expect(document.activeElement).toBe(view);
    shell.destroy();
    host.remove();
  });

  it.each([true, false])(
    'toggles reading mode only for consecutive mobile taps (mobile=%s)',
    (mobile) => {
      const host = document.body.createDiv();
      document.body.toggleClass('is-mobile', mobile);
      document.body.toggleClass('has-native-chrome', mobile);
      const cover = () => document.body.querySelector(':scope > [data-covers-native-chrome]');
      const shell = new ReaderShell(host, vi.fn());
      const page = shell.documentHost.createDiv();
      const show = vi.fn();
      const hide = vi.fn();
      Object.assign(shell.root, { showPopover: show, hidePopover: hide });
      const tap = (target: HTMLElement = page, pointerType = 'touch') => {
        for (const type of ['pointerdown', 'pointerup']) {
          target.dispatchEvent(
            Object.assign(new Event(type, { bubbles: true }), {
              pointerType,
              pointerId: 1,
              button: 0,
              clientX: 150,
              clientY: 100,
              isPrimary: true,
            }),
          );
        }
      };
      try {
        tap();
        page.dispatchEvent(new Event('scroll'));
        tap();
        tap(page.createEl('a'));
        tap(page, 'mouse');
        tap(page, 'mouse');
        tap(page, 'pen');
        tap();
        expect(show).not.toHaveBeenCalled();
        tap();
        expect(show).toHaveBeenCalledTimes(mobile ? 1 : 0);
        expect(shell.root.hasAttribute('popover')).toBe(mobile);
        expect(cover() !== null).toBe(mobile);
        tap();
        tap();
        expect(hide).toHaveBeenCalledTimes(mobile ? 1 : 0);
        expect(shell.root.hasAttribute('popover')).toBe(false);
        expect(cover()).toBeNull();
        tap();
        tap();
        shell.destroy();
        expect(cover()).toBeNull();
      } finally {
        shell.destroy();
        host.remove();
        document.body.removeClass('is-mobile', 'has-native-chrome');
      }
    },
  );

  it.each(
    (['highlight', 'ink', 'text-note', 'freetext'] as const).flatMap((tool) =>
      ['touch', 'pen'].map((pointerType) => ({ tool, pointerType })),
    ),
  )(
    'keeps $tool while toggling reading mode and controls with $pointerType',
    ({ tool, pointerType }) => {
      vi.useFakeTimers();
      document.body.addClass('is-mobile');
      const host = document.body.createDiv();
      const shell = new ReaderShell(host, vi.fn());
      Object.assign(shell.root, { showPopover: vi.fn(), hidePopover: vi.fn() });
      const tools = shell.configureAnnotationToolbar([], null, false, [tool]);
      tools.setTool(tool);
      const page = shell.documentHost.createDiv();
      const draw = vi.fn();
      page.addEventListener('pointerdown', draw);
      const point = (type: string, x = 120) =>
        page.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
            pointerId: 1,
            pointerType,
            button: 0,
            clientX: x,
            clientY: 100,
            isPrimary: true,
          }),
        );
      const tap = () => {
        point('pointerdown');
        point('pointerup');
      };
      try {
        tap();
        tap();
        expect(shell.root.hasAttribute('popover')).toBe(true);
        expect(tools.tool).toBe(tool);
        tap();
        vi.advanceTimersByTime(400);
        expect(shell.root.hasAttribute('data-reading-controls')).toBe(true);
        tap();
        vi.advanceTimersByTime(400);
        expect(shell.root.hasAttribute('data-reading-controls')).toBe(false);
        if (tool === 'ink') expect(draw).not.toHaveBeenCalled();
        if (tool === 'freetext' || tool === 'text-note') expect(draw).toHaveBeenCalledOnce();
        draw.mockClear();
        tap();
        vi.advanceTimersByTime(400);
        const sidebar = openAnnotationSidebar(shell, []);
        expect(shell.root.hasAttribute('data-reading-controls')).toBe(false);
        tap();
        vi.advanceTimersByTime(400);
        expect(sidebar.isOpen).toBe(false);
        point('pointerdown');
        point('pointermove', 140);
        point('pointerup', 145);
        expect(draw).toHaveBeenCalled();
        tap();
        tap();
        expect(shell.root.hasAttribute('popover')).toBe(false);
        expect(tools.tool).toBe(tool);
        draw.mockClear();
        tap();
        vi.advanceTimersByTime(400);
        expect(draw).toHaveBeenCalledOnce();
        draw.mockClear();
        tap();
        page.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(400);
        if (tool !== 'highlight') expect(draw).not.toHaveBeenCalled();
      } finally {
        shell.destroy();
        host.remove();
        document.body.removeClass('is-mobile');
        vi.useRealTimers();
      }
    },
  );

  it('exposes native menus and dialogs over reading mode and cleans up on exit', async () => {
    document.body.addClass('is-mobile');
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    Object.assign(shell.root, { showPopover: vi.fn(), hidePopover: vi.fn() });
    const menu = document.createElement('div');
    menu.className = 'menu mod-sheet';
    const modal = document.createElement('div');
    modal.className = 'modal-container abyss-documents';
    const showPopover = vi.fn();
    Object.assign(menu, { showPopover });
    Object.assign(modal, { showPopover });
    try {
      shell.setReadingMode(true);
      document.body.append(menu, modal);
      await Promise.resolve();
      expect(showPopover).toHaveBeenCalledTimes(2);
      expect(menu.hasClass('abyss-reader-menu')).toBe(false);
      shell.setReadingMode(false);
      expect(menu.hasAttribute('popover')).toBe(false);
      expect(menu.hasClass('abyss-documents')).toBe(false);
      expect(modal.hasAttribute('popover')).toBe(false);
      expect(modal.hasClass('abyss-documents')).toBe(true);
    } finally {
      shell.destroy();
      host.remove();
      menu.remove();
      modal.remove();
      document.body.removeClass('is-mobile');
    }
  });

  it('turns only on short single touch edge taps and respects the selection, zoom, links, tools and scroll', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    const page = shell.documentHost.createDiv({ attr: { 'data-document-viewport': '' } });
    const content = page.createSpan({ text: 'Test' });
    const link = page.createEl('a', { href: 'https://example.com' });
    const bounds = new DOMRect(200, 40, 400, 700);
    vi.spyOn(shell.documentHost, 'getBoundingClientRect').mockReturnValue(bounds);
    const send = (
      type: string,
      x: number,
      opts: Partial<PointerEvent> = {},
      target: HTMLElement = content,
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const { timeStamp, ...rest } = opts;
      if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
      Object.assign(event, {
        isPrimary: true,
        pointerType: 'touch',
        pointerId: 1,
        button: 0,
        clientX: x,
        clientY: 100,
        ...rest,
      });
      target.dispatchEvent(event);
    };
    const tap = (x: number, opts: Partial<PointerEvent> = {}, target?: HTMLElement) => {
      send('pointerdown', x, opts, target);
      send('pointerup', x, opts, target);
    };
    tap(580);
    shell.setLayout({ pages: 'single', scrolling: 'page-by-page' });
    tap(580);
    tap(220);
    expect(intents).toEqual([{ type: 'next-page' }, { type: 'previous-page' }]);
    intents.length = 0;
    tap(420);
    tap(580, { pointerType: 'mouse' });
    tap(580, { pointerType: 'pen' });
    tap(220, {}, link);
    const isInteractiveMark = vi.fn(() => true);
    shell.configureSurface(shell.features, {
      isInteractiveMark,
      isSelectedEditor: () => false,
      isInactiveLayer: () => false,
      isFocusSink: () => false,
    });
    tap(580);
    expect(isInteractiveMark).toHaveBeenCalledExactlyOnceWith(content, 580, 100);
    shell.configureSurface(shell.features, undefined);
    vi.stubGlobal('visualViewport', { scale: 2 });
    try {
      tap(580);
    } finally {
      vi.unstubAllGlobals();
    }
    send('pointerdown', 580);
    send('pointercancel', 580);
    send('pointerup', 580);
    send('pointerdown', 580);
    send('pointermove', 550);
    send('pointerup', 580);
    send('pointerdown', 580);
    send('pointerdown', 220, { isPrimary: false, pointerId: 2 });
    send('pointerup', 580);
    send('pointerdown', 580);
    send('pointerup', 590, { clientY: 133 });
    expect(intents).toEqual([]);
    send('pointerdown', 580);
    page.dispatchEvent(new Event('scroll'));
    send('pointerup', 580);
    send('pointerdown', 580);
    send('pointerup', 580, { timeStamp: 9e14 });
    expect(intents).toEqual([]);
    document.getSelection()?.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(content);
    document.getSelection()?.addRange(range);
    expect(document.getSelection()?.isCollapsed).toBe(false);
    tap(580);
    document.getSelection()?.removeAllRanges();
    shell.configureAnnotationToolbar([], null).setTool('ink');
    tap(220);
    expect(intents).toEqual([]);
    shell.destroy();
    host.remove();
  });

  it('uses horizontal arrows for page navigation in both scrolling modes', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.setLayout({ pages: 'single', scrolling: 'page-by-page' });

    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }),
    );
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft' }),
    );

    expect(intents).toEqual([{ type: 'next-page' }, { type: 'previous-page' }]);
    intents.length = 0;
    shell.setLayout({ pages: 'single', scrolling: 'continuous' });
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }),
    );
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'ArrowLeft',
        repeat: true,
      }),
    );
    expect(intents).toEqual([{ type: 'next-page' }, { type: 'previous-page' }]);
    shell.destroy();
    host.remove();
  });

  it('scrolls the continuous viewport on vertical repeats and respects controls and modified keys', () => {
    const host = document.body.createDiv();
    const send = vi.fn();
    const shell = new ReaderShell(host, send);
    const view = shell.documentHost.createDiv({
      attr: { 'data-document-viewport': '', tabindex: '-1' },
    });
    const press = (key: string, target: HTMLElement = view, extra: KeyboardEventInit = {}) =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...extra }),
      );
    const textLayer = view.createDiv({ attr: { tabindex: '-1' } });
    textLayer.focus();
    expect(press('ArrowDown', textLayer)).toBe(false);
    textLayer.remove();
    expect(document.activeElement).toBe(view);
    const step = view.scrollTop;
    expect(step).toBeGreaterThan(0);
    expect(press('ArrowDown', view, { repeat: true })).toBe(false);
    expect(view.scrollTop).toBe(2 * step);
    expect(press('ArrowUp')).toBe(false);
    expect(view.scrollTop).toBe(step);
    expect(press('ArrowUp', view, { shiftKey: true })).toBe(true);
    expect(press('ArrowDown', view.createEl('textarea'))).toBe(true);
    expect(press('ArrowRight', view.createEl('input'))).toBe(true);
    expect(press('ArrowRight', view.createEl('button'))).toBe(true);
    expect(press('ArrowUp', shell.root.createDiv({ attr: { 'data-region': 'sidebar' } }))).toBe(
      true,
    );
    shell.setLayout({ pages: 'single', scrolling: 'page-by-page' });
    expect(press('ArrowDown')).toBe(true);
    expect(view.scrollTop).toBe(step);
    expect(send).not.toHaveBeenCalled();
    shell.destroy();
    host.remove();
  });

  it('injects comment suggestions with the current PDF source path', () => {
    const host = document.body.createDiv();
    const suggest = vi.fn(() => [
      { display: 'Note', insertion: '[[Note]]', path: 'Notes/Note.md' },
    ]);
    const shell = new ReaderShell(host, () => undefined, {
      annotationSuggestions: { suggest },
      sourcePath: 'Books/Current.pdf',
    });
    const note = { ...annotation('suggestion'), comment: 'See [[No' };
    shell.openAnnotationEditor({
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      palette: [],
      target: { annotation: note, kind: 'annotation' },
    });
    const comment = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.setSelectionRange(comment.value.length, comment.value.length);
    comment.dispatchEvent(new Event('select', { bubbles: true }));

    expect(suggest).toHaveBeenCalledWith('link', 'No', 'Books/Current.pdf');
    expect(host.querySelector('[role="listbox"]')?.textContent).toBe('Note');
    shell.destroy();
    host.remove();
  });

  it('keeps the synchronized sidebar row selected after the unified editor closes', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const annotation: DocumentAnnotation = {
      identity: { id: asAnnotationId('native-focused'), kind: 'stable' },
      type: 'highlight',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 10, y: 20 } },
      },
      color: '#ffd400',
      selectedText: 'Focused',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: 'Edit me',
      tags: [],
      links: [],
      capabilities: { comment: { available: true } } as DocumentAnnotation['capabilities'],
    };
    const sidebar = shell.openSidebar('annotations', {
      onClose: vi.fn(),
      onOutlineNavigate: vi.fn(),
      onSearchNavigate: vi.fn(),
      onSearchQuery: vi.fn(),
      onTabChange: vi.fn(),
    });
    sidebar.annotationsPanel?.setAnnotations([annotation]);

    shell.openAnnotationEditor({
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      palette: [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      target: { annotation, kind: 'annotation' },
    });

    expect(
      sidebar.annotationsPanel?.root.querySelectorAll(
        '.abyss-annotation-card[aria-current="true"]',
      ),
    ).toHaveLength(1);
    shell.closeAnnotationEditor();
    expect(
      sidebar.annotationsPanel?.root.querySelectorAll(
        '.abyss-annotation-card[aria-current="true"]',
      ),
    ).toHaveLength(1);
    shell.destroy();
    host.remove();
  });

  it('synchronizes native read-only focus unless a resolved row is explicitly preserved', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const annotation: DocumentAnnotation = {
      identity: { id: asAnnotationId('native-readonly-focused'), kind: 'stable' },
      type: 'highlight',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 10, y: 20 } },
      },
      color: '#ffd400',
      selectedText: 'Read-only focus',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: 'Native read-only details',
      tags: [],
      links: [],
      capabilities: { comment: { available: true } } as DocumentAnnotation['capabilities'],
    };
    const sidebar = shell.openSidebar('annotations', {
      onClose: vi.fn(),
      onOutlineNavigate: vi.fn(),
      onSearchNavigate: vi.fn(),
      onSearchQuery: vi.fn(),
      onTabChange: vi.fn(),
    });
    sidebar.annotationsPanel?.setAnnotations([annotation]);

    shell.openAnnotationEditor({
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      palette: [],
      target: { annotation, kind: 'readonly' },
    });

    expect(
      sidebar.annotationsPanel?.root.querySelectorAll(
        '.abyss-annotation-card[aria-current="true"]',
      ),
    ).toHaveLength(1);
    shell.destroy();
    host.remove();
  });

  it('keeps the resolved duplicate row selected when opening read-only details', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const first: DocumentAnnotation = {
      identity: { id: asAnnotationId('duplicate-public-id'), kind: 'stable' },
      type: 'highlight',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 10, y: 20 } },
      },
      color: '#ffd400',
      selectedText: 'First duplicate',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: 'First details',
      tags: [],
      links: [],
      capabilities: { comment: { available: true } } as DocumentAnnotation['capabilities'],
    };
    const second: DocumentAnnotation = {
      ...first,
      anchor: {
        kind: 'fixed-page',
        pageIndex: 1,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 10, y: 20 } },
      },
      comment: 'Second details',
      selectedText: 'Second duplicate',
    };
    const sidebar = shell.openSidebar('annotations', {
      onClose: vi.fn(),
      onOutlineNavigate: vi.fn(),
      onSearchNavigate: vi.fn(),
      onSearchQuery: vi.fn(),
      onTabChange: vi.fn(),
    });
    sidebar.annotationsPanel?.setProjectedAnnotations([
      { annotation: first, key: 'duplicate-first', nativeId: 'native-first', writable: false },
      { annotation: second, key: 'duplicate-second', nativeId: 'native-second', writable: false },
    ]);
    const secondCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="duplicate-second"]',
    );
    if (secondCard == null) throw new Error('Expected the second duplicate card.');
    vi.spyOn(secondCard, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 60, 180, 72));

    const activation = shell.resolveAnnotationActivation('duplicate-second');
    if (activation === null) throw new Error('Expected the second duplicate activation.');
    shell.openAnnotationEditor(
      {
        onClose: vi.fn(),
        onCreate: vi.fn(),
        onDelete: vi.fn(),
        onUpdate: vi.fn(),
        palette: [],
        position: activation.clientPosition,
        target: { annotation: activation.annotation, kind: 'readonly' },
      },
      { preserveResolvedRow: true },
    );

    expect(
      sidebar.annotationsPanel?.root
        .querySelector('.abyss-annotation-card[aria-current="true"]')
        ?.getAttribute('data-annotation-row-id'),
    ).toBe('duplicate-second');
    expect(
      host.querySelector<HTMLElement>('.abyss-annotation-editor-readonly-metadata')?.textContent,
    ).toContain('Second details');
    shell.destroy();
    host.remove();
  });

  it('returns focus to the resolved sidebar row after closing its editor', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const annotation: DocumentAnnotation = {
      identity: { id: asAnnotationId('sidebar-focus-return'), kind: 'stable' },
      type: 'highlight',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 10, y: 20 } },
      },
      color: '#ffd400',
      selectedText: 'Focused from sidebar',
      author: '',
      createdAt: null,
      modifiedAt: null,
      comment: '',
      tags: [],
      links: [],
      capabilities: { comment: { available: true } } as DocumentAnnotation['capabilities'],
    };
    const sidebar = shell.openSidebar('annotations', {
      onClose: vi.fn(),
      onOutlineNavigate: vi.fn(),
      onSearchNavigate: vi.fn(),
      onSearchQuery: vi.fn(),
      onTabChange: vi.fn(),
    });
    sidebar.annotationsPanel?.setProjectedAnnotations([
      { annotation, key: 'sidebar-focus-row', nativeId: 'native-focus', writable: true },
    ]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="sidebar-focus-row"]',
    );
    if (card == null) throw new Error('Expected a sidebar annotation row.');
    expect(sidebar.annotationsPanel?.selectAnnotation('native-focus', false)).toBe(true);
    card.focus();
    openFromSidebar(shell, annotationEditorRequest(annotation), 'sidebar-focus-row');

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).toBe(card);
    shell.destroy();
    host.remove();
  });

  it('lets a sidebar generation replace transient PDF native focus for the same annotation', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const focused = annotation('pdf-then-sidebar-focus');
    const sidebar = openAnnotationSidebar(shell, [focused]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    if (card == null) throw new Error('Expected the sidebar invoker.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    card.focus();
    const nativeFocus = shell.documentHost.createDiv({ cls: 'highlightEditor selectedEditor' });
    nativeFocus.tabIndex = -1;
    nativeFocus.focus();
    openFromSidebar(shell, annotationEditorRequest(focused), 'row-1');

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).toBe(card);
    shell.destroy();
    host.remove();
  });

  it('does not retain sidebar A as the focus return for a newer PDF B generation', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const first = annotation('sidebar-before-pdf-a');
    const second = annotation('sidebar-before-pdf-b');
    const sidebar = openAnnotationSidebar(shell, [first, second]);
    const firstCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    if (firstCard == null) throw new Error('Expected the first sidebar invoker.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    firstCard.focus();
    openFromSidebar(shell, annotationEditorRequest(first), 'row-1');
    shell.openAnnotationEditor(annotationEditorRequest(second));

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).not.toBe(firstCard);
    shell.destroy();
    host.remove();
  });

  it('keeps a click-away target after sidebar ownership replaces an earlier PDF generation', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const external = shell.root.createEl('button');
    const focused = annotation('pdf-sidebar-click-away');
    const sidebar = openAnnotationSidebar(shell, [focused]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    if (card == null) throw new Error('Expected the sidebar invoker.');
    shell.documentHost.focus();
    shell.openAnnotationEditor(annotationEditorRequest(focused));
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    card.focus();
    openFromSidebar(shell, annotationEditorRequest(focused), 'row-1');
    external.focus();

    external.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));

    expect(document.activeElement).toBe(external);
    shell.destroy();
    host.remove();
  });

  it('lets a newer sidebar generation replace the older owned focus return', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const first = annotation('sidebar-return-a');
    const second = annotation('sidebar-return-b');
    const sidebar = openAnnotationSidebar(shell, [first, second]);
    const firstCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    const secondCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-2"]',
    );
    if (firstCard == null || secondCard == null) throw new Error('Expected both sidebar invokers.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    firstCard.focus();
    openFromSidebar(shell, annotationEditorRequest(first), 'row-1');
    sidebar.annotationsPanel?.selectAnnotation('native-2', false);
    secondCard.focus();
    openFromSidebar(shell, annotationEditorRequest(second), 'row-2');

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).toBe(secondCard);
    shell.destroy();
    host.remove();
  });

  it('does not replace a newer Escape focus target with the sidebar invoker', () => {
    const host = document.body.createDiv();
    const newerFocus = document.body.createEl('button');
    const shell = new ReaderShell(host);
    const focused = annotation('escape-newer-focus');
    const sidebar = openAnnotationSidebar(shell, [focused]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    if (card == null) throw new Error('Expected a sidebar invoker.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    newerFocus.focus();
    openFromSidebar(shell, annotationEditorRequest(focused), 'row-1');

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).toBe(newerFocus);
    expect(card.getAttribute('aria-current')).toBe('true');
    shell.destroy();
    newerFocus.remove();
    host.remove();
  });

  it('does not return PDF-origin editor focus to an incidental synchronized sidebar row', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const focused = annotation('pdf-origin-focus');
    const sidebar = openAnnotationSidebar(shell, [focused]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    if (card == null) throw new Error('Expected a synchronized sidebar row.');
    shell.documentHost.focus();

    shell.openAnnotationEditor(annotationEditorRequest(focused));
    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).not.toBe(card);
    expect(card.getAttribute('aria-current')).toBe('true');
    shell.destroy();
    host.remove();
  });

  it('keeps an external click-away target focused without clearing the selected row', () => {
    const host = document.body.createDiv();
    const external = document.body.createEl('button');
    const shell = new ReaderShell(host);
    const focused = annotation('click-away-focus');
    const sidebar = openAnnotationSidebar(shell, [focused]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-1"]',
    );
    if (card == null) throw new Error('Expected a sidebar invoker.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    openFromSidebar(shell, annotationEditorRequest(focused), 'row-1');
    external.focus();

    external.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));

    expect(document.activeElement).toBe(external);
    expect(card.getAttribute('aria-current')).toBe('true');
    shell.destroy();
    external.remove();
    host.remove();
  });

  it('does not focus or clear a newer selected row when the owned sidebar row changes', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const first = annotation('changed-row-first');
    const second = annotation('changed-row-second');
    const sidebar = openAnnotationSidebar(shell, [first, second]);
    const secondCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-row-id="row-2"]',
    );
    if (secondCard == null) throw new Error('Expected the newer selected row.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    shell.documentHost.focus();
    openFromSidebar(shell, annotationEditorRequest(first), 'row-1');
    sidebar.annotationsPanel?.selectAnnotation('native-2', false);
    expect(
      sidebar.annotationsPanel?.root
        .querySelector('.abyss-annotation-card[aria-current="true"]')
        ?.getAttribute('data-annotation-row-id'),
    ).toBe('row-2');

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(document.activeElement).not.toBe(secondCard);
    expect(
      sidebar.annotationsPanel?.root
        .querySelector('.abyss-annotation-card[aria-current="true"]')
        ?.getAttribute('data-annotation-row-id'),
    ).toBe('row-2');
    shell.destroy();
    host.remove();
  });

  it('does not let a closing sidebar editor disturb a synchronously opened newer sidebar editor', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const first = annotation('sidebar-generation-first');
    const second = annotation('sidebar-generation-second');
    const sidebar = openAnnotationSidebar(shell, [first, second]);
    const secondCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-row-id="row-2"]',
    );
    if (secondCard == null) throw new Error('Expected the newer sidebar invoker.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    shell.documentHost.focus();
    openFromSidebar(
      shell,
      annotationEditorRequest(first, () => {
        sidebar.annotationsPanel?.selectAnnotation('native-2', false);
        openFromSidebar(shell, annotationEditorRequest(second), 'row-2');
      }),
      'row-1',
    );

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(shell.annotationEditorOpen).toBe(true);
    expect(document.activeElement).not.toBe(secondCard);
    expect(
      sidebar.annotationsPanel?.root
        .querySelector('.abyss-annotation-card[aria-current="true"]')
        ?.getAttribute('data-annotation-row-id'),
    ).toBe('row-2');
    shell.destroy();
    host.remove();
  });

  it('does not let a closing sidebar editor disturb a synchronously opened PDF editor', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const first = annotation('sidebar-to-pdf-first');
    const second = annotation('sidebar-to-pdf-second');
    const sidebar = openAnnotationSidebar(shell, [first, second]);
    const secondCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-row-id="row-2"]',
    );
    if (secondCard == null) throw new Error('Expected the PDF-synchronized row.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    shell.documentHost.focus();
    openFromSidebar(
      shell,
      annotationEditorRequest(first, () => {
        shell.openAnnotationEditor(annotationEditorRequest(second));
      }),
      'row-1',
    );

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(shell.annotationEditorOpen).toBe(true);
    expect(document.activeElement).not.toBe(secondCard);
    expect(
      sidebar.annotationsPanel?.root
        .querySelector('.abyss-annotation-card[aria-current="true"]')
        ?.getAttribute('data-annotation-row-id'),
    ).toBe('row-2');
    shell.destroy();
    host.remove();
  });

  it('does not restore a removed sidebar invoker after its editor closes', () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const removed = annotation('removed-sidebar-row');
    const sidebar = openAnnotationSidebar(shell, [removed]);
    const card = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
      '[data-annotation-row-id="row-1"]',
    );
    if (card == null) throw new Error('Expected the removable sidebar invoker.');
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    shell.documentHost.focus();
    openFromSidebar(shell, annotationEditorRequest(removed), 'row-1');
    sidebar.annotationsPanel?.setProjectedAnnotations([]);

    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));

    expect(card.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(card);
    expect((document.activeElement as HTMLElement | null)?.isConnected).toBe(true);
    shell.destroy();
    host.remove();
  });

  it('focuses the adjacent roving card after a sidebar-owned annotation is deleted', () => {
    for (const scenario of [
      { deletedIndex: 1, expectedRowId: 'row-3' },
      { deletedIndex: 2, expectedRowId: 'row-2' },
    ]) {
      const host = document.body.createDiv();
      const shell = new ReaderShell(host);
      const annotations = [
        annotation('delete-first'),
        annotation('delete-second'),
        annotation('delete-last'),
      ];
      const sidebar = openAnnotationSidebar(shell, annotations);
      const deletedRowId = `row-${String(scenario.deletedIndex + 1)}`;
      const deletedCard = sidebar.annotationsPanel?.root.querySelector<HTMLButtonElement>(
        `.abyss-annotation-card[data-annotation-row-id="${deletedRowId}"]`,
      );
      if (deletedCard == null) throw new Error('Expected the deleted sidebar invoker.');
      sidebar.annotationsPanel?.selectAnnotation(`native-${String(scenario.deletedIndex + 1)}`);
      openFromSidebar(
        shell,
        annotationEditorRequest(annotations[scenario.deletedIndex] as DocumentAnnotation),
        deletedRowId,
      );
      const popoverControl = host.querySelector<HTMLButtonElement>(
        '[data-action="delete-annotation"]',
      );
      popoverControl?.focus();

      sidebar.annotationsPanel?.setProjectedAnnotations(
        annotations
          .map((value, index) => ({
            annotation: value,
            key: `row-${String(index + 1)}`,
            nativeId: `native-${String(index + 1)}`,
            writable: true,
          }))
          .filter((_, index) => index !== scenario.deletedIndex),
      );
      shell.closeAnnotationEditor();

      expect(deletedCard.isConnected).toBe(false);
      expect(document.activeElement?.getAttribute('data-annotation-row-id')).toBe(
        scenario.expectedRowId,
      );
      expect(
        sidebar.annotationsPanel?.root.querySelectorAll('.abyss-annotation-card[tabindex="0"]'),
      ).toHaveLength(1);
      expect(
        sidebar.annotationsPanel?.root.querySelector('.abyss-annotation-card[aria-current="true"]'),
      ).toBeNull();
      shell.destroy();
      host.remove();
    }
  });

  it('does not steal focus chosen after a sidebar editor opened', () => {
    const host = document.body.createDiv();
    const newerFocus = document.body.createEl('button');
    const shell = new ReaderShell(host);
    const focused = annotation('newer-focus-target');
    const sidebar = openAnnotationSidebar(shell, [focused]);
    sidebar.annotationsPanel?.selectAnnotation('native-1', false);
    openFromSidebar(shell, annotationEditorRequest(focused), 'row-1');
    newerFocus.focus();

    shell.closeAnnotationEditor();

    expect(document.activeElement).toBe(newerFocus);
    shell.destroy();
    newerFocus.remove();
    host.remove();
  });

  it('keeps a dismissed selection draft visible and retryable in the unified editor', async () => {
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    const onCreate = vi
      .fn<AnnotationEditorPopoverRequest['onCreate']>()
      .mockResolvedValueOnce('dismissed')
      .mockResolvedValueOnce('created');
    const request: AnnotationEditorPopoverRequest = {
      onClose: vi.fn(),
      onCreate,
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      palette: [
        { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
        { color: '#5fb236', meaning: 'Definition', name: 'Green' },
      ],
      target: { kind: 'selection', selection: selection() },
    };
    const opened = shell.openAnnotationEditor(request);

    expect(opened).toBe(true);
    const comment = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected the unified comment field.');
    comment.value = 'Keep this draft';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(onCreate).toHaveBeenCalledOnce();
    });
    expect(comment.value).toBe('Keep this draft');
    const editor = host.querySelector<HTMLElement>('[data-annotation-editor-popover]');
    expect(editor).not.toBeNull();

    host.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    await vi.waitFor(() => {
      expect(onCreate).toHaveBeenCalledTimes(2);
    });
    expect(onCreate.mock.calls[1]?.[0]).toMatchObject({
      color: '#5fb236',
      comment: 'Keep this draft',
    });
    expect(host.querySelector<HTMLElement>('[data-annotation-editor-popover]')).toBe(editor);
    expect(editor?.isConnected).toBe(true);
    expect(editor?.hidden).toBe(false);

    shell.destroy();
    host.remove();
  });

  it('adds a minimal annotation toolbar only after document capabilities are known', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    expect(shell.annotationToolbar).toBeNull();
    shell.setQuickHighlightState({ armed: true, color: '#5fb236' });

    shell.configureAnnotationToolbar(
      [
        { color: '#ffd400', meaning: 'Key idea', name: 'Yellow' },
        { color: '#5fb236', meaning: 'Definition', name: 'Green' },
      ],
      null,
    );
    expect(shell.annotationToolbar).toMatchObject({ color: '#5fb236', tool: 'highlight' });
    shell.annotationToolbar?.root
      .querySelector<HTMLButtonElement>('[data-annotation-tool="ink"]')
      ?.click();

    expect(intents).toContainEqual({ color: '#ffd400', type: 'set-annotation-tool', tool: 'ink' });
    shell.destroy();
    host.remove();
  });

  it('keeps undo and redo reader-scoped and ignores focused text controls', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar([], null);
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'z' }),
    );
    const input = shell.root.createEl('textarea');
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'z' }));
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'Z', shiftKey: true }),
    );
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'f' }),
    );

    expect(intents).toEqual([
      { type: 'undo-annotation' },
      { type: 'redo-annotation' },
      { tab: 'search', type: 'open-sidebar' },
    ]);
    shell.destroy();
    host.remove();
  });

  it('hosts the unified selection editor and gives its Escape handling precedence', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const closeReasons: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar(
      [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      null,
    );
    shell.openAnnotationEditor({
      onClose: (reason) => closeReasons.push(reason),
      onCreate: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      palette: [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      target: { kind: 'selection', selection: selection() },
    });

    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(closeReasons).toEqual(['escape']);
    expect(intents).toEqual([]);
    shell.destroy();
    host.remove();
  });

  it('reflects Quick Highlight state and lets Escape disarm it', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar(
      [{ color: '#ffd400', meaning: 'Key idea', name: 'Yellow' }],
      null,
    );

    shell.setQuickHighlightState({ armed: true, color: '#ffd400' });
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(
      shell.annotationToolbar?.root
        .querySelector('[data-annotation-tool="highlight"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(intents).toEqual([{ tool: 'select', type: 'set-annotation-tool' }]);
    shell.destroy();
    host.remove();
  });

  it('lets a descendant comment surface consume Escape before Quick Highlight', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar([], null);
    shell.setQuickHighlightState({ armed: true, color: '#ffd400' });
    const comment = shell.root.createDiv({ cls: 'abyss-annotation-editor-popover' });
    const textarea = comment.createEl('textarea');
    textarea.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      comment.remove();
    });

    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(comment.isConnected).toBe(false);
    expect(intents).toEqual([]);
    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );
    expect(intents).toEqual([{ tool: 'select', type: 'set-annotation-tool' }]);
    shell.destroy();
    host.remove();
  });

  it.each(['fit', 'highlight'])(
    'consumes only the Escape closing %s and accepts a second press before the next frame',
    (control) => {
      const host = document.body.createDiv();
      const intents: unknown[] = [];
      const shell = new ReaderShell(host, (intent) => intents.push(intent));
      shell.configureAnnotationToolbar([], null);
      shell.setQuickHighlightState({ armed: true, color: '#ffd400' });
      shell.setLayout({ pages: 'single', scrolling: 'page-by-page' });
      const shown = vi.spyOn(Menu.prototype, 'showAtPosition').mockReturnThis();
      const trigger = shell.root.querySelector<HTMLButtonElement>(
        `[data-control="${control}"],[data-annotation-tool="${control}"]`,
      );
      if (trigger === null) throw new Error('Expected a menu trigger.');
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      const menu = shown.mock.contexts[0] as Menu | undefined;
      if (menu === undefined) throw new Error('Expected an open reader menu.');
      let menuOpen = true;
      const nativeMenuEscape = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape' || !menuOpen) return;
        menuOpen = false;
        // Obsidian's menu scope calls hide with the original keyboard event
        // at window capture, before the reader sees that same event.
        (menu.hide as (event: KeyboardEvent) => Menu).call(menu, event);
      };
      window.addEventListener('keydown', nativeMenuEscape, true);
      try {
        const closingEscape = new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        });
        trigger.dispatchEvent(closingEscape);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(intents).toEqual([]);
        // Subsequent independent keys work without running a frame or timer.
        shell.documentHost.dispatchEvent(
          new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }),
        );
        expect(intents).toEqual([{ type: 'next-page' }]);
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Escape',
          }),
        );
        expect(intents).toEqual([
          { type: 'next-page' },
          { tool: 'select', type: 'set-annotation-tool' },
        ]);
        expect(closingEscape.defaultPrevented).toBe(true);
      } finally {
        window.removeEventListener('keydown', nativeMenuEscape, true);
        shell.destroy();
        host.remove();
      }
    },
  );

  it('keeps Quick Highlight armed for Escape dispatched at the reader while its owned menu is open', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar([], null);
    shell.setQuickHighlightState({ armed: true, color: '#ffd400' });
    const trigger = shell.root.createEl('button');
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-haspopup', 'menu');
    const menu = document.body.createDiv({ cls: 'menu' });
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue({
      bottom: 80,
      height: 40,
      left: 40,
      right: 120,
      top: 40,
      width: 80,
      x: 40,
      y: 40,
      toJSON: () => undefined,
    });
    const escape = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });

    shell.documentHost.dispatchEvent(escape);

    expect(escape.defaultPrevented).toBe(false);
    expect(intents).toEqual([]);
    menu.remove();
    shell.destroy();
    host.remove();
  });

  it('disarms Quick Highlight when only a hidden stale Obsidian menu remains', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar([], null);
    shell.setQuickHighlightState({ armed: true, color: '#ffd400' });
    const menu = document.body.createDiv({ cls: 'menu' });
    menu.hidden = true;

    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(intents).toEqual([{ tool: 'select', type: 'set-annotation-tool' }]);
    menu.remove();
    shell.destroy();
    host.remove();
  });

  it('disarms Quick Highlight while an unrelated visible Obsidian menu is open', () => {
    const host = document.body.createDiv();
    const intents: unknown[] = [];
    const shell = new ReaderShell(host, (intent) => intents.push(intent));
    shell.configureAnnotationToolbar([], null);
    shell.setQuickHighlightState({ armed: true, color: '#ffd400' });
    const unrelatedMenu = document.body.createDiv({ cls: 'menu' });
    vi.spyOn(unrelatedMenu, 'getBoundingClientRect').mockReturnValue({
      bottom: 80,
      height: 40,
      left: 40,
      right: 120,
      top: 40,
      width: 80,
      x: 40,
      y: 40,
      toJSON: () => undefined,
    });

    shell.documentHost.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(intents).toEqual([{ tool: 'select', type: 'set-annotation-tool' }]);
    unrelatedMenu.remove();
    shell.destroy();
    host.remove();
  });
  it('starts with the sidebar absent from layout', () => {
    const host = createDiv();

    const shell = new ReaderShell(host);

    expect(shell.root.hasAttribute('data-abyss-document')).toBe(true);
    expect(shell.root.getAttribute('data-reading-profile')).toBe('default');
    expect(shell.root.querySelector('[data-region="toolbar"]')).not.toBeNull();
    expect(shell.root.querySelector('[data-region="document"]')).toBe(shell.documentHost);
    expect(shell.root.querySelector('[data-region="sidebar"]')).toBeNull();
    shell.root.querySelector<HTMLButtonElement>('[data-control="sidebar"]')?.click();
  });

  it('inserts the lazy sidebar before the PDF document when it is first opened', () => {
    const shell = new ReaderShell(createDiv());
    const callbacks = {
      onClose: () => undefined,
      onOutlineNavigate: () => undefined,
      onSearchNavigate: () => undefined,
      onSearchQuery: () => undefined,
      onTabChange: () => undefined,
    };

    const firstSidebar = shell.openSidebar('outline', callbacks);
    const reopenedSidebar = shell.openSidebar('annotations', callbacks);

    const body = shell.root.querySelector('.abyss-reader-body');
    expect(reopenedSidebar).toBe(firstSidebar);
    expect(
      Array.from(body?.children ?? []).map((node) => (node as HTMLElement).dataset['region']),
    ).toEqual(['sidebar', 'document']);
    shell.destroy();
  });

  it('removes only its owned reader root when destroyed', () => {
    const host = createDiv();
    const sibling = createDiv();
    host.append(sibling);
    const shell = new ReaderShell(host);

    shell.destroy();
    shell.destroy();
    const cleanup = shell.onThemeChange(() => undefined);
    cleanup();

    expect(Array.from(host.children)).toEqual(expect.arrayContaining([sibling]));
    expect(host.contains(shell.root)).toBe(false);
  });

  it('observes theme changes in its owner document and disconnects on destroy', async () => {
    const host = createDiv();
    host.doc.body.addClass('theme-light');
    const shell = new ReaderShell(host);
    const onThemeChange = vi.fn();
    const cleanup = shell.onThemeChange(onThemeChange);
    cleanup();
    cleanup();
    shell.onThemeChange(onThemeChange);

    host.doc.body.addClass('task-6-unrelated-theme-marker');
    await new Promise((resolve) => host.win.setTimeout(resolve, 0));
    expect(onThemeChange).not.toHaveBeenCalled();

    host.doc.body.removeClass('theme-light');
    host.doc.body.addClass('theme-dark');
    await vi.waitFor(() => {
      expect(onThemeChange).toHaveBeenCalledWith('dark');
    });
    shell.destroy();
    onThemeChange.mockClear();
    host.doc.body.removeClass('theme-dark');
    host.doc.body.addClass('theme-light');
    await new Promise((resolve) => host.win.setTimeout(resolve, 0));

    expect(onThemeChange).not.toHaveBeenCalled();
  });

  it('returns focus to the PDF when the reading toolbar hides behind the sidebar', () => {
    document.body.addClass('is-mobile');
    const host = document.body.createDiv();
    const shell = new ReaderShell(host);
    Object.assign(shell.root, { showPopover: vi.fn(), hidePopover: vi.fn() });
    try {
      shell.setReadingMode(true);
      shell.readingTap(1);
      expect(shell.root.hasAttribute('data-reading-controls')).toBe(true);
      shell.readingTap(2);
      expect(shell.root.hasAttribute('popover')).toBe(false);
      shell.setReadingMode(true);
      // The mock showPopover does not override the browser's hidden popover rule.
      shell.root.style.display = 'flex';
      shell.root.toggleAttribute('data-reading-controls', true);
      shell.toolbar.sidebarButton.focus();
      const sidebar = openAnnotationSidebar(shell, [annotation('sidebar')]);
      sidebar.close();
      expect(document.activeElement).toBe(shell.documentHost);
    } finally {
      shell.destroy();
      host.remove();
      document.body.removeClass('is-mobile');
    }
  });

  it('returns focus to the invoking toolbar control after the sidebar closes', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const shell = new ReaderShell(host, (intent) => {
      if (intent.type !== 'toggle-sidebar') return;
      shell.openSidebar('outline', {
        onClose: () => undefined,
        onOutlineNavigate: () => undefined,
        onSearchNavigate: () => undefined,
        onSearchQuery: () => undefined,
        onTabChange: () => undefined,
      });
    });
    const toggle = shell.root.querySelector<HTMLButtonElement>('[data-control="sidebar"]');
    if (toggle === null) throw new Error('Expected the sidebar toggle.');
    toggle.focus();
    toggle.click();
    expect(shell.sidebar?.root.querySelector('[data-action="close-sidebar"]')).toBeNull();
    shell.sidebar?.root.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
    );
    expect(shell.sidebar?.isOpen).toBe(false);

    expect(shell.root.doc.activeElement).toBe(toggle);
    shell.destroy();
    host.remove();
  });

  it('announces reader changes through one polite live region', () => {
    vi.useFakeTimers();
    const shell = new ReaderShell(createDiv());

    shell.announce('Page 2 of 3');
    vi.advanceTimersByTime(200);

    const regions = shell.root.querySelectorAll('[role="status"][aria-live="polite"]');
    expect(regions).toHaveLength(1);
    expect(regions[0]?.textContent).toBe('Page 2 of 3');
    shell.destroy();
    vi.useRealTimers();
  });

  it('applies a bounded stored desktop sidebar width without opening it', () => {
    const shell = new ReaderShell(createDiv(), () => undefined, { sidebarWidth: 900 });

    expect(shell.sidebar).toBeNull();
    expect(shell.root.style.getPropertyValue('--abyss-reader-sidebar-width')).toBe('480px');
    shell.destroy();
  });
});

it('dismisses annotation details before the sidebar when Escape starts on a card', () => {
  const host = document.body.createDiv();
  const shell = new ReaderShell(host);
  const item = annotation('details');
  const sidebar = openAnnotationSidebar(shell, [item]);
  const card = sidebar.root.querySelector<HTMLButtonElement>('.abyss-annotation-card');
  if (card === null) throw new Error('Missing annotation card');
  card.focus();
  shell.openAnnotationEditor(annotationEditorRequest(item));
  card.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
  expect(shell.annotationEditorOpen).toBe(false);
  expect(sidebar.isOpen).toBe(true);
  card.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
  expect(sidebar.isOpen).toBe(false);
  shell.destroy();
  host.remove();
});

it('avoids subtracting the mobile keyboard twice from a resized Obsidian leaf', () => {
  const host = document.body.createDiv({ cls: 'view-content' });
  document.body.classList.add('is-mobile');
  let resize = (): void => {
    throw new Error('Missing host observer');
  };
  const disconnect = vi.fn();
  const observe = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  const shell = new ReaderShell(host);
  try {
    const bottom = window.innerHeight - 300;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 76, 390, bottom - 76));
    host.style.setProperty('--keyboard-height', '300px');
    host.style.paddingBottom = '300px';
    host.style.paddingTop = '12px';
    expect(observe).toHaveBeenCalledWith(host);
    resize();
    expect(shell.root.style.minHeight).toBe(`${bottom - 88}px`);
    host.style.paddingBottom = '0px';
    resize();
    expect(shell.root.style.minHeight).toBe('');
    expect(shell.root.style.getPropertyValue('--abyss-reserved')).toBe('300px');
    host.style.paddingBottom = '300px';
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 76, 390, window.innerHeight - 76),
    );
    resize();
    expect(shell.root.style.minHeight).toBe('');
  } finally {
    shell.destroy();
    host.remove();
    document.body.classList.remove('is-mobile');
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalled();
});

it('tracks keyboard changes without ResizeObserver and disconnects on unload', async () => {
  const host = document.body.createDiv();
  const html = host.doc.documentElement;
  const previous = html.style.getPropertyValue('--keyboard-height');
  document.body.classList.add('is-mobile');
  vi.stubGlobal('ResizeObserver', undefined);
  const shell = new ReaderShell(host);
  try {
    const bottom = window.innerHeight - 300;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 76, 390, bottom - 76));
    host.style.setProperty('--keyboard-height', '300px');
    host.style.paddingBottom = '300px';
    host.style.paddingTop = '12px';
    html.style.setProperty('--keyboard-height', '300px');
    await vi.waitFor(() => {
      expect(shell.root.style.minHeight).toBe(`${bottom - 88}px`);
    });
    shell.destroy();
    host.style.paddingBottom = '0px';
    html.style.setProperty('--keyboard-height', '0px');
    await Promise.resolve();
    expect(shell.root.style.minHeight).toBe(`${bottom - 88}px`);
  } finally {
    shell.destroy();
    host.remove();
    html.style.setProperty('--keyboard-height', previous);
    document.body.classList.remove('is-mobile');
    vi.unstubAllGlobals();
  }
});

it('enters reading mode from an embedded reader and toggles the toolbar only in reading mode', () => {
  document.body.addClass('is-mobile');
  const host = document.body.createDiv(),
    shell = new ReaderShell(host);
  Object.assign(shell.root, { showPopover: vi.fn(), hidePopover: vi.fn() });
  try {
    shell.readingTap(1);
    expect(shell.root.hasAttribute('data-reading-controls')).toBe(false);
    shell.readingTap(2);
    expect(shell.root.hasAttribute('popover')).toBe(true);
    shell.readingTap(1);
    expect(shell.root.hasAttribute('data-reading-controls')).toBe(true);
    shell.readingTap(1);
    expect(shell.root.hasAttribute('data-reading-controls')).toBe(false);
    shell.readingTap(2);
    expect(shell.root.hasAttribute('popover')).toBe(false);
  } finally {
    shell.destroy();
    host.remove();
    document.body.removeClass('is-mobile');
  }
});
