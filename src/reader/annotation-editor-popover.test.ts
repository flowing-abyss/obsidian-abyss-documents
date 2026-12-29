import type * as ObsidianModule from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { TextSelection } from '../document-core/annotation-interaction.js';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { asAnnotationId } from '../document-core/annotations.js';
import type { AnnotationPaletteEntry } from '../settings.js';
import {
  AnnotationEditorPopover,
  type AnnotationEditorUpdate,
} from './annotation-editor-popover.js';
import type { Translate } from './translation.js';

const iconMocks = vi.hoisted(() => ({ setIcon: vi.fn(), setTooltip: vi.fn() }));

vi.mock('obsidian', async (importOriginal) => {
  const original: typeof ObsidianModule = await importOriginal();
  return { ...original, setIcon: iconMocks.setIcon, setTooltip: iconMocks.setTooltip };
});

const palette: readonly AnnotationPaletteEntry[] = [
  { color: '#ffd400', meaning: 'Important', name: 'Yellow' },
  { color: '#5fb236', meaning: 'Question', name: 'Green' },
];

const annotationTargets = {
  isSelectedEditor: (element: Element) => element.closest('.selectedEditor') !== null,
  isInactiveLayer: (element: Element) => element.matches('.disabled.nonEditing'),
  isFocusSink: () => false,
};

function editableAnnotation(overrides: Partial<DocumentAnnotation> = {}): DocumentAnnotation {
  const available = { available: true } as const;
  return {
    anchor: {
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'point', point: { x: 20, y: 30 } },
      kind: 'fixed-page',
      pageIndex: 0,
    },
    author: '',
    capabilities: {
      color: available,
      comment: available,
      conversions: { highlight: available, underline: available, strikeout: available },
      deletion: available,
      geometry: available,
      metadata: available,
    },
    color: '#ffd400',
    comment: 'Reader prose #Important [[Concept]]',
    createdAt: null,
    identity: { id: asAnnotationId('annotation-1'), kind: 'stable' },
    links: ['Concept'],
    modifiedAt: null,
    selectedText: 'Selected passage',
    tags: ['Important'],
    type: 'highlight',
    ...overrides,
  };
}

function editorRequest(target: Parameters<AnnotationEditorPopover['open']>[0]['target']) {
  return {
    onClose: vi.fn(),
    onCreate: vi.fn(),
    onDelete: vi.fn(),
    onUpdate: vi.fn(),
    palette,
    position: { x: 40, y: 60 },
    target,
  };
}

function selection(): TextSelection {
  const rect = { bottom: 36, height: 16, left: 10, right: 70, top: 20, width: 60 };
  return {
    clientRect: rect,
    clientRects: [rect],
    input: 'pointer',
    pageIndex: 0,
    text: 'Selected passage',
    token: 'selection-1',
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly reject: (reason: unknown) => void;
  readonly resolve: (value: T) => void;
} {
  let reject!: (reason: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next, fail) => {
    reject = fail;
    resolve = next;
  });
  return { promise, reject, resolve };
}

function editComment(popover: AnnotationEditorPopover, value: string): void {
  const input = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
  if (input === null) throw new Error('Expected comment field.');
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('AnnotationEditorPopover', () => {
  it('keeps the annotation controls mounted and ignores a late translation when touch handles move', async () => {
    vi.useFakeTimers();
    try {
      const popover = new AnnotationEditorPopover(document.body.createDiv());
      const first = deferred<{ text: string; alternatives: string[] }>();
      const translate = vi
        .fn<Translate>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ text: '<b>Ouvrage</b>', alternatives: ['livre', 'volume'] });
      popover.translation.service = {
        translate,
        settings: () => ({ enabled: true, targetLanguage: 'fr' }),
      };
      const show = (token: string): void => {
        popover.open(
          editorRequest({
            kind: 'selection',
            selection: { ...selection(), token, text: token, adjustable: true },
          }),
        );
      };
      show('initial');
      const control = popover.element.querySelector('textarea');
      await vi.advanceTimersByTimeAsync(250);
      show('adjusted');
      show('final');
      await vi.advanceTimersByTimeAsync(250);
      expect(translate).toHaveBeenCalledTimes(2);
      expect(translate.mock.calls[0]?.[2].aborted).toBe(true);
      first.resolve({ text: 'obsolete', alternatives: [] });
      await vi.advanceTimersByTimeAsync(1);
      expect(popover.translation.element.textContent).toBe('<b>Ouvrage</b>livre · volume');
      expect(popover.translation.element.querySelector('b')).toBeNull();
      const lines = Array.from(popover.translation.element.children);
      expect(lines).toHaveLength(2);
      const intercept = vi.fn((event: Event) => {
        event.preventDefault();
      });
      popover.element.addEventListener('copy', intercept);
      popover.element.addEventListener('cut', intercept);
      for (const line of lines) {
        for (const type of ['pointerdown', 'copy', 'cut']) {
          const event = new Event(type, { bubbles: true, cancelable: true });
          line.dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
        }
      }
      expect(intercept).not.toHaveBeenCalled();
      expect(popover.isOpen).toBe(true);
      expect(translate).toHaveBeenCalledTimes(2);
      expect(popover.element.querySelector('textarea')).toBe(control);
      popover.open(editorRequest({ kind: 'annotation', annotation: editableAnnotation() }));
      expect(popover.translation.element.textContent).toBe('');
      popover.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('contains failures and oversized selections inside the current panel without disclosing text', async () => {
    const popover = new AnnotationEditorPopover(document.body.createDiv());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const translate = vi.fn().mockRejectedValue(new Error('Sensitive'));
    popover.translation.service = {
      translate,
      settings: () => ({ enabled: true, targetLanguage: 'ru' }),
    };
    for (const text of ['Sensitive', 'x'.repeat(5001)]) {
      popover.open(editorRequest({ kind: 'selection', selection: { ...selection(), text } }));
      await vi.waitFor(() => {
        expect(popover.translation.element.textContent).toBe(
          text.length > 5000 ? 'Select up to 5,000 characters.' : 'Translation unavailable.',
        );
      });
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Sensitive');
    expect(popover.isOpen).toBe(true);
    popover.destroy();
  });

  it('drops skipped read-only translations and deactivates pending results without clearing the range', async () => {
    const popover = new AnnotationEditorPopover(document.body.createDiv());
    const selectionRange = document.getSelection();
    if (selectionRange === null) throw new Error('Missing selection');
    const remove = vi.spyOn(selectionRange, 'removeAllRanges');
    const settings = { enabled: true, targetLanguage: 'en' };
    popover.translation.service = {
      translate: vi.fn().mockResolvedValue(null),
      settings: () => settings,
    };
    const show = (): void => {
      popover.open(
        editorRequest({ kind: 'selection', selection: selection(), translationOnly: true }),
      );
    };
    show();
    await vi.waitFor(() => {
      expect(popover.isOpen).toBe(false);
    });
    show();
    settings.enabled = false;
    popover.translation.refresh();
    expect(popover.isOpen).toBe(false);
    settings.enabled = true;
    show();
    popover.translation.setActive(false);
    expect(popover.isOpen).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    popover.destroy();
  });
  it('keeps controls above the first selected line as a delayed result expands upward', async () => {
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 700));
    const editor = new AnnotationEditorPopover(host);
    const translate = vi.fn<Translate>().mockResolvedValue({ text: 'texte', alternatives: [] });
    editor.translation.service = {
      translate,
      settings: () => ({ enabled: true, targetLanguage: 'fr' }),
    };
    const result = editor.translation.element;
    vi.spyOn(result, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 250, result.hasChildNodes() ? 80 : 0),
    );
    vi.spyOn(editor.element, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 270, result.hasChildNodes() ? 220 : 140),
    );
    const first = new DOMRect(40, 400, 300, 20);
    const last = new DOMRect(40, 610, 140, 20);
    editor.open(
      editorRequest({
        kind: 'selection',
        selection: { ...selection(), text: 'The science of\nreading', clientRects: [first, last] },
      }),
    );
    const top = Number.parseFloat(editor.element.style.top);
    expect(top + 140).toBeLessThan(400);
    await vi.waitFor(() => {
      expect(result.textContent).toBe('texte');
    });
    expect(translate.mock.calls[0]?.[0]).toBe('The science of reading');
    expect(editor.element.hasAttribute('data-translate-up')).toBe(true);
    expect(Number.parseFloat(editor.element.style.top) + 80).toBe(top);
    editor.destroy();
    host.remove();
  });
  it('switches one text mark in place without dropping the pending comment or accepting a failed switch', () => {
    const popover = new AnnotationEditorPopover(document.body.createDiv());
    const annotation = editableAnnotation();
    const request = editorRequest({ kind: 'annotation', annotation });
    popover.open(request);
    const buttons = Array.from(
      popover.element.querySelectorAll<HTMLButtonElement>('[data-text-style]'),
    );
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Highlight',
      'Underline',
      'Strikethrough',
    ]);
    editComment(popover, 'Привет');
    buttons[1]?.click();
    expect(request.onUpdate).toHaveBeenLastCalledWith({
      annotations: [annotation],
      textStyle: 'underline',
    });
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('true');
    request.onUpdate.mockReturnValueOnce(false);
    buttons[2]?.click();
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(popover.element.querySelector('textarea')?.value).toBe('Привет');
    popover.open(
      editorRequest({ kind: 'annotation', annotation: editableAnnotation({ type: 'ink' }) }),
    );
    expect(popover.element.querySelector('[data-text-style]')).toBeNull();
    popover.destroy();
  });
  it('resets the style selector after a dismissed creation without losing keyboard focus', async () => {
    const popover = new AnnotationEditorPopover(document.body.createDiv());
    const request = editorRequest({
      kind: 'selection',
      selection: selection(),
      styles: ['highlight', 'underline'],
    });
    request.onCreate.mockResolvedValue('dismissed');
    popover.open(request);
    const underline = popover.element.querySelector<HTMLButtonElement>(
      '[data-text-style="underline"]',
    );
    underline?.focus();
    underline?.click();
    await vi.waitFor(() => {
      expect(
        popover.element
          .querySelector('[data-text-style="highlight"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true');
    });
    expect(document.activeElement).toBe(
      popover.element.querySelector('[data-text-style="underline"]'),
    );
    popover.destroy();
  });
  it('keeps the armed style while the user adjusts a touch selection and enters a comment', () => {
    const popover = new AnnotationEditorPopover(document.body.createDiv());
    const selected = {
      ...selection(),
      adjustable: true,
      preferredMarkup: { style: 'underline' as const, color: '#5fb236' },
    };
    const request = editorRequest({
      kind: 'selection',
      selection: selected,
      styles: ['highlight', 'underline', 'strikeout'],
    });
    request.onCreate.mockResolvedValue(editableAnnotation({ type: 'underline' }));
    popover.open(request);
    expect(
      popover.element.querySelector('[data-text-style="underline"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    editComment(popover, 'test');
    expect(request.onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ textStyle: 'underline', color: '#5fb236' }),
    );
    popover.destroy();
  });

  it('offers all supported styles before creation and creates directly in the chosen style', async () => {
    const popover = new AnnotationEditorPopover(document.body.createDiv());
    const selected = selection();
    const request = editorRequest({
      kind: 'selection',
      selection: selected,
      styles: ['highlight', 'underline', 'strikeout'],
    });
    request.onCreate.mockResolvedValue(editableAnnotation({ type: 'strikeout', comment: '' }));
    popover.open(request);
    const controls = Array.from(
      popover.element.querySelectorAll<HTMLButtonElement>('[data-text-style]'),
    );
    expect(controls.map((c) => c.dataset['textStyle'])).toEqual([
      'highlight',
      'underline',
      'strikeout',
    ]);
    expect(request.onCreate).not.toHaveBeenCalled();
    controls[2]?.focus();
    controls[2]?.click();
    expect(request.onCreate).toHaveBeenCalledWith({
      color: '#ffd400',
      comment: '',
      selection: selected,
      textStyle: 'strikeout',
    });
    await vi.waitFor(() => {
      expect(popover.element.querySelector('[data-action="delete-annotation"]')).not.toBeNull();
    });
    expect(
      popover.element.querySelector('[data-text-style="strikeout"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(document.activeElement).toBe(
      popover.element.querySelector('[data-text-style="strikeout"]'),
    );
    expect(request.onUpdate).not.toHaveBeenCalled();
    popover.destroy();
  });

  it('places the caret after the saved comment only on an explicit focus request', () => {
    const host = document.body.createDiv();
    const invoker = host.createEl('button');
    const popover = new AnnotationEditorPopover(host);
    const annotation = editableAnnotation({ comment: 'Уже есть 📝' });
    const request = editorRequest({ kind: 'annotation', annotation });
    invoker.focus();
    popover.open(request);
    expect(document.activeElement).toBe(invoker);
    popover.open({ ...request, focusComment: true });
    const field = popover.element.querySelector<HTMLTextAreaElement>('textarea');
    expect(document.activeElement).toBe(field);
    expect(field?.selectionStart).toBe(annotation.comment.length);
    expect(field?.selectionEnd).toBe(annotation.comment.length);
    expect(request.onUpdate).not.toHaveBeenCalled();
    popover.close('escape', true);
    expect(document.activeElement).toBe(invoker);
    popover.destroy();
    host.remove();
  });

  it('keeps color and deletion available while suppressing unavailable comments', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const annotation = editableAnnotation({
      type: 'free-text',
      comment: '',
      capabilities: {
        ...editableAnnotation().capabilities,
        comment: {
          available: false,
          reason: { code: 'unsupported-annotation', message: 'No separate comment.' },
        },
      },
    });
    const request = editorRequest({ kind: 'annotation', annotation });
    popover.open({ ...request, focusComment: true });
    const comment = popover.element.querySelector<HTMLTextAreaElement>('textarea');
    expect(comment?.disabled).toBe(true);
    expect(document.activeElement).not.toBe(comment);
    expect(comment?.closest('[hidden]')).not.toBeNull();
    editComment(popover, 'Do not write');
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    expect(request.onUpdate).toHaveBeenCalledExactlyOnceWith({
      annotations: [annotation],
      color: '#5fb236',
    });
    popover.applyCardAction('delete');
    expect(request.onDelete).toHaveBeenCalledWith([annotation]);
    popover.open(editorRequest({ kind: 'annotation', annotation: editableAnnotation() }));
    expect(comment?.disabled).toBe(false);
    expect(comment?.closest('[hidden]')).toBeNull();
    popover.destroy();
    host.remove();
  });

  it('isolates comment editing from PDF.js global Backspace and clipboard handlers', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    const annotationState = { color: '#ffd400', count: 1 };
    const documentMutation = vi.fn(() => {
      annotationState.count = 0;
      annotationState.color = '#ff0000';
    });
    const windowMutation = vi.fn(() => {
      annotationState.count = 0;
      annotationState.color = '#ff0000';
    });
    const owner = host.win as Window & { Event: typeof Event; KeyboardEvent: typeof KeyboardEvent };
    const keyEvents: KeyboardEventInit[] = [
      { key: 'Backspace' },
      { key: 'Delete' },
      { ctrlKey: true, key: 'a' },
      { metaKey: true, key: 'a' },
      { ctrlKey: true, key: 'z' },
      { metaKey: true, key: 'z' },
      { ctrlKey: true, key: 'y' },
      { metaKey: true, key: 'y' },
      { ctrlKey: true, key: 'Z', shiftKey: true },
      { metaKey: true, key: 'Z', shiftKey: true },
      { key: 'Enter' },
      { key: ' ' },
      { key: 'ArrowDown' },
      { key: 'ArrowLeft' },
      { key: 'ArrowRight' },
      { key: 'ArrowUp' },
    ];
    const events: Event[] = [];
    document.addEventListener('keydown', documentMutation);
    document.addEventListener('copy', documentMutation);
    document.addEventListener('cut', documentMutation);
    document.addEventListener('paste', documentMutation);
    owner.addEventListener('keydown', windowMutation);
    owner.addEventListener('copy', windowMutation);
    owner.addEventListener('cut', windowMutation);
    owner.addEventListener('paste', windowMutation);

    try {
      comment.value = 'Keep this comment intact';
      for (const init of keyEvents) {
        const event = new owner.KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ...init,
        });
        comment.dispatchEvent(event);
        events.push(event);
      }
      for (const type of ['copy', 'cut', 'paste'] as const) {
        const event = new owner.Event(type, { bubbles: true, cancelable: true });
        comment.dispatchEvent(event);
        events.push(event);
      }

      expect({
        annotation: annotationState,
        defaultPrevented: events.map((event) => event.defaultPrevented),
        documentMutations: documentMutation.mock.calls.length,
        value: comment.value,
        windowMutations: windowMutation.mock.calls.length,
      }).toEqual({
        annotation: { color: '#ffd400', count: 1 },
        defaultPrevented: Array.from({ length: 19 }, () => false),
        documentMutations: 0,
        value: 'Keep this comment intact',
        windowMutations: 0,
      });
    } finally {
      document.removeEventListener('keydown', documentMutation);
      document.removeEventListener('copy', documentMutation);
      document.removeEventListener('cut', documentMutation);
      document.removeEventListener('paste', documentMutation);
      owner.removeEventListener('keydown', windowMutation);
      owner.removeEventListener('copy', windowMutation);
      owner.removeEventListener('cut', windowMutation);
      owner.removeEventListener('paste', windowMutation);
      popover.destroy();
      host.remove();
    }
  });

  it('leaves IME composition and its following input native', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }));
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    const owner = host.win as Window & { Event: typeof Event };
    const observed: string[] = [];
    const documentObserver = (event: Event): void => {
      observed.push(`document:${event.type}`);
    };
    const windowObserver = (event: Event): void => {
      observed.push(`window:${event.type}`);
    };
    for (const type of [
      'compositionstart',
      'compositionupdate',
      'compositionend',
      'input',
    ] as const) {
      document.addEventListener(type, documentObserver);
      owner.addEventListener(type, windowObserver);
    }

    try {
      const events = [
        new owner.Event('compositionstart', { bubbles: true, cancelable: true }),
        new owner.Event('compositionupdate', { bubbles: true, cancelable: true }),
        new owner.Event('compositionend', { bubbles: true, cancelable: true }),
      ];
      for (const event of events) comment.dispatchEvent(event);
      comment.value = '入力';
      const input = new owner.Event('input', { bubbles: true, cancelable: true });
      comment.dispatchEvent(input);

      expect({
        defaultPrevented: [...events, input].map((event) => event.defaultPrevented),
        observed,
        value: comment.value,
      }).toEqual({
        defaultPrevented: [false, false, false, false],
        observed: [
          'document:compositionstart',
          'window:compositionstart',
          'document:compositionupdate',
          'window:compositionupdate',
          'document:compositionend',
          'window:compositionend',
          'document:input',
          'window:input',
        ],
        value: '入力',
      });
    } finally {
      for (const type of [
        'compositionstart',
        'compositionupdate',
        'compositionend',
        'input',
      ] as const) {
        document.removeEventListener(type, documentObserver);
        owner.removeEventListener(type, windowObserver);
      }
      popover.destroy();
      host.remove();
    }
  });

  it('auto-grows the two-row comment field without a resize handle', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }));
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected the comment textarea.');
    Object.defineProperty(comment, 'scrollHeight', { configurable: true, value: 96 });

    comment.value += '\nA longer line';
    comment.dispatchEvent(new Event('input', { bubbles: true }));

    expect(comment.rows).toBe(2);
    expect(comment.style.getPropertyValue('--abyss-annotation-comment-height')).toBe('96px');
    popover.destroy();
    host.remove();
  });

  it('measures a long existing comment only after viewport constraints make it visible', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected the comment textarea.');
    const measurements: Array<{ hidden: HTMLElement['hidden']; maxWidth: string }> = [];
    Object.defineProperty(comment, 'scrollHeight', {
      configurable: true,
      get: () => {
        measurements.push({
          hidden: popover.element.hidden,
          maxWidth: popover.element.style.maxWidth,
        });
        return 220;
      },
    });
    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => {
        measurements.push({
          hidden: popover.element.hidden,
          maxWidth: popover.element.style.maxWidth,
        });
        return new DOMRect(0, 0, 244, 120);
      },
    });
    Object.defineProperty(host.win, 'visualViewport', {
      configurable: true,
      value: { height: 160, offsetLeft: 0, offsetTop: 0, width: 260 },
    });

    popover.open({
      ...editorRequest({
        annotation: editableAnnotation({ comment: 'One\nTwo\nThree\nFour\nFive\nSix' }),
        kind: 'annotation',
      }),
      position: { x: 20, y: 140 },
    });

    expect(measurements.length).toBeGreaterThan(0);
    expect(
      measurements.every(({ hidden, maxWidth }) => hidden === false && maxWidth === '244px'),
    ).toBe(true);
    expect(comment.style.getPropertyValue('--abyss-annotation-comment-height')).toBe('220px');
    expect(popover.element.style.top).toBe('8px');
    Reflect.deleteProperty(host.win, 'visualViewport');
    popover.destroy();
    host.remove();
  });

  it('re-places a bottom-edge draft after textarea growth and viewport resize', () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected the comment textarea.');
    let scrollHeight = 36;
    let viewportHeight = 200;
    Object.defineProperty(comment, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => {
        const measured = Number.parseFloat(
          comment.style.getPropertyValue('--abyss-annotation-comment-height'),
        );
        const height = Number.isFinite(measured) && measured > 0 ? measured : 36;
        return new DOMRect(0, 0, 244, Math.min(height, 112) + 24);
      },
    });
    Object.defineProperty(host.win, 'visualViewport', {
      configurable: true,
      get: () => ({ height: viewportHeight, offsetLeft: 0, offsetTop: 0, width: 260 }),
    });
    const selected = selection();
    const edgeSelection: TextSelection = {
      ...selected,
      clientRect: { ...selected.clientRect, bottom: 186, top: 170 },
      clientRects: [{ ...selected.clientRect, bottom: 186, top: 170 }],
    };
    popover.open({
      ...editorRequest({ kind: 'selection', selection: edgeSelection }),
      position: undefined,
    });
    expect(popover.element.style.top).toBe('104px');

    scrollHeight = 200;
    comment.value = 'One\nTwo\nThree\nFour\nFive\nSix';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(popover.element.style.top).toBe('28px');

    viewportHeight = 120;
    host.win.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(16);
    expect({ maxHeight: popover.element.style.maxHeight, top: popover.element.style.top }).toEqual({
      maxHeight: '104px',
      top: '8px',
    });
    Reflect.deleteProperty(host.win, 'visualViewport');
    popover.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it('keeps swatch names accessible without hover tooltips', () => {
    iconMocks.setTooltip.mockClear();
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }));
    const swatches = Array.from(
      popover.element.querySelectorAll<HTMLButtonElement>('[data-editor-color]'),
    );

    expect(iconMocks.setTooltip).not.toHaveBeenCalledWith(swatches[0], 'Important', { delay: 250 });
    expect(iconMocks.setTooltip).not.toHaveBeenCalledWith(swatches[1], 'Question', { delay: 250 });
    popover.destroy();
    host.remove();
  });

  it('renders exactly one raw comment textarea with palette and contextual trash only', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }));

    expect(popover.element.isConnected).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(popover.element.getAttribute('role')).toBe('dialog');
    expect(popover.element.getAttribute('aria-label')).toBe('Edit annotation');
    expect(
      Array.from(popover.element.querySelectorAll<HTMLButtonElement>('[data-editor-color]')).map(
        (button) => [
          button.dataset['shape'],
          button.getAttribute('aria-label'),
          button.getAttribute('aria-pressed'),
        ],
      ),
    ).toEqual([
      ['square', 'Important', 'true'],
      ['square', 'Question', 'false'],
    ]);
    expect(popover.element.querySelectorAll('textarea')).toHaveLength(1);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Reader prose #Important [[Concept]]');
    expect(
      popover.element.querySelector(
        '.abyss-annotation-editor-tags, .abyss-annotation-editor-links, [aria-label="Tags"], [aria-label="Links"]',
      ),
    ).toBeNull();
    expect(
      Array.from(popover.element.querySelectorAll('button[data-action]'), (button) =>
        button.getAttribute('aria-label'),
      ),
    ).toEqual(['Delete annotation']);
    expect(popover.element.textContent).not.toMatch(
      /Save|Cancel|Add Text|Link|Tag|Document tags|Settings/u,
    );

    popover.destroy();
    host.remove();
  });

  it('keeps raw comment bytes exact on open close and ordinary prose edits', () => {
    vi.useFakeTimers();
    try {
      const host = document.body.createDiv();
      const source = '  Привет\n\t#タグ [[Note|Alias]] [[Note#Heading]]  ';
      const annotation = editableAnnotation({ comment: source });
      const onCreate = vi.fn();
      const onDelete = vi.fn();
      const onUpdate = vi.fn();
      const popover = new AnnotationEditorPopover(host);
      const request = {
        ...editorRequest({ annotation, kind: 'annotation' as const }),
        onCreate,
        onDelete,
        onUpdate,
      };

      popover.open(request);
      const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
      if (comment === null) throw new Error('Expected one comment textarea.');
      expect(comment.value).toBe(source);
      expect(popover.close('external')).toBe(true);
      expect({
        creates: onCreate.mock.calls,
        deletes: onDelete.mock.calls,
        updates: onUpdate.mock.calls,
      }).toEqual({ creates: [], deletes: [], updates: [] });

      popover.open(request);
      const edited = '  Revised Привет\n\t#タグ [[Note|Alias]] [[Note#Heading]]  ';
      comment.value = edited;
      comment.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(300);

      expect(onUpdate).toHaveBeenCalledOnce();
      expect(onUpdate).toHaveBeenLastCalledWith({ annotations: [annotation], comment: edited });
      popover.destroy();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismisses a fresh selection with X without creating or deleting an annotation', () => {
    const host = document.body.createDiv();
    const quote = host.createSpan({ text: 'Selected passage' });
    const range = document.createRange();
    range.selectNodeContents(quote);
    document.getSelection()?.addRange(range);
    const onClose = vi.fn();
    const onCreate = vi.fn();
    const onDelete = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onClose,
      onCreate,
      onDelete,
    });

    const dismiss = popover.element.querySelector<HTMLButtonElement>(
      '[data-action="dismiss-selection"]',
    );
    expect(dismiss?.getAttribute('aria-label')).toBe('Dismiss selection');
    expect(document.getSelection()?.rangeCount).toBe(1);
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).toBeNull();
    dismiss?.click();

    expect({ creates: onCreate.mock.calls, deletes: onDelete.mock.calls }).toEqual({
      creates: [],
      deletes: [],
    });
    expect(onClose).toHaveBeenCalledWith('external');
    expect(popover.element.hidden).toBe(true);
    expect(document.getSelection()?.rangeCount).toBe(0);
    popover.destroy();
    host.remove();
  });

  it('lets X cancel pending creation and ignores its late resolution', async () => {
    const host = document.body.createDiv();
    const quote = host.createSpan({ text: 'Selected passage' });
    const range = document.createRange();
    range.selectNodeContents(quote);
    document.getSelection()?.addRange(range);
    const creation = deferred<DocumentAnnotation>();
    const onClose = vi.fn();
    const onUpdate = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onClose,
      onCreate: () => creation.promise,
      onUpdate,
    });
    editComment(popover, 'Pending draft');

    popover.element.querySelector<HTMLButtonElement>('[data-action="dismiss-selection"]')?.click();
    expect(popover.element.hidden).toBe(true);
    expect(document.getSelection()?.rangeCount).toBe(0);
    expect(onClose).toHaveBeenCalledWith('external');

    creation.resolve(editableAnnotation({ comment: 'Pending draft' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element.hidden).toBe(true);
    expect(onUpdate).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it('handles a late rejection after X cancels pending creation', async () => {
    const host = document.body.createDiv();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const creation = deferred<DocumentAnnotation>();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
    });
    editComment(popover, 'Pending draft');
    popover.element.querySelector<HTMLButtonElement>('[data-action="dismiss-selection"]')?.click();

    creation.reject(new Error('late failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element.hidden).toBe(true);
    expect(log).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it('holds lifecycle flush until pending selection creation materializes', async () => {
    const host = document.body.createDiv();
    const creation = deferred<DocumentAnnotation>();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
    });
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

    let flushed = false;
    const flushing = Promise.resolve(popover.flushPendingChanges()).then((result) => {
      flushed = true;
      return result;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);

    creation.resolve(editableAnnotation({ color: '#5fb236', comment: '' }));
    await expect(flushing).resolves.toBe(true);
    expect(popover.isOpen).toBe(true);
    popover.destroy();
    host.remove();
  });

  it('fails lifecycle flush closed when pending selection creation rejects', async () => {
    const host = document.body.createDiv();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const creation = deferred<DocumentAnnotation>();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
    });
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    const flushing = Promise.resolve(popover.flushPendingChanges());

    creation.reject(new Error('native creation failed'));

    await expect(flushing).resolves.toBe(false);
    expect(popover.isOpen).toBe(true);
    expect(log).toHaveBeenCalledOnce();
    popover.destroy();
    host.remove();
  });

  it('returns a dismissed selection creation to its editable draft state', async () => {
    const host = document.body.createDiv();
    const onCreate = vi
      .fn()
      .mockReturnValueOnce('dismissed' as const)
      .mockReturnValueOnce('created' as const);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate,
    });

    editComment(popover, 'First draft');
    await Promise.resolve();
    await Promise.resolve();
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(popover.element.querySelector('[data-action="dismiss-selection"]')).not.toBeNull();
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).toBeNull();

    editComment(popover, 'Retry draft');
    expect(onCreate).toHaveBeenCalledTimes(2);

    popover.destroy();
    host.remove();
  });

  it('uses contained fixed origins and scrollable visual-viewport bounds', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 120, 80),
    });
    Object.defineProperty(host, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(100, 50, 400, 400),
    });
    Object.defineProperty(popover.element, 'offsetParent', {
      configurable: true,
      value: host,
    });
    Object.defineProperty(host.win, 'visualViewport', {
      configurable: true,
      value: { height: 400, offsetLeft: 40, offsetTop: 20, width: 500 },
    });
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      position: { x: 490, y: 400 },
    });
    expect({
      left: popover.element.style.left,
      maxHeight: popover.element.style.maxHeight,
      maxWidth: popover.element.style.maxWidth,
      overflow: popover.element.dataset['overflow'],
      top: popover.element.style.top,
    }).toEqual({
      left: '272px',
      maxHeight: '354px',
      maxWidth: '304px',
      overflow: 'scroll',
      top: '258px',
    });

    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 176, 200),
    });
    Object.defineProperty(popover.element, 'offsetParent', { configurable: true, value: null });
    Object.defineProperty(host.win, 'visualViewport', {
      configurable: true,
      value: { height: 120, offsetLeft: 40, offsetTop: 20, width: 180 },
    });
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      position: { x: 100, y: 60 },
    });
    expect({
      left: popover.element.style.left,
      maxHeight: popover.element.style.maxHeight,
      maxWidth: popover.element.style.maxWidth,
      top: popover.element.style.top,
    }).toEqual({ left: '48px', maxHeight: '104px', maxWidth: '164px', top: '28px' });

    Reflect.deleteProperty(host.win, 'visualViewport');
    popover.destroy();
    host.remove();
  });

  it('lets a long comment scroll in the touch sheet without remeasuring it on each frame', async () => {
    const host = document.body.createDiv();
    document.body.addClass('is-mobile');
    const editor = new AnnotationEditorPopover(host);
    try {
      const field = editor.element.querySelector('textarea');
      if (field === null) throw new Error('Expected comment field.');
      const measure = vi.spyOn(field, 'scrollHeight', 'get').mockReturnValue(840);
      editor.open({
        ...editorRequest({
          kind: 'annotation',
          annotation: editableAnnotation({ comment: 'Line\n'.repeat(40) }),
        }),
        focusComment: true,
      });
      await new Promise(requestAnimationFrame);
      measure.mockClear();
      field.scrollTop = 320;
      field.dispatchEvent(new Event('scroll'));
      await new Promise(requestAnimationFrame);

      expect(measure).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(field);
      expect(field.scrollTop).toBe(320);
    } finally {
      editor.destroy();
      host.remove();
      document.body.removeClass('is-mobile');
    }
  });

  it('coalesces document scrolling into one live-anchor resolution per frame', () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    const popover = new AnnotationEditorPopover(host);
    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 100, 80),
    });
    Object.defineProperty(host, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 800, 600),
    });
    Object.defineProperty(popover.element, 'offsetParent', {
      configurable: true,
      value: host,
    });
    let anchor = new DOMRect(100, 100, 20, 10);
    const resolveAnchor = vi.fn(() => anchor);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      resolveAnchor,
    });
    resolveAnchor.mockClear();
    anchor = new DOMRect(120, 140, 20, 10);

    viewport.dispatchEvent(new Event('scroll'));
    viewport.dispatchEvent(new Event('scroll'));
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);

    expect(resolveAnchor).toHaveBeenCalledOnce();
    expect({ left: popover.element.style.left, top: popover.element.style.top }).toEqual({
      left: '120px',
      top: '156px',
    });
    popover.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it('scrolls only the list to reveal the row, the editor or just the field as space shrinks', () => {
    const host = document.body.createDiv();
    const scroll = host.createDiv({ attr: { 'data-annotation-scroll-host': '' } });
    const popover = new AnnotationEditorPopover(host);
    const row = scroll.createDiv();
    const comment = popover.element.querySelector('textarea');
    if (comment === null) throw new Error('Expected comment field.');
    let height = 300;
    Object.defineProperty(scroll, 'clientHeight', { get: () => height });
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 100, 240, height),
    );
    for (const [el, top, size] of [
      [row, 190, 260],
      [popover.element, 280, 170],
      [comment, 380, 50],
    ] as const) {
      Object.defineProperty(el, 'offsetHeight', { value: size });
      vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, top - scroll.scrollTop, 240, size),
      );
    }
    try {
      popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }), {
        dock: row,
      });
      popover.applyCardAction('comment');
      host.win.dispatchEvent(new Event('resize'));
      expect(scroll.scrollTop).toBe(50);
      height = 180;
      host.win.dispatchEvent(new Event('resize'));
      expect(scroll.scrollTop).toBe(170);
      height = 90;
      host.win.dispatchEvent(new Event('resize'));
      expect(scroll.scrollTop).toBe(240);
      height = 300;
      host.win.dispatchEvent(new Event('resize'));
      expect(scroll.scrollTop).toBe(90);
      expect(host.scrollTop).toBe(0);
    } finally {
      popover.destroy();
      host.remove();
    }
  });

  it('reveals the last docked comment when only the visual viewport moves above the keyboard', async () => {
    const visual = Object.assign(new EventTarget(), {
      height: 700,
      width: 390,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    });
    vi.stubGlobal('visualViewport', visual);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    const host = document.body.createDiv();
    const scroll = host.createDiv({ attr: { 'data-annotation-scroll-host': '' } });
    const row = scroll.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const comment = popover.element.querySelector('textarea');
    if (comment === null) throw new Error('Missing comment');
    Object.defineProperty(scroll, 'clientHeight', { value: 600 });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 600));
    for (const [el, top, size] of [
      [row, 400, 300],
      [popover.element, 540, 160],
      [comment, 540, 50],
    ] as const) {
      Object.defineProperty(el, 'offsetHeight', { value: size });
      vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, top - scroll.scrollTop, 300, size),
      );
    }
    try {
      popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }), {
        dock: row,
      });
      popover.applyCardAction('comment');
      expect(scroll.scrollTop).toBe(0);
      visual.height = 420;
      visual.dispatchEvent(new Event('resize'));
      await vi.waitFor(() => {
        expect(row.getBoundingClientRect().bottom).toBe(420);
      });
      expect(scroll.style.paddingBottom).toBe('280px');
      visual.offsetTop = 320;
      visual.height = 100;
      visual.dispatchEvent(new Event('scroll'));
      await vi.waitFor(() => {
        expect(comment.getBoundingClientRect().top).toBe(320);
      });
      expect(document.activeElement).toBe(comment);
      popover.close();
      expect(scroll.style.paddingBottom).toBe('');
    } finally {
      popover.destroy();
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('coalesces zoom refit and sidebar geometry signals and clips against the PDF scroller', () => {
    vi.useFakeTimers();
    let resizeCallback: ResizeObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    Object.defineProperty(host, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 900, 700),
    });
    Object.defineProperty(viewport, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(200, 80, 500, 500),
    });
    const popover = new AnnotationEditorPopover(host);
    let anchor: DOMRect | null = new DOMRect(260, 160, 30, 12);
    const resolveAnchor = vi.fn(() => anchor);
    const request = {
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      resolveAnchor,
    };
    popover.open(request);
    resolveAnchor.mockClear();
    expect(observe).toHaveBeenCalledExactlyOnceWith(viewport);

    const notifyGeometry = (): void => {
      resizeCallback?.(
        [
          {
            borderBoxSize: [],
            contentBoxSize: [],
            contentRect: DOMRectReadOnly.fromRect({ height: 500, width: 500, x: 200, y: 80 }),
            devicePixelContentBoxSize: [],
            target: viewport,
          },
        ],
        {} as ResizeObserver,
      );
    };
    notifyGeometry();
    notifyGeometry();
    notifyGeometry();
    vi.advanceTimersByTime(16);

    expect(resolveAnchor).toHaveBeenCalledOnce();
    anchor = new DOMRect(120, 160, 30, 12);
    notifyGeometry();
    vi.advanceTimersByTime(16);
    expect(popover.isOpen).toBe(false);
    expect(request.onClose).toHaveBeenCalledWith('external');

    popover.destroy();
    expect(disconnect).toHaveBeenCalled();
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('switches a materialized selection to its live native annotation anchor', async () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    Object.defineProperty(viewport, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 800, 600),
    });
    const creation = deferred<DocumentAnnotation>();
    const selected = selection();
    const created = editableAnnotation({
      identity: { id: asAnnotationId('created-live'), kind: 'stable' },
    });
    let selectionAnchor: DOMRect | null = new DOMRect(100, 100, 20, 10);
    let annotationAnchor: DOMRect | null = new DOMRect(300, 220, 40, 12);
    const resolveAnchor = vi.fn(
      (target: Parameters<AnnotationEditorPopover['open']>[0]['target']) =>
        target.kind === 'selection' ? selectionAnchor : annotationAnchor,
    );
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selected }),
      onCreate: () => creation.promise,
      resolveAnchor,
    });

    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#ffd400"]')?.click();
    creation.resolve(created);
    await Promise.resolve();
    await Promise.resolve();
    selectionAnchor = null;
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);

    expect(popover.isOpen).toBe(true);
    expect(resolveAnchor).toHaveBeenLastCalledWith({ annotation: created, kind: 'annotation' });
    expect({ left: popover.element.style.left, top: popover.element.style.top }).toEqual({
      left: '300px',
      top: '238px',
    });

    annotationAnchor = null;
    popover.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it('flips a live annotation above from the full anchor top edge', () => {
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    Object.defineProperty(viewport, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 500, 250),
    });
    const popover = new AnnotationEditorPopover(host);
    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 120, 80),
    });
    Object.defineProperty(popover.element, 'offsetParent', {
      configurable: true,
      value: host,
    });
    Object.defineProperty(host, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 500, 250),
    });
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      resolveAnchor: () => new DOMRect(100, 100, 20, 110),
    });

    expect(popover.element.style.top).toBe('14px');

    popover.destroy();
    host.remove();
  });

  it('closes instead of floating when its live annotation anchor is detached', () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    const popover = new AnnotationEditorPopover(host);
    const request = {
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      resolveAnchor: vi.fn<() => DOMRect | null>(() => new DOMRect(100, 100, 20, 10)),
    };
    popover.open(request);
    request.resolveAnchor.mockReturnValue(null);

    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);

    expect(popover.isOpen).toBe(false);
    expect(request.onClose).toHaveBeenCalledWith('external');
    popover.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it('closes when scrolling moves its live anchor outside the document viewport', () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    const popover = new AnnotationEditorPopover(host);
    Object.defineProperty(host, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 800, 600),
    });
    let anchor = new DOMRect(100, 100, 20, 10);
    const request = {
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      resolveAnchor: () => anchor,
    };
    popover.open(request);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 800, 400));
    anchor = new DOMRect(100, 96, 70, 8);
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);
    expect(popover.isOpen).toBe(true);
    anchor = new DOMRect(100, 900, 20, 10);

    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);

    expect(popover.isOpen).toBe(false);
    expect(request.onClose).toHaveBeenCalledWith('external');
    popover.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it('removes live-anchor scroll work when destroyed', () => {
    vi.useFakeTimers();
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    const popover = new AnnotationEditorPopover(host);
    const resolveAnchor = vi.fn(() => new DOMRect(100, 100, 20, 10));
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      resolveAnchor,
    });
    resolveAnchor.mockClear();

    popover.destroy();
    viewport.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);

    expect(resolveAnchor).not.toHaveBeenCalled();
    host.remove();
    vi.useRealTimers();
  });

  it('stops live-anchor work while a deferred click-away close finishes persistence', async () => {
    vi.useFakeTimers();
    let notifyResize = (): void => {
      throw new Error('Expected a ResizeObserver callback.');
    };
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = () => {
          callback([], this);
        };
      }
      observe = vi.fn();
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const host = document.body.createDiv();
    const viewport = host.createDiv({ attr: { 'data-document-viewport': '' } });
    const unrelated = document.body.createEl('button');
    const creation = deferred<DocumentAnnotation>();
    const onClose = vi.fn();
    const resolveAnchor = vi.fn(() => new DOMRect(100, 100, 20, 10));
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onClose,
      onCreate: () => creation.promise,
      resolveAnchor,
    });
    editComment(popover, 'Durable draft');
    disconnect.mockClear();
    resolveAnchor.mockClear();
    viewport.dispatchEvent(new Event('scroll'));
    unrelated.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    notifyResize();
    vi.advanceTimersByTime(16);

    expect(resolveAnchor).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    creation.resolve(editableAnnotation({ color: '#ffd400', comment: '' }));
    await popover.flushPendingChanges();
    expect(onClose).toHaveBeenCalledExactlyOnceWith('click-away', {
      focusTarget: unrelated,
    });

    popover.destroy();
    unrelated.remove();
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps an eight-pixel inset and flips a selection popover above the viewport edge', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    Object.defineProperty(popover.element, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 250, 80),
    });
    Object.defineProperty(popover.element, 'offsetParent', { configurable: true, value: null });
    Object.defineProperty(host.win, 'visualViewport', {
      configurable: true,
      value: { height: 200, offsetLeft: 0, offsetTop: 0, width: 260 },
    });
    const selected = selection();
    const edgeSelection: TextSelection = {
      ...selected,
      clientRect: { ...selected.clientRect, bottom: 186, left: 0, top: 170 },
      clientRects: [{ ...selected.clientRect, bottom: 186, left: 0, top: 170 }],
    };

    popover.open({
      ...editorRequest({ kind: 'selection', selection: edgeSelection }),
      position: undefined,
    });

    expect({ left: popover.element.style.left, top: popover.element.style.top }).toEqual({
      left: '8px',
      top: '84px',
    });
    Reflect.deleteProperty(host.win, 'visualViewport');
    popover.destroy();
    host.remove();
  });

  it('creates lazily on first non-empty comment and keeps one creation through a later swatch', async () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const chosenSelection = selection();
    const immediateCreate = vi.fn(() => editableAnnotation({ color: '#5fb236' }));
    popover.open({
      ...editorRequest({ kind: 'selection', selection: chosenSelection }),
      onCreate: immediateCreate,
    });

    expect(immediateCreate).not.toHaveBeenCalled();
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    await Promise.resolve();
    expect(immediateCreate).toHaveBeenCalledWith({
      color: '#5fb236',
      comment: '',
      selection: chosenSelection,
    });
    expect(popover.element.hidden).toBe(false);

    const lazyResult = deferred<DocumentAnnotation>();
    const lazyCreate = vi.fn(() => lazyResult.promise);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: chosenSelection }),
      onCreate: lazyCreate,
    });
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(lazyCreate).not.toHaveBeenCalled();
    comment.value = 'Draft thought';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(lazyCreate).toHaveBeenCalledOnce();
    expect(lazyCreate).toHaveBeenCalledWith({
      color: '#ffd400',
      comment: 'Draft thought',
      selection: chosenSelection,
    });
    comment.value = 'Draft thought #review [[Source]]';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#ffd400"]')?.click();
    expect(lazyCreate).toHaveBeenCalledOnce();
    lazyResult.resolve(editableAnnotation());
    await Promise.resolve();
    expect(popover.element.hidden).toBe(false);

    popover.destroy();
    host.remove();
  });

  it('uses the built-in yellow when a selection has neither a palette nor an explicit color', async () => {
    const host = document.body.createDiv();
    const selected = selection();
    const onCreate = vi.fn(() => 'created' as const);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selected }),
      onCreate,
      palette: [],
    });

    editComment(popover, 'Default color draft');
    await Promise.resolve();
    await Promise.resolve();

    expect(onCreate).toHaveBeenCalledWith({
      color: '#ffd400',
      comment: 'Default color draft',
      selection: selected,
    });
    popover.destroy();
    host.remove();
  });

  it('does not write a second update when native selection creation already contains the draft', async () => {
    const host = document.body.createDiv();
    const selected = selection();
    const exact = editableAnnotation({ comment: 'Native already has this draft' });
    const onCreate = vi.fn(() => exact);
    const onUpdate = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selected }),
      onCreate,
      onUpdate,
    });

    editComment(popover, exact.comment);
    await Promise.resolve();
    await Promise.resolve();

    expect(onCreate).toHaveBeenCalledWith({
      color: '#ffd400',
      comment: exact.comment,
      selection: selected,
    });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(popover.hasPendingChanges).toBe(false);
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).not.toBeNull();

    popover.destroy();
    host.remove();
  });

  it('applies the latest draft after deferred creation on the same open generation', async () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    const creation = deferred<DocumentAnnotation>();
    const onCreate = vi.fn(() => creation.promise);
    const onSelectionPreview = vi.fn();
    const onUpdate = vi.fn();
    const selected = selection();
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selected }),
      onCreate,
      onSelectionPreview,
      onUpdate,
    });
    const sameNode = popover.element;
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');

    comment.value = 'Initial draft #Fresh [[New note]]';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    expect(onCreate).toHaveBeenCalledOnce();
    comment.value = 'Latest draft #Fresh [[New note]]';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onSelectionPreview).toHaveBeenLastCalledWith({
      color: '#5fb236',
      comment: 'Latest draft #Fresh [[New note]]',
      selection: selected,
    });

    const created = editableAnnotation({
      color: '#5fb236',
      comment: 'Initial draft #Fresh [[New note]]',
    });
    creation.resolve(created);
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element).toBe(sameNode);
    expect(comment.value).toBe('Latest draft #Fresh [[New note]]');
    expect(
      popover.element.querySelector('[data-editor-color="#5fb236"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(onUpdate).toHaveBeenLastCalledWith({
      annotations: [created],
      comment: 'Latest draft #Fresh [[New note]]',
    });

    popover.destroy();
    host.remove();
  });

  it('adopts a natively materialized selection draft without creating it twice', () => {
    const host = document.body.createDiv();
    const materialized = editableAnnotation({ color: '#5fb236', comment: 'Original native value' });
    const onCreate = vi.fn();
    const onUpdate = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate,
      onUpdate,
    });
    editComment(popover, 'Draft retained after materialization');

    expect(popover.updateTarget({ annotation: materialized, kind: 'annotation' })).toBe(true);
    expect(onCreate).toHaveBeenCalledOnce();
    expect(onUpdate).toHaveBeenCalledWith({
      annotations: [materialized],
      color: '#ffd400',
      comment: 'Draft retained after materialization',
    });
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Draft retained after materialization');
    expect(
      popover.element.querySelector('[data-editor-color="#ffd400"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).not.toBeNull();

    popover.destroy();
    host.remove();
  });

  it('does not resurrect a closed selection when native materialization arrives late', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);
    popover.open(editorRequest({ kind: 'selection', selection: selection() }));

    expect(popover.close('external')).toBe(true);
    expect(popover.updateTarget({ annotation: editableAnnotation(), kind: 'annotation' })).toBe(
      false,
    );
    expect(popover.isOpen).toBe(false);
    expect(popover.element.hidden).toBe(true);

    popover.destroy();
    host.remove();
  });

  it('returns a refreshed target to selection lifecycle without retaining annotation actions', () => {
    const host = document.body.createDiv();
    const selected = selection();
    const onCreate = vi.fn(() => 'created' as const);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onCreate,
    });

    expect(popover.updateTarget({ kind: 'selection', selection: selected })).toBe(true);
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).toBeNull();
    expect(popover.element.querySelector('[data-action="dismiss-selection"]')).not.toBeNull();

    editComment(popover, 'Replacement selection draft');
    expect(onCreate).toHaveBeenCalledWith({
      color: '#ffd400',
      comment: 'Replacement selection draft',
      selection: selected,
    });

    popover.destroy();
    host.remove();
  });

  it('keeps a failed creation draft connected and retryable', async () => {
    const host = document.body.createDiv();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('creation failed');
    const created = editableAnnotation({ comment: 'Retry me' });
    const onCreate = vi
      .fn<Parameters<AnnotationEditorPopover['open']>[0]['onCreate']>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(created);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate,
    });
    const sameNode = popover.element;
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.value = 'Retry me';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(popover.element).toBe(sameNode);
    expect(popover.element.isConnected).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(comment.value).toBe('Retry me');
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onCreate).toHaveBeenCalledTimes(2);
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).not.toBeNull();
    expect(log).toHaveBeenCalledWith('[abyss-documents] Could not create selection annotation', {
      cause: failure,
    });

    popover.destroy();
    host.remove();
  });

  it('ignores native focus transfer while a selection creation is still committing', async () => {
    const host = document.body.createDiv();
    const nativeLayer = host.createDiv({ cls: 'annotationEditorLayer' });
    const nativeEditor = nativeLayer.createEl('button', {
      cls: 'highlightEditor selectedEditor',
    });
    const creation = deferred<DocumentAnnotation>();
    const request = {
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
    };
    const popover = new AnnotationEditorPopover(host);
    popover.setAnnotationTargets(annotationTargets);
    popover.open(request);
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#ffd400"]')?.click();

    nativeEditor.focus();

    expect(popover.element.hidden).toBe(false);
    expect(request.onClose).not.toHaveBeenCalled();
    creation.resolve(editableAnnotation());
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element.hidden).toBe(false);
    popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.focus();
    nativeEditor.focus();
    expect(popover.element.hidden).toBe(false);
    nativeEditor.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    expect(popover.element.hidden).toBe(false);

    popover.destroy();
    nativeLayer.remove();
    host.remove();
  });

  it('cancels pending creation on Escape and ignores its late resolution', async () => {
    const host = document.body.createDiv();
    const quote = host.createSpan({ text: 'Selected passage' });
    const range = document.createRange();
    range.selectNodeContents(quote);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    const creation = deferred<DocumentAnnotation>();
    const onClose = vi.fn();
    const onUpdate = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onClose,
      onCreate: () => creation.promise,
      onUpdate,
    });
    editComment(popover, 'Initial draft #Fresh [[Closed note]]');
    editComment(popover, 'Latest draft #Fresh [[Closed note]]');

    document.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );
    expect(popover.element.hidden).toBe(true);
    expect(document.getSelection()?.rangeCount).toBe(0);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledWith('escape');

    creation.resolve(editableAnnotation({ comment: 'Initial draft #Fresh [[Closed note]]' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element.hidden).toBe(true);
    expect(onUpdate).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it('cancels pending creation on Escape and handles its late rejection', async () => {
    const host = document.body.createDiv();
    const quote = host.createSpan({ text: 'Selected passage' });
    const range = document.createRange();
    range.selectNodeContents(quote);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const creation = deferred<DocumentAnnotation>();
    const onClose = vi.fn();
    const onUpdate = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onClose,
      onCreate: () => creation.promise,
      onUpdate,
    });
    editComment(popover, 'Pending draft');

    document.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );
    expect(popover.element.hidden).toBe(true);
    expect(document.getSelection()?.rangeCount).toBe(0);
    expect(onClose).toHaveBeenCalledWith('escape');

    creation.reject(new Error('late failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element.hidden).toBe(true);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it.each(['click-away', 'focus-away'] as const)(
    'visually closes on %s without cancelling pending creation before lifecycle flush',
    async (reason) => {
      const host = document.body.createDiv();
      const unrelated = document.body.createEl('button');
      const creation = deferred<DocumentAnnotation>();
      const onClose = vi.fn();
      const onUpdate = vi.fn(() => true);
      const popover = new AnnotationEditorPopover(host);
      popover.open({
        ...editorRequest({ kind: 'selection', selection: selection() }),
        onClose,
        onCreate: () => creation.promise,
        onUpdate,
      });
      editComment(popover, 'Durable pending draft');

      if (reason === 'click-away') {
        unrelated.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      } else {
        unrelated.focus();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }

      expect(popover.element.hidden).toBe(true);
      expect(onClose).not.toHaveBeenCalled();
      let flushed = false;
      const flushing = popover.flushPendingChanges().then((result) => {
        flushed = true;
        return result;
      });
      await Promise.resolve();
      expect(flushed).toBe(false);

      const created = editableAnnotation({ color: '#ffd400', comment: '' });
      creation.resolve(created);

      await expect(flushing).resolves.toBe(true);
      expect(onUpdate).toHaveBeenCalledWith({
        annotations: [created],
        comment: 'Durable pending draft',
      });
      expect(onClose).toHaveBeenCalledExactlyOnceWith(reason, { focusTarget: unrelated });
      popover.destroy();
      unrelated.remove();
      host.remove();
    },
  );

  it('persists a replaced pending creation draft without disturbing the replacement UI', async () => {
    const host = document.body.createDiv();
    const creation = deferred<DocumentAnnotation>();
    const onUpdate = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
      onUpdate,
    });
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.value = 'Initial draft';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    comment.value = 'Replacement draft';
    comment.dispatchEvent(new Event('input', { bubbles: true }));

    const replacement = editableAnnotation({ comment: 'Replacement target' });
    popover.open({ ...editorRequest({ annotation: replacement, kind: 'annotation' }), onUpdate });
    const created = editableAnnotation({ color: '#5fb236', comment: 'Initial draft' });
    creation.resolve(created);
    await Promise.resolve();
    await Promise.resolve();
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Replacement target');
    expect(onUpdate).toHaveBeenCalledWith({
      annotations: [created],
      comment: 'Replacement draft',
    });

    popover.destroy();
    host.remove();
  });

  it('completes tag and link caret tokens in the same comment by keyboard and pointer', () => {
    vi.useFakeTimers();
    try {
      const host = document.body.createDiv();
      const suggest = vi.fn((kind: 'link' | 'tag', query: string, sourcePath: string) => {
        if (sourcePath !== 'Books/Book.pdf') return [];
        if (kind === 'tag' && query === 'to') return [{ display: '#topic', insertion: '#topic' }];
        if (kind === 'link' && query === 'No')
          return [{ display: 'Note', insertion: '[[Note|Alias]]', path: 'Notes/Note.md' }];
        return [];
      });
      const popover = new AnnotationEditorPopover(host, { suggest }, 'Books/Book.pdf');
      const onUpdate = vi.fn();
      const onPreviewUpdate = vi.fn();
      const annotation = editableAnnotation({ comment: 'Review #to … see [[No after' });
      popover.open({
        ...editorRequest({ annotation, kind: 'annotation' }),
        onPreviewUpdate,
        onUpdate,
      });

      popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
      expect(onUpdate).toHaveBeenLastCalledWith({ annotations: [annotation], color: '#5fb236' });

      const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
      if (comment === null) throw new Error('Expected the comment textarea.');
      comment.setSelectionRange(10, 10);
      comment.dispatchEvent(new Event('select', { bubbles: true }));
      expect(popover.element.querySelector('[role="listbox"]')?.textContent).toBe('#topic');
      expect(comment.getAttribute('aria-activedescendant')).toBe(
        popover.element.querySelector('[role="option"][aria-selected="true"]')?.id,
      );
      comment.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
      expect(comment.value).toBe('Review #topic … see [[No after');

      const linkCursor = comment.value.indexOf('No') + 2;
      comment.setSelectionRange(linkCursor, linkCursor);
      comment.dispatchEvent(new Event('select', { bubbles: true }));
      popover.element
        .querySelector<HTMLElement>('[role="option"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(comment.value).toBe('Review #topic … see [[Note|Alias]] after');
      expect(suggest).toHaveBeenCalledWith('tag', 'to', 'Books/Book.pdf');
      expect(suggest).toHaveBeenCalledWith('link', 'No', 'Books/Book.pdf');
      expect(onPreviewUpdate).toHaveBeenLastCalledWith({
        annotations: [annotation],
        comment: 'Review #topic … see [[Note|Alias]] after',
      });

      vi.advanceTimersByTime(299);
      expect(onUpdate).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(onUpdate).toHaveBeenLastCalledWith({
        annotations: [annotation],
        comment: 'Review #topic … see [[Note|Alias]] after',
      });

      popover.destroy();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wraps keyboard autocomplete focus and applies only the active suggestion', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(
      host,
      {
        suggest: () => [
          { display: '#todo', insertion: '#todo' },
          { display: '#topic', insertion: '#topic' },
        ],
      },
      'Books/Book.pdf',
    );
    const annotation = editableAnnotation({ comment: 'Review #to' });
    popover.open(editorRequest({ annotation, kind: 'annotation' }));
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.setSelectionRange(comment.value.length, comment.value.length);
    comment.dispatchEvent(new Event('select', { bubbles: true }));

    const first = popover.element.querySelector<HTMLElement>(
      '[role="option"][aria-selected="true"]',
    );
    expect(first?.textContent).toBe('#todo');

    const up = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowUp' });
    comment.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(comment.value).toBe('Review #to');
    expect(
      popover.element.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
        ?.textContent,
    ).toBe('#topic');

    const down = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'ArrowDown',
    });
    comment.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(
      popover.element.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
        ?.textContent,
    ).toBe('#todo');

    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowUp' }),
    );
    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }),
    );
    expect(comment.value).toBe('Review #topic');
    expect(popover.element.querySelector('[role="listbox"]')?.hasAttribute('hidden')).toBe(true);

    popover.destroy();
    host.remove();
  });

  it('dismisses stale autocomplete choices instead of replacing changed or selected text', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(
      host,
      { suggest: () => [{ display: '#topic', insertion: '#topic' }] },
      'Books/Book.pdf',
    );
    popover.open(
      editorRequest({ annotation: editableAnnotation({ comment: '#to' }), kind: 'annotation' }),
    );
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');

    comment.setSelectionRange(3, 3);
    comment.dispatchEvent(new Event('select', { bubbles: true }));
    comment.value = '#different';
    comment.setSelectionRange(comment.value.length, comment.value.length);
    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }),
    );
    expect(comment.value).toBe('#different');
    expect(popover.element.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);

    comment.value = '#to';
    comment.setSelectionRange(3, 3);
    comment.dispatchEvent(new Event('select', { bubbles: true }));
    comment.setSelectionRange(0, 3);
    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }),
    );
    expect(comment.value).toBe('#to');
    expect(popover.element.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);

    popover.destroy();
    host.remove();
  });

  it('accepts a draft suggestion with Enter without creating a second annotation', () => {
    const host = document.body.createDiv();
    const suggest = vi.fn(() => [{ display: '#topic', insertion: '#topic' }]);
    const onCreate = vi.fn(() => 'created' as const);
    const popover = new AnnotationEditorPopover(host, { suggest }, 'Books/Book.pdf');
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate,
    });
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.value = '#to';
    comment.setSelectionRange(3, 3);
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    for (const key of ['Enter', 'Escape']) {
      comment.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, isComposing: true, key }),
      );
      expect(comment.value).toBe('#to');
      expect(comment.getAttribute('aria-expanded')).toBe('true');
    }
    comment.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));

    expect(comment.value).toBe('#topic');
    expect(onCreate).toHaveBeenCalledOnce();
    popover.destroy();
    host.remove();
  });

  it('closes suggestions on first Escape and the popover on second Escape', () => {
    const host = document.body.createDiv();
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(
      host,
      { suggest: () => [{ display: '#topic', insertion: '#topic' }] },
      'Books/Book.pdf',
    );
    popover.open({
      ...editorRequest({ annotation: editableAnnotation({ comment: '#to' }), kind: 'annotation' }),
      onClose,
    });
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.setSelectionRange(3, 3);
    comment.dispatchEvent(new Event('select', { bubbles: true }));
    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(popover.isOpen).toBe(true);
    expect(popover.element.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);
    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );
    expect(popover.isOpen).toBe(false);
    expect(onClose).toHaveBeenCalledWith('escape');
    popover.destroy();
    host.remove();
  });

  it('reverts the pressed color when its immediate update is rejected', () => {
    const host = document.body.createDiv();
    const annotation = editableAnnotation();
    const onUpdate = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation, kind: 'annotation' }),
      onUpdate,
    });

    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    expect(annotation.color).toBe('#ffd400');
    expect(
      popover.element.querySelector('[data-editor-color="#ffd400"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      popover.element.querySelector('[data-editor-color="#5fb236"]')?.getAttribute('aria-pressed'),
    ).toBe('false');

    onUpdate.mockReturnValue(true);
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    expect(
      popover.element.querySelector('[data-editor-color="#5fb236"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    popover.destroy();
    host.remove();
  });

  it('persists a dirty comment atomically with an immediate color choice', () => {
    vi.useFakeTimers();
    try {
      const host = document.body.createDiv();
      const annotation = editableAnnotation({ comment: 'Before' });
      const onUpdate = vi.fn(() => true);
      const popover = new AnnotationEditorPopover(host);
      popover.open({
        ...editorRequest({ annotation, kind: 'annotation' }),
        onUpdate,
      });
      editComment(popover, 'QA persisted comment');

      popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

      expect(onUpdate).toHaveBeenCalledOnce();
      expect(onUpdate).toHaveBeenLastCalledWith({
        annotations: [annotation],
        color: '#5fb236',
        comment: 'QA persisted comment',
      });
      expect(popover.hasPendingChanges).toBe(false);
      vi.advanceTimersByTime(300);
      expect(onUpdate).toHaveBeenCalledOnce();
      popover.destroy();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a dirty comment draft when its atomic color update is rejected', async () => {
    vi.useFakeTimers();
    try {
      const host = document.body.createDiv();
      const annotation = editableAnnotation({ comment: 'Before' });
      const onUpdate = vi.fn(() => false);
      const popover = new AnnotationEditorPopover(host);
      popover.open({
        ...editorRequest({ annotation, kind: 'annotation' }),
        onUpdate,
      });
      editComment(popover, 'QA retained draft');

      popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

      expect(onUpdate).toHaveBeenLastCalledWith({
        annotations: [annotation],
        color: '#5fb236',
        comment: 'QA retained draft',
      });
      expect(popover.hasPendingChanges).toBe(true);
      expect(
        popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
      ).toBe('QA retained draft');
      onUpdate.mockReturnValue(true);
      await expect(popover.flushPendingChanges()).resolves.toBe(true);
      expect(onUpdate).toHaveBeenLastCalledWith({
        annotations: [annotation],
        comment: 'QA retained draft',
      });
      popover.destroy();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['rejects', (): boolean => false],
    [
      'throws',
      (): boolean => {
        throw new Error('metadata write failed');
      },
    ],
  ] as const)(
    'reverts an optimistic metadata preview when native persistence %s',
    async (_label, persist) => {
      const host = document.body.createDiv();
      const annotation = editableAnnotation({ comment: 'Persisted #Original' });
      const onPreviewUpdate = vi.fn();
      const onPreviewRevert = vi.fn();
      const onUpdate = vi.fn(persist);
      const popover = new AnnotationEditorPopover(host);
      popover.open({
        ...editorRequest({ annotation, kind: 'annotation' }),
        onPreviewRevert,
        onPreviewUpdate,
        onUpdate,
      });

      editComment(popover, 'Unsaved');
      expect(onPreviewUpdate).toHaveBeenLastCalledWith({
        annotations: [annotation],
        comment: 'Unsaved',
      });
      if (_label === 'throws') {
        await expect(popover.flushPendingChanges()).rejects.toThrow('failed');
      } else {
        await expect(popover.flushPendingChanges()).resolves.toBe(false);
      }
      expect(onPreviewRevert).toHaveBeenLastCalledWith({
        annotations: [annotation],
        comment: 'Persisted #Original',
      });
      expect(popover.isOpen).toBe(true);

      onUpdate.mockReturnValue(true);
      expect(popover.destroy()).toBe(true);
      host.remove();
    },
  );

  it('retains a rejected deferred creation delta for explicit retry', async () => {
    const host = document.body.createDiv();
    const creation = deferred<DocumentAnnotation>();
    const onUpdate = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
      onUpdate,
    });
    editComment(popover, 'Rejected creation draft');
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

    const created = editableAnnotation({ color: '#ffd400', comment: '' });
    creation.resolve(created);
    await Promise.resolve();
    await Promise.resolve();
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Rejected creation draft');
    expect(
      popover.element.querySelector('[data-editor-color="#5fb236"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(popover.hasPendingChanges).toBe(true);

    onUpdate.mockReturnValue(true);
    expect(popover.retryPendingUpdates()).toBe(true);
    expect(popover.hasPendingChanges).toBe(false);
    expect(onUpdate).toHaveBeenLastCalledWith({
      annotations: [created],
      color: '#5fb236',
      comment: 'Rejected creation draft',
    });

    popover.destroy();
    host.remove();
  });

  it('retains a thrown deferred creation delta for the next lifecycle flush', async () => {
    const host = document.body.createDiv();
    const creation = deferred<DocumentAnnotation>();
    const failure = new Error('native delta write failed');
    const onUpdate = vi
      .fn<(update: AnnotationEditorUpdate) => boolean>()
      .mockImplementationOnce(() => {
        throw failure;
      })
      .mockReturnValue(true);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
      onUpdate,
    });
    editComment(popover, 'Retry thrown creation draft');
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

    const created = editableAnnotation({ color: '#ffd400', comment: '' });
    creation.resolve(created);
    await Promise.resolve();
    await Promise.resolve();

    expect(popover.hasPendingChanges).toBe(true);
    await expect(popover.flushPendingChanges()).resolves.toBe(true);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdate).toHaveBeenLastCalledWith({
      annotations: [created],
      color: '#5fb236',
      comment: 'Retry thrown creation draft',
    });
    popover.destroy();
    host.remove();
  });

  it('does not replay a rejected creation delta after newer comment and color updates succeed', async () => {
    vi.useFakeTimers();
    try {
      const host = document.body.createDiv();
      const creation = deferred<DocumentAnnotation>();
      const onUpdate = vi.fn(() => true).mockReturnValueOnce(false);
      const popover = new AnnotationEditorPopover(host);
      popover.open({
        ...editorRequest({ kind: 'selection', selection: selection() }),
        onCreate: () => creation.promise,
        onUpdate,
      });
      editComment(popover, 'Rejected creation draft');
      popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();

      const created = editableAnnotation({ color: '#ffd400', comment: '' });
      creation.resolve(created);
      await Promise.resolve();
      await Promise.resolve();
      expect(popover.hasPendingChanges).toBe(true);

      editComment(popover, 'Newer accepted comment');
      vi.advanceTimersByTime(300);
      popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#ffd400"]')?.click();
      expect(onUpdate).toHaveBeenNthCalledWith(2, {
        annotations: [created],
        comment: 'Newer accepted comment',
      });
      expect(onUpdate).toHaveBeenNthCalledWith(3, {
        annotations: [created],
        color: '#ffd400',
      });
      expect(popover.hasPendingChanges).toBe(false);

      expect(popover.close('external')).toBe(true);
      expect(popover.retryPendingUpdates()).toBe(true);
      expect(onUpdate).toHaveBeenCalledTimes(3);

      popover.destroy();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failed creation draft when a later update belongs to another annotation', async () => {
    const host = document.body.createDiv();
    const creation = deferred<DocumentAnnotation>();
    const created = editableAnnotation({ comment: '' });
    const replacement = editableAnnotation({
      identity: { id: asAnnotationId('annotation-2'), kind: 'stable' },
    });
    const onUpdate = vi.fn(() => true).mockReturnValueOnce(false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: selection() }),
      onCreate: () => creation.promise,
      onUpdate,
    });
    editComment(popover, 'Draft for the first annotation');
    popover.open({ ...editorRequest({ annotation: replacement, kind: 'annotation' }), onUpdate });

    creation.resolve(created);
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.hasPendingChanges).toBe(true);

    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    expect(onUpdate).toHaveBeenNthCalledWith(2, {
      annotations: [replacement],
      color: '#5fb236',
    });
    expect(popover.hasPendingChanges).toBe(true);

    expect(popover.retryPendingUpdates()).toBe(true);
    expect(onUpdate).toHaveBeenLastCalledWith({
      annotations: [created],
      comment: 'Draft for the first annotation',
    });

    popover.destroy();
    host.remove();
  });

  it('refreshes suggestions on caret selection and rejects stale Enter or click origins', () => {
    const host = document.body.createDiv();
    const suggest = vi.fn((_kind: 'link' | 'tag', query: string) => {
      if (query === 'con')
        return [{ display: 'Concept', insertion: '[[Concept]]', path: 'Concept.md' }];
      if (query === 'oth') return [{ display: 'Other', insertion: '[[Other]]', path: 'Other.md' }];
      return [];
    });
    const popover = new AnnotationEditorPopover(host, { suggest });
    popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }));
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');

    comment.value = '[[con]] [[oth]]';
    comment.setSelectionRange(5, 5);
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(popover.element.querySelector('[role="listbox"]')?.textContent).toBe('Concept');
    comment.setSelectionRange(13, 13);
    comment.dispatchEvent(new Event('select', { bubbles: true }));
    expect(popover.element.querySelector('[role="listbox"]')?.textContent).toBe('Other');

    comment.value = '[[con]] [[changed]]';
    comment.setSelectionRange(17, 17);
    comment.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    expect(comment.value).toBe('[[con]] [[changed]]');
    expect(popover.element.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);

    comment.value = '[[con]]';
    comment.setSelectionRange(5, 5);
    comment.dispatchEvent(new Event('select', { bubbles: true }));
    const staleOption = popover.element.querySelector<HTMLElement>('[role="option"]');
    if (staleOption === null) throw new Error('Expected suggestion option.');
    comment.value = '[[changed]]';
    comment.setSelectionRange(9, 9);
    staleOption.click();
    expect(comment.value).toBe('[[changed]]');
    expect(popover.element.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);

    popover.destroy();
    host.remove();
  });

  it('flushes sub-debounce metadata before open replacement, target refresh, and destroy', () => {
    vi.useFakeTimers();
    try {
      const host = document.body.createDiv();
      const popover = new AnnotationEditorPopover(host);
      const onUpdate = vi.fn();
      const first = editableAnnotation();
      const second = editableAnnotation({
        comment: 'Second source #Two',
        identity: { id: asAnnotationId('annotation-2'), kind: 'stable' },
        links: [],
        tags: ['Two'],
      });
      const third = editableAnnotation({
        comment: 'Third source #Three',
        identity: { id: asAnnotationId('annotation-3'), kind: 'stable' },
        links: [],
        tags: ['Three'],
      });
      popover.open({ ...editorRequest({ annotation: first, kind: 'annotation' }), onUpdate });
      editComment(popover, 'Before replacement');
      popover.open({ ...editorRequest({ annotation: second, kind: 'annotation' }), onUpdate });
      expect(onUpdate).toHaveBeenNthCalledWith(1, {
        annotations: [first],
        comment: 'Before replacement',
      });

      editComment(popover, 'Before refresh');
      popover.updateTarget({ annotation: third, kind: 'annotation' });
      expect(onUpdate).toHaveBeenNthCalledWith(2, {
        annotations: [second],
        comment: 'Before refresh',
      });
      expect(
        popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
      ).toBe('Third source #Three');

      editComment(popover, 'Before destroy');
      popover.destroy();
      expect(onUpdate).toHaveBeenNthCalledWith(3, {
        annotations: [third],
        comment: 'Before destroy',
      });
      expect(onUpdate).toHaveBeenCalledTimes(3);
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('vetoes open replacement when the current draft update is rejected', () => {
    const host = document.body.createDiv();
    const first = editableAnnotation();
    const second = editableAnnotation({
      comment: 'Second source',
      identity: { id: asAnnotationId('annotation-2'), kind: 'stable' },
    });
    const onUpdate = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    expect(
      popover.open({ ...editorRequest({ annotation: first, kind: 'annotation' }), onUpdate }),
    ).toBe(true);
    editComment(popover, 'Rejected replacement draft');

    expect(
      popover.open({ ...editorRequest({ annotation: second, kind: 'annotation' }), onUpdate }),
    ).toBe(false);
    expect(popover.isOpen).toBe(true);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Rejected replacement draft');

    onUpdate.mockReturnValue(true);
    expect(
      popover.open({ ...editorRequest({ annotation: second, kind: 'annotation' }), onUpdate }),
    ).toBe(true);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Second source');
    popover.destroy();
    host.remove();
  });

  it('vetoes target refresh when the current draft update is rejected', () => {
    const host = document.body.createDiv();
    const first = editableAnnotation();
    const second = editableAnnotation({
      comment: 'Second source',
      identity: { id: asAnnotationId('annotation-2'), kind: 'stable' },
    });
    const onUpdate = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({ ...editorRequest({ annotation: first, kind: 'annotation' }), onUpdate });
    editComment(popover, 'Rejected refresh draft');

    expect(popover.updateTarget({ annotation: second, kind: 'annotation' })).toBe(false);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Rejected refresh draft');

    onUpdate.mockReturnValue(true);
    expect(popover.updateTarget({ annotation: second, kind: 'annotation' })).toBe(true);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Second source');
    popover.destroy();
    host.remove();
  });

  it('vetoes close and preserves its callback state when the current draft update is rejected', () => {
    const host = document.body.createDiv();
    const onClose = vi.fn();
    const onUpdate = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
      onUpdate,
    });
    editComment(popover, 'Rejected close draft');

    expect(popover.close('external')).toBe(false);
    expect(popover.isOpen).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    onUpdate.mockReturnValue(true);
    expect(popover.close('external')).toBe(true);
    expect(popover.isOpen).toBe(false);
    expect(onClose).toHaveBeenCalledWith('external');
    popover.destroy();
    host.remove();
  });

  it('vetoes destroy without removing state when the current draft update is rejected', () => {
    const host = document.body.createDiv();
    const onUpdate = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onUpdate,
    });
    editComment(popover, 'Rejected destroy draft');

    expect(popover.destroy()).toBe(false);
    expect(popover.isOpen).toBe(true);
    expect(popover.element.isConnected).toBe(true);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Rejected destroy draft');

    onUpdate.mockReturnValue(true);
    expect(popover.destroy()).toBe(true);
    expect(popover.isOpen).toBe(false);
    expect(popover.element.isConnected).toBe(false);
    host.remove();
  });

  it('flushes a dirty draft before delete and never updates after deletion', () => {
    const host = document.body.createDiv();
    const annotation = editableAnnotation();
    const events: string[] = [];
    const onClose = vi.fn(() => {
      events.push('close');
    });
    const onDelete = vi.fn(() => {
      events.push('delete');
      return true;
    });
    const onUpdate = vi.fn(() => {
      events.push('update');
      return true;
    });
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation, kind: 'annotation' }),
      onClose,
      onDelete,
      onUpdate,
    });
    editComment(popover, 'Saved before delete');

    popover.element.querySelector<HTMLButtonElement>('[data-action="delete-annotation"]')?.click();

    expect(events).toEqual(['update', 'delete', 'close']);
    expect(onUpdate).toHaveBeenCalledOnce();
    expect(onUpdate).toHaveBeenCalledWith({
      annotations: [annotation],
      comment: 'Saved before delete',
    });
    expect(onDelete).toHaveBeenCalledWith([annotation]);
    expect(popover.isOpen).toBe(false);
    popover.destroy();
    host.remove();
  });

  it('keeps a committed annotation open when its deletion is vetoed', () => {
    const host = document.body.createDiv();
    const annotation = editableAnnotation({ comment: 'Keep this note' });
    const onClose = vi.fn();
    const onDelete = vi.fn(() => false);
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation, kind: 'annotation' }),
      onClose,
      onDelete,
    });

    popover.element.querySelector<HTMLButtonElement>('[data-action="delete-annotation"]')?.click();

    expect(onDelete).toHaveBeenCalledWith([annotation]);
    expect(onClose).not.toHaveBeenCalled();
    expect(popover.isOpen).toBe(true);
    expect(popover.element.hidden).toBe(false);

    popover.destroy();
    host.remove();
  });

  it('vetoes delete when the dirty draft flush is rejected and preserves retry ordering', () => {
    const host = document.body.createDiv();
    const annotation = editableAnnotation();
    const events: string[] = [];
    let acceptUpdate = false;
    const onClose = vi.fn(() => {
      events.push('close');
    });
    const onDelete = vi.fn(() => {
      events.push('delete');
      return true;
    });
    const onUpdate = vi.fn(() => {
      events.push(acceptUpdate ? 'update:accepted' : 'update:rejected');
      return acceptUpdate;
    });
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation, kind: 'annotation' }),
      onClose,
      onDelete,
      onUpdate,
    });
    editComment(popover, 'Rejected before delete');

    popover.element.querySelector<HTMLButtonElement>('[data-action="delete-annotation"]')?.click();
    expect(events).toEqual(['update:rejected']);
    expect(onDelete).not.toHaveBeenCalled();
    expect(popover.isOpen).toBe(true);
    expect(
      popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.value,
    ).toBe('Rejected before delete');

    acceptUpdate = true;
    popover.element.querySelector<HTMLButtonElement>('[data-action="delete-annotation"]')?.click();
    expect(events).toEqual(['update:rejected', 'update:accepted', 'delete', 'close']);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onDelete).toHaveBeenCalledOnce();
    expect(popover.isOpen).toBe(false);
    popover.destroy();
    host.remove();
  });

  it('preserves selection pointer-down and transitions the same node through focus-safe lifecycle closes', async () => {
    const host = document.body.createDiv();
    const invoker = host.createEl('button');
    invoker.focus();
    const created = editableAnnotation({ color: '#5fb236' });
    const onCreate = vi.fn(async () => created);
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    const chosenSelection = selection();
    const openSelection = () => {
      popover.open({
        ...editorRequest({ kind: 'selection', selection: chosenSelection }),
        onClose,
        onCreate,
      });
    };
    openSelection();
    const sameNode = popover.element;
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    comment.value = 'Caret range';
    comment.setSelectionRange(2, 7);
    const insidePointer = new Event('pointerdown', { bubbles: true, cancelable: true });
    comment.dispatchEvent(insidePointer);
    expect(insidePointer.defaultPrevented).toBe(false);
    expect([comment.selectionStart, comment.selectionEnd]).toEqual([2, 7]);
    const editable = host.createDiv();
    editable.setAttribute('contenteditable', 'true');
    popover.element.append(editable);
    const editablePointer = new Event('pointerdown', { bubbles: true, cancelable: true });
    editable.dispatchEvent(editablePointer);
    expect(editablePointer.defaultPrevented).toBe(false);
    const swatchPointer = new Event('pointerdown', { bubbles: true, cancelable: true });
    popover.element.querySelector('[data-editor-color]')?.dispatchEvent(swatchPointer);
    expect(swatchPointer.defaultPrevented).toBe(true);
    comment.focus();
    expect(host.ownerDocument.activeElement).toBe(comment);
    expect(popover.element.hidden).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(popover.element).toBe(sameNode);
    expect(popover.element.isConnected).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(popover.element.querySelector('[data-action="delete-annotation"]')).not.toBeNull();

    popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.focus();
    expect(popover.element.hidden).toBe(false);
    popover.element.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );
    expect(popover.element.hidden).toBe(true);
    expect(onClose).toHaveBeenLastCalledWith('escape', { focusTarget: invoker });
    expect(host.ownerDocument.activeElement).toBe(invoker);

    openSelection();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    expect(popover.element.hidden).toBe(true);
    expect(onClose).toHaveBeenLastCalledWith('click-away');
    expect(onCreate).toHaveBeenCalledOnce();

    popover.destroy();
    host.remove();
  });

  it('stays open while focus returns to the owning annotation card', () => {
    const host = document.body.createDiv();
    const card = host.createEl('button');
    card.className = 'abyss-annotation-card';
    card.setAttribute('aria-current', 'true');
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });

    card.focus();
    card.dispatchEvent(new Event('pointerdown', { bubbles: true }));

    expect(popover.isOpen).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it('stays open until a different annotation card can activate its own target', () => {
    const host = document.body.createDiv();
    const currentCard = host.createEl('button');
    currentCard.className = 'abyss-annotation-card';
    currentCard.setAttribute('aria-current', 'true');
    const nextCard = host.createEl('button');
    nextCard.className = 'abyss-annotation-card';
    nextCard.setAttribute('aria-current', 'false');
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });

    nextCard.dispatchEvent(new Event('pointerdown', { bubbles: true }));

    expect(popover.isOpen).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it('forwards the focusable pointer-dismissal target without restoring the prior invoker', () => {
    const host = document.body.createDiv();
    const invoker = host.createEl('button');
    const search = host.createEl('input', { type: 'search' });
    invoker.focus();
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });

    search.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));

    expect(onClose.mock.calls).toEqual([['click-away', { focusTarget: search }]]);
    expect(host.ownerDocument.activeElement).toBe(invoker);
    popover.destroy();
    host.remove();
  });

  it('forwards the restored invoker when Escape closes the popover', () => {
    const host = document.body.createDiv();
    const invoker = host.createDiv();
    invoker.tabIndex = 0;
    invoker.focus();
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });
    popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.focus();

    popover.element.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );

    expect(host.ownerDocument.activeElement).toBe(invoker);
    expect(onClose).toHaveBeenCalledExactlyOnceWith('escape', { focusTarget: invoker });
    popover.destroy();
    host.remove();
  });

  it('forwards a keyboard focus-away custom control and excludes aria-disabled controls', async () => {
    const host = document.body.createDiv();
    const enabled = document.body.createDiv();
    enabled.tabIndex = 0;
    const disabled = document.body.createDiv();
    disabled.tabIndex = 0;
    disabled.setAttribute('aria-disabled', 'true');
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });

    disabled.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledExactlyOnceWith('click-away');

    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });
    enabled.focus();
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(onClose).toHaveBeenLastCalledWith('focus-away', { focusTarget: enabled });
    popover.destroy();
    enabled.remove();
    disabled.remove();
    host.remove();
  });

  it('keeps a materialized selection open when save replacement focuses the disabled editor layer', async () => {
    const host = document.body.createDiv();
    const oldLayer = host.createDiv({ cls: 'annotationEditorLayer' });
    const oldEditor = oldLayer.createEl('button', { cls: 'highlightEditor selectedEditor' });
    const creation = deferred<DocumentAnnotation>();
    const chosenSelection = selection();
    const onClose = vi.fn();
    const onCreate = vi.fn(() => creation.promise);
    const popover = new AnnotationEditorPopover(host);
    popover.setAnnotationTargets(annotationTargets);
    popover.open({
      ...editorRequest({ kind: 'selection', selection: chosenSelection }),
      onClose,
      onCreate,
    });
    const samePopover = popover.element;
    const comment = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
    if (comment === null) throw new Error('Expected comment field.');
    oldEditor.focus();
    comment.focus();
    popover.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      color: '#5fb236',
      comment: '',
      selection: chosenSelection,
    });
    creation.resolve(editableAnnotation({ color: '#5fb236', comment: '' }));
    await Promise.resolve();
    await Promise.resolve();

    oldLayer.remove();
    const replacementLayer = host.createDiv({
      cls: 'annotationEditorLayer disabled nonEditing',
    });
    replacementLayer.tabIndex = -1;
    replacementLayer.focus();
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect({
      layerFocused: host.ownerDocument.activeElement === replacementLayer,
      oldDisconnected: !oldLayer.isConnected,
      sameConnectedPopover: popover.element === samePopover && samePopover.isConnected,
    }).toEqual({
      layerFocused: true,
      oldDisconnected: true,
      sameConnectedPopover: true,
    });
    expect(popover.isOpen).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    popover.destroy();
    replacementLayer.remove();
    host.remove();
  });

  it('closes on pointer-down over a blank disabled editor layer', () => {
    const host = document.body.createDiv();
    const disabledLayer = host.createDiv({ cls: 'annotationEditorLayer disabled nonEditing' });
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.setAnnotationTargets(annotationTargets);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });

    disabledLayer.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));

    expect(popover.isOpen).toBe(false);
    expect(onClose).toHaveBeenCalledExactlyOnceWith('click-away');
    popover.destroy();
    host.remove();
  });

  it('closes when a disabled editor layer in another reader receives focus', async () => {
    const host = document.body.createDiv();
    const otherReader = document.body.createDiv({ cls: 'abyss-documents' });
    const otherLayer = otherReader.createDiv({
      cls: 'annotationEditorLayer disabled nonEditing',
    });
    otherLayer.tabIndex = -1;
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.setAnnotationTargets(annotationTargets);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });
    popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.focus();

    otherLayer.focus();
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(popover.isOpen).toBe(false);
    expect(onClose).toHaveBeenCalledExactlyOnceWith('focus-away');
    popover.destroy();
    otherReader.remove();
    host.remove();
  });

  it('keeps an annotation editor open across the current PDF viewer focus handoff', async () => {
    const host = document.body.createDiv({ cls: 'abyss-documents' });
    const viewer = host.createDiv({ attr: { 'data-document-viewport': '' } });
    viewer.tabIndex = -1;
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });
    popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.focus();

    viewer.focus();
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(popover.isOpen).toBe(true);
    expect(popover.element.hidden).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    popover.destroy();
    host.remove();
  });

  it('closes with focus-away when focus moves to an unrelated control', async () => {
    const host = document.body.createDiv();
    const unrelated = document.body.createEl('button');
    const onClose = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotation: editableAnnotation(), kind: 'annotation' }),
      onClose,
    });
    popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]')?.focus();

    unrelated.focus();
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(popover.isOpen).toBe(false);
    expect(popover.element.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledExactlyOnceWith('focus-away', {
      focusTarget: unrelated,
    });
    popover.destroy();
    unrelated.remove();
    host.remove();
  });

  it('keeps exact multiple selection visible while disabling unsafe batch controls', () => {
    const host = document.body.createDiv();
    const first = editableAnnotation();
    const second = editableAnnotation({
      identity: { id: asAnnotationId('annotation-2'), kind: 'stable' },
      selectedText: 'Another passage',
    });
    const onUpdate = vi.fn();
    const onDelete = vi.fn();
    const popover = new AnnotationEditorPopover(host);
    popover.open({
      ...editorRequest({ annotations: [first, second], kind: 'multiple' }),
      onDelete,
      onUpdate,
    });

    expect(popover.element.querySelector('[role="status"]')?.textContent).toContain(
      '2 annotations selected',
    );
    expect(
      popover.element.querySelector<HTMLElement>('.abyss-annotation-editor-metadata')?.hidden,
    ).toBe(true);
    expect(
      Array.from(popover.element.querySelectorAll('button[data-action]'), (button) =>
        button.getAttribute('aria-label'),
      ),
    ).toEqual(['Delete annotations']);
    const swatches = Array.from(
      popover.element.querySelectorAll<HTMLButtonElement>('[data-editor-color]'),
    );
    const deleteButton = popover.element.querySelector<HTMLButtonElement>(
      '[data-action="delete-annotation"]',
    );
    expect(swatches.every((button) => button.disabled)).toBe(true);
    expect(deleteButton?.disabled).toBe(true);
    expect(swatches[0]?.getAttribute('aria-describedby')).toBe(
      popover.element.querySelector('[data-batch-unavailable]')?.id,
    );
    expect(popover.element.querySelector('[data-batch-unavailable]')?.textContent).toContain(
      'cannot be changed together safely',
    );
    swatches[1]?.click();
    deleteButton?.click();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();

    popover.open(editorRequest({ annotation: first, kind: 'readonly' }));
    const readOnly = popover.element.querySelector<HTMLElement>(
      '.abyss-annotation-editor-readonly-metadata',
    );
    expect(readOnly?.hidden).toBe(false);
    expect(readOnly?.textContent).toContain('Reader prose');
    expect(readOnly?.textContent).toContain('#Important');
    expect(readOnly?.textContent).toContain('[[Concept]]');
    expect(readOnly?.querySelector('input, textarea, button')).toBeNull();
    expect(
      popover.element.querySelector<HTMLElement>('.abyss-annotation-editor-palette')?.hidden,
    ).toBe(true);
    expect(popover.element.querySelectorAll('button[data-action]')).toHaveLength(0);

    popover.destroy();
    host.remove();
  });

  it('does not render a blank comment field for a read-only annotation without metadata', () => {
    const host = document.body.createDiv();
    const annotation = editableAnnotation({ comment: '' });
    const popover = new AnnotationEditorPopover(host);
    popover.open(editorRequest({ annotation, kind: 'readonly' }));

    expect(popover.element.querySelector('[data-field="comment"]')).toBeNull();
    expect(popover.element.querySelector('[role="status"]')?.textContent).toBe(
      'Read-only annotation',
    );
    expect(popover.element.querySelector('[data-action]')).toBeNull();

    popover.destroy();
    host.remove();
  });

  it('cannot reopen after destruction and keeps teardown idempotent', () => {
    const host = document.body.createDiv();
    const popover = new AnnotationEditorPopover(host);

    expect(popover.destroy()).toBe(true);
    expect(popover.destroy()).toBe(true);
    expect(() =>
      popover.open(editorRequest({ annotation: editableAnnotation(), kind: 'annotation' })),
    ).toThrow(DOMException);
    expect(popover.element.isConnected).toBe(false);

    host.remove();
  });
});

it('moves palette focus independently from color edits and disposes the previous group', () => {
  const host = document.body.createDiv();
  const editor = new AnnotationEditorPopover(host);
  const request = editorRequest({ kind: 'annotation', annotation: editableAnnotation() });
  editor.open(request);
  const [first, second] = editor.element.querySelectorAll<HTMLButtonElement>('[data-editor-color]');
  if (first === undefined || second === undefined) throw new Error('Missing palette');
  first.focus();
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  expect(document.activeElement).toBe(second);
  expect(second.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);
  expect(request.onUpdate).not.toHaveBeenCalled();
  editor.destroy();
  host.remove();
});

it('reuses the selection controls while dragging a handle and commits the expanded range', () => {
  const host = document.body.createDiv();
  const editor = new AnnotationEditorPopover(host);
  const range = { ...selection(), adjustable: true, input: 'touch' as const };
  const initial = editorRequest({ kind: 'selection', selection: range });
  const expanded = { ...range, token: 'expanded', text: 'Selected passage plus more' };
  const next = editorRequest({ kind: 'selection', selection: expanded });
  try {
    editor.open(initial);
    const swatch = editor.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]');
    editor.open(next);
    expect(swatch?.isConnected).toBe(true);
    swatch?.click();
    expect(initial.onCreate).not.toHaveBeenCalled();
    expect(next.onCreate).toHaveBeenCalledWith(expect.objectContaining({ selection: expanded }));
  } finally {
    editor.destroy();
    host.remove();
  }
});

it('leaves room for touch handles at the bottom of the page until the comment takes focus', () => {
  const host = document.body.createDiv();
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('coarse') }));
  const viewport = host.createDiv();
  viewport.dataset['documentViewport'] = '';
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 650));
  const editor = new AnnotationEditorPopover(host);
  try {
    vi.spyOn(editor.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 144));
    const rect = { left: 20, top: 540, bottom: 562, right: 130, width: 110, height: 22 };
    editor.open({
      ...editorRequest({
        kind: 'selection',
        selection: { ...selection(), input: 'touch', clientRect: rect, clientRects: [rect] },
      }),
      position: { x: 130, y: 562 },
    });
    expect(Number.parseFloat(editor.element.style.top) + 144).toBeLessThan(540);
    expect(document.activeElement).not.toBe(editor.element.querySelector('textarea'));
  } finally {
    editor.destroy();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps the sheet above a low book passage after picking a color until typing starts', async () => {
  const host = document.body.createDiv();
  document.body.addClass('is-mobile');
  const editor = new AnnotationEditorPopover(host);
  try {
    Object.defineProperty(editor.element, 'offsetParent', { value: host });
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));
    vi.spyOn(editor.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 120));
    const line = new DOMRect(20, 540, 160, 24);
    const passage: TextSelection = {
      ...selection(),
      input: 'touch',
      adjustable: true,
      clientRect: line,
      clientRects: [line],
    };
    const mark = editableAnnotation({
      anchor: {
        kind: 'reflowable-text',
        selector: { exact: passage.text, prefix: '', suffix: '' },
        progression: null,
      },
      color: '#5fb236',
      comment: '',
    });
    editor.open({
      ...editorRequest({ kind: 'selection', selection: passage }),
      onCreate: () => mark,
      resolveAnchor: () => line,
    });
    expect(editor.element.style.top).toBe('8px');
    editor.element.querySelector<HTMLButtonElement>('[data-editor-color="#5fb236"]')?.click();
    await vi.waitFor(() => {
      expect(editor.element.querySelector('[data-action="dismiss-selection"]')).toBeNull();
    });
    expect(editor.element.style.top).toBe('8px');
    window.dispatchEvent(new Event('resize'));
    await new Promise(requestAnimationFrame);
    expect(editor.element.style.top).toBe('8px');
    editor.element.querySelector('textarea')?.focus();
    expect(editor.element.style.bottom).toBe('8px');
  } finally {
    editor.destroy();
    host.remove();
    document.body.removeClass('is-mobile');
  }
});

it('pins the sheet to the reader bottom before the next keyboard animation frame', () => {
  const host = document.body.createDiv();
  document.body.addClass('is-mobile');
  const editor = new AnnotationEditorPopover(host);
  try {
    Object.defineProperty(editor.element, 'offsetParent', { value: host });
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40, 360, 600));
    vi.spyOn(editor.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 120));
    editor.open(editorRequest({ kind: 'annotation', annotation: editableAnnotation() }));
    expect(editor.element.style.bottom).toBe('8px');
    expect(editor.element.style.top).toBe('');
    editor.element.querySelector('textarea')?.focus();
    expect(editor.element.style.bottom).toBe('8px');
  } finally {
    editor.destroy();
    host.remove();
    document.body.removeClass('is-mobile');
  }
});

it.each([390, 1080])('anchors the touch sheet above a panning keyboard at %ipx', async (width) => {
  const host = document.body.createDiv();
  const visual = Object.assign(new EventTarget(), {
    height: 360,
    width,
    offsetTop: 10,
    offsetLeft: 0,
    scale: 1,
  });
  vi.stubGlobal('visualViewport', visual);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('coarse'),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const editor = new AnnotationEditorPopover(host);
  try {
    vi.spyOn(editor.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 304, 120));
    let anchor: DOMRect | null = new DOMRect(100, 160, 20, 10);
    editor.open({
      ...editorRequest({ kind: 'annotation', annotation: editableAnnotation() }),
      resolveAnchor: () => anchor,
    });
    editor.element.querySelector('textarea')?.focus();
    anchor = new DOMRect(100, 600, 20, 10);
    expect(editor.element.dataset['presentation']).toBe('sheet');
    expect(editor.element.style.top).toBe('242px');
    visual.offsetTop = 60;
    visual.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => {
      expect(editor.element.style.top).toBe('292px');
    });
    // Keyboard animation can cause a renderer refit with no live anchor.
    anchor = null;
    visual.height = 310;
    visual.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(editor.element.style.top).toBe('242px');
    });
    expect(editor.isOpen).toBe(true);
    expect(document.activeElement).toBe(editor.element.querySelector('textarea'));
    // Choosing a color moves focus from the comment and hides the keyboard.
    editor.element.querySelector('button')?.focus();
    visual.height = 360;
    visual.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(editor.element.style.top).toBe('292px');
    });
    expect(editor.isOpen).toBe(true);
  } finally {
    editor.destroy();
    vi.unstubAllGlobals();
    host.remove();
  }
});

it('provides one keyboard stop and one action per color with duplicate palette entries', () => {
  const host = document.body.createDiv();
  const editor = new AnnotationEditorPopover(host);
  editor.open({
    ...editorRequest({ kind: 'annotation', annotation: editableAnnotation() }),
    palette: [...palette, ...palette],
  });
  const colors = Array.from(
    editor.element.querySelectorAll<HTMLButtonElement>('[data-editor-color]'),
  );
  expect(colors.filter((button) => button.tabIndex === 0)).toHaveLength(1);
  expect(colors).toHaveLength(2);
  colors[0]?.focus();
  colors[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  expect(document.activeElement).toBe(colors[1]);
  editor.destroy();
  host.remove();
});

it('keeps touch metadata compact and the suggestion list above the keyboard', () => {
  const host = document.body.createDiv();
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), {
      height: 360,
      width: 390,
      offsetTop: 10,
      offsetLeft: 0,
      scale: 1,
    }),
  );
  const editor = new AnnotationEditorPopover(host, {
    suggest: () => [{ display: '#topic', insertion: '#topic' }],
  });
  try {
    const comment = editor.element.querySelector('textarea');
    if (comment === null) throw new Error('Missing comment');
    vi.spyOn(editor.element, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 304, comment.getAttribute('aria-expanded') === 'true' ? 180 : 120),
    );
    editor.open(editorRequest({ kind: 'readonly', annotation: editableAnnotation() }));
    expect(parseFloat(editor.element.style.maxWidth)).toBeLessThanOrEqual(320);
    editor.open(editorRequest({ kind: 'annotation', annotation: editableAnnotation() }));
    expect(editor.element.style.top).toBe('242px');
    comment.focus();
    comment.value = '#to';
    comment.setSelectionRange(3, 3);
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.element.style.top).toBe('182px');
    comment.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    );
    expect(editor.element.style.top).toBe('242px');
    comment.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Escape',
        isComposing: true,
      }),
    );
    expect(editor.isOpen).toBe(true);
  } finally {
    editor.destroy();
    vi.unstubAllGlobals();
    host.remove();
  }
});

it('never creates or updates an annotation from a partial IME draft', async () => {
  const host = document.body.createDiv();
  const popover = new AnnotationEditorPopover(host);
  const field = popover.element.querySelector<HTMLTextAreaElement>('[aria-label="Comment"]');
  if (field === null) throw new Error('Missing comment');
  const start = (): void => {
    field.dispatchEvent(new Event('compositionstart'));
    field.value = 'にh';
    field.dispatchEvent(new InputEvent('input', { isComposing: true }));
  };
  const finish = (): void => {
    field.value = '日本';
    field.dispatchEvent(new Event('compositionend'));
    field.dispatchEvent(new InputEvent('input'));
  };
  try {
    const edit = editorRequest({ kind: 'annotation', annotation: editableAnnotation() });
    popover.open(edit);
    editComment(popover, 'before');
    start();
    await popover.flushPendingChanges();
    expect(edit.onUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ comment: 'before' }),
    );
    finish();
    await popover.flushPendingChanges();
    expect(edit.onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ comment: '日本' }));
    const create = editorRequest({ kind: 'selection', selection: selection() });
    popover.open(create);
    start();
    expect(create.onCreate).not.toHaveBeenCalled();
    finish();
    expect(create.onCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ comment: '日本' }),
    );
  } finally {
    popover.destroy();
    host.remove();
  }
});

it('keeps the active suggestion in view and suppresses suggestions until composition ends', () => {
  const host = document.body.createDiv();
  const suggest = vi.fn(() =>
    Array.from({ length: 15 }, (_, index) => ({
      display: `#topic${index}`,
      insertion: `#topic${index}`,
    })),
  );
  const editor = new AnnotationEditorPopover(host, { suggest });
  try {
    editor.open(editorRequest({ kind: 'annotation', annotation: editableAnnotation() }));
    const field = editor.element.querySelector('textarea');
    if (field === null) throw new Error('Missing comment');
    field.focus();
    field.dispatchEvent(new Event('compositionstart'));
    field.value = '#to';
    field.setSelectionRange(3, 3);
    field.dispatchEvent(new Event('select'));
    expect(suggest).not.toHaveBeenCalled();
    field.dispatchEvent(new Event('compositionend'));
    const option = editor.element.querySelectorAll<HTMLElement>('[role="option"]')[10];
    if (option === undefined) throw new Error('No suggestion');
    const scroll = vi.fn();
    option.scrollIntoView = scroll;
    for (let i = 0; i < 10; i += 1)
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
    expect(field.getAttribute('aria-activedescendant')).toBe(option.id);
  } finally {
    editor.destroy();
    host.remove();
  }
});

it('preserves a live IME draft while an earlier selection creation settles', async () => {
  const host = document.body.createDiv();
  const editor = new AnnotationEditorPopover(host);
  const creation = deferred<DocumentAnnotation>();
  const request = {
    ...editorRequest({ kind: 'selection', selection: selection() }),
    onCreate: () => creation.promise,
  };
  try {
    editor.open(request);
    editComment(editor, 'before');
    const field = editor.element.querySelector('textarea');
    if (field === null) throw new Error('Missing comment');
    field.dispatchEvent(new Event('compositionstart'));
    field.value = 'beforeにh';
    field.dispatchEvent(new InputEvent('input', { isComposing: true }));
    creation.resolve(editableAnnotation({ comment: 'before' }));
    await creation.promise;
    expect(field.value).toBe('beforeにh');
    field.value = 'before日本';
    field.dispatchEvent(new Event('compositionend'));
    await editor.flushPendingChanges();
    expect(request.onUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ comment: 'before日本' }),
    );
  } finally {
    editor.destroy();
    host.remove();
  }
});

it('persists a pasted IME value again after switching to another annotation', async () => {
  const host = document.body.createDiv();
  const editor = new AnnotationEditorPopover(host);
  try {
    const open = () => {
      const request = editorRequest({
        kind: 'annotation',
        annotation: editableAnnotation({ comment: '' }),
      });
      editor.open(request);
      return request;
    };
    const first = open();
    const field = editor.element.querySelector('textarea');
    if (field === null) throw new Error('Missing comment');
    field.dispatchEvent(new Event('compositionstart'));
    field.value = '日本';
    field.dispatchEvent(new Event('compositionend'));
    await editor.flushPendingChanges();
    expect(first.onUpdate).toHaveBeenCalledTimes(1);
    editor.close();
    const next = open();
    field.value = '日本';
    field.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
    await editor.flushPendingChanges();
    expect(next.onUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ comment: '日本' }),
    );
  } finally {
    editor.destroy();
    host.remove();
  }
});

it('offers Copy image at the area itself, only if the adapter allows copying', () => {
  const host = document.body.createDiv();
  const popover = new AnnotationEditorPopover(host);
  const annotation = editableAnnotation({ type: 'area' });
  const request = editorRequest({ kind: 'annotation', annotation });
  const onCopyImage = vi.fn();
  const selector = '[data-action="copy-image"]';
  popover.open({ ...request, onCopyImage });
  const button = popover.element.querySelector<HTMLButtonElement>(selector);
  expect(button?.getAttribute('aria-label')).toBe('Copy image');
  button?.click();
  expect(onCopyImage).toHaveBeenCalledWith(annotation);
  popover.open(request);
  expect(popover.element.querySelector(selector)).toBeNull();
  popover.open({
    ...editorRequest({ kind: 'annotation', annotation: editableAnnotation() }),
    onCopyImage,
  });
  expect(popover.element.querySelector(selector)).toBeNull();
  popover.destroy();
  host.remove();
});

it('holds the original page layout and pans only the covered passage while editing on a tablet', async () => {
  const root = document.body.createDiv(),
    surface = root.createDiv();
  document.body.addClass('is-mobile');
  const editor = new AnnotationEditorPopover(root);
  let width = 1280,
    height = 591;
  try {
    Object.defineProperty(editor.element, 'offsetParent', { value: root });
    vi.spyOn(root, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, width, 177 + height),
    );
    vi.spyOn(surface, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 177, width, height),
    );
    vi.spyOn(editor.element, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(400, 177 + height - 118, 480, 110),
    );
    editor.setAnnotationTargets(undefined, surface);
    editor.open({
      ...editorRequest({ kind: 'annotation', annotation: editableAnnotation() }),
      resolveAnchor: () => new DOMRect(250, 633, 150, 21),
    });
    expect(surface.style.getPropertyValue('--abyss-reading-height')).toBe('');
    editor.element.querySelector('textarea')?.focus();
    expect(surface.style.getPropertyValue('--abyss-reading-height')).toBe('591px');
    height = 255;
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(parseFloat(surface.style.getPropertyValue('--abyss-reading-lift'))).toBeLessThan(-340);
    });
    expect(editor.isOpen).toBe(true);
    height = 591;
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(surface.style.getPropertyValue('--abyss-reading-lift')).toBe('0px');
    });
    const input = editor.element.querySelector('textarea');
    input?.blur();
    editor.open({
      ...editorRequest({ kind: 'annotation', annotation: editableAnnotation() }),
      resolveAnchor: () => new DOMRect(250, 220, 150, 20),
    });
    expect(surface.style.getPropertyValue('--abyss-reading-height')).toBe('');
    input?.focus();
    expect(surface.style.getPropertyValue('--abyss-reading-height')).toBe('591px');
    height = 255;
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(surface.style.getPropertyValue('--abyss-reading-lift')).toBe('0px');
    });
    width = 720;
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(surface.style.getPropertyValue('--abyss-reading-height')).toBe('');
    });
    input?.blur();
    height = 600;
    input?.focus();
    expect(surface.style.getPropertyValue('--abyss-reading-height')).toBe('600px');
    editor.close();
    expect(surface.style.getPropertyValue('--abyss-reading-lift')).toBe('');
  } finally {
    editor.destroy();
    root.remove();
    document.body.removeClass('is-mobile');
  }
});
