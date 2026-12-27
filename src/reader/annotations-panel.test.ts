import { Menu } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { asAnnotationId } from '../document-core/annotations.js';
import type { DocumentLocation } from '../document-core/document.js';
import {
  beginPluginActivation,
  endPluginActivation,
  readerPerformanceSnapshot,
} from '../reader-performance.js';
import type { AnnotationProjectionRow } from './annotation-projection.js';
import { AnnotationsPanel, type AnnotationPanelActivation } from './annotations-panel.js';
import { ownerWindow } from './owner-dom.js';
import { ReaderSidebar } from './sidebar.js';

function annotation(
  index: number,
  overrides: Partial<DocumentAnnotation> = {},
): DocumentAnnotation {
  return {
    identity: { kind: 'stable', id: asAnnotationId(`annotation-${index}`) },
    type: 'highlight',
    anchor: {
      kind: 'fixed-page',
      pageIndex: index,
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'point', point: { x: 0, y: 0 } },
    },
    color: '#ffd400',
    selectedText: `Concept ${index}`,
    author: '',
    createdAt: null,
    modifiedAt: null,
    comment: index % 2 === 0 ? '#Theory [[Foundations]]' : '#Other',
    tags: index % 2 === 0 ? ['Theory'] : ['Other'],
    links: index % 2 === 0 ? ['Foundations'] : [],
    capabilities: {
      geometry: { available: false, reason: { code: 'document-read-only', message: 'Read only' } },
      comment: { available: false, reason: { code: 'document-read-only', message: 'Read only' } },
      color: { available: false, reason: { code: 'document-read-only', message: 'Read only' } },
      deletion: { available: false, reason: { code: 'document-read-only', message: 'Read only' } },
      metadata: { available: false, reason: { code: 'document-read-only', message: 'Read only' } },
      conversions: {
        highlight: { available: false, reason: { code: 'lossy-conversion', message: 'No' } },
        underline: { available: false, reason: { code: 'lossy-conversion', message: 'No' } },
      },
    },
    ...overrides,
  };
}

function annotationScrollHost(root: HTMLElement): HTMLElement {
  const scrollHost = root.querySelector<HTMLElement>('[data-annotation-scroll-host]');
  if (scrollHost === null) throw new Error('Expected annotation scroll host.');
  return scrollHost;
}

function annotationFooter(root: HTMLElement): HTMLElement {
  const footer = root.querySelector<HTMLElement>('[data-annotation-footer]');
  if (footer === null) throw new Error('Expected annotation footer.');
  return footer;
}

function cardMenuChoices() {
  const choices = new Map<string, () => void>();
  vi.spyOn(Menu.prototype, 'addItem').mockImplementation(function (this: Menu, callback) {
    let title = '';
    const item = {
      setTitle(text: string) {
        title = text;
        return item;
      },
      setIcon() {
        return item;
      },
      onClick(action: () => void) {
        choices.set(title, action);
        return item;
      },
    };
    callback(item as never);
    return this;
  });
  return choices;
}

describe('AnnotationsPanel', () => {
  it('orders both loaded and live cards by page and position, including reversed ink and multiline text', () => {
    const panel = new AnnotationsPanel(document.body.createDiv(), { onNavigate: vi.fn() });
    const base = {
      kind: 'fixed-page',
      pageIndex: 0,
      coordinateSpace: 'page-points-top-left',
    } as const;
    const quad = (x: number, y: number) => ({
      topLeft: { x, y },
      topRight: { x: x + 10, y },
      bottomLeft: { x, y: y + 8 },
      bottomRight: { x: x + 10, y: y + 8 },
    });
    const inkY = vi.fn(() => 94);
    const source = [
      annotation(4),
      annotation(3, {
        anchor: {
          ...base,
          geometry: { kind: 'rectangle', rectangle: { x: 5, y: 90, width: 3, height: 9 } },
        },
      }),
      annotation(2, {
        type: 'ink',
        anchor: {
          ...base,
          geometry: {
            kind: 'ink',
            paths: [
              [
                {
                  x: 20,
                  get y() {
                    return inkY();
                  },
                },
                { x: 20, y: 30 },
              ],
            ],
          },
        },
      }),
      annotation(1, {
        anchor: {
          ...base,
          geometry: { kind: 'quadrilaterals', quadrilaterals: [quad(2, 70), quad(5, 30)] },
        },
      }),
      annotation(0),
    ];
    const expected = [0, 1, 2, 3, 4].map((i) => `annotation-${i}`);
    panel.setAnnotations(source);
    expect(panel.visibleIds()).toEqual(expected);
    const rows = source.map((item, i) => ({
      annotation: item,
      key: String(i),
      nativeId: String(i),
      writable: true,
    }));
    panel.setProjectedAnnotations(rows);
    expect(panel.visibleIds()).toEqual(expected);
    expect(inkY).toHaveBeenCalled();
    inkY.mockClear();
    panel.setProjectedAnnotations(
      rows.map((row, i) =>
        i === 0 ? { ...row, annotation: { ...row.annotation, comment: 'edited' } } : row,
      ),
    );
    expect(inkY).not.toHaveBeenCalled();
    expect(panel.visibleIds()).toEqual(expected);
    panel.setProjectedAnnotations(rows.slice(1));
    expect(inkY).not.toHaveBeenCalled();
    expect(panel.visibleIds()).toEqual(expected.slice(0, -1));
    expect(source[0]?.selectedText).toBe('Concept 4');
    panel.destroy();
  });

  it('animates only inserted, departing and displaced cards without keeping a second interactive row', () => {
    const host = document.body.createDiv();
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    const rows = [0, 1, 2].map((index) => ({
      key: `row-${index}`,
      annotation: annotation(index),
      nativeId: `id-${index}`,
      writable: true,
    }));
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
    const calls: HTMLElement[] = [];
    const cancel = vi.fn();
    const running: Animation[] = [];
    const frames: unknown[] = [];
    HTMLElement.prototype.animate = function (this: HTMLElement, keyframes) {
      frames.push(keyframes);
      calls.push(this);
      const effect = { cancel } as unknown as Animation;
      running.push(effect);
      return effect;
    };
    try {
      const motion = vi.fn(() => ({ matches: false }));
      vi.stubGlobal('matchMedia', motion);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        const index = Number(
          this.querySelector<HTMLElement>('[data-annotation-index]')?.dataset['annotationIndex'] ??
            0,
        );
        return new DOMRect(
          0,
          index * 60,
          300,
          this.matches('.abyss-annotation-card-row') ? 60 : 360,
        );
      });
      const base = rows.filter((row) => row.key !== 'row-1');
      panel.setProjectedAnnotations(base);
      expect(calls).toHaveLength(0);
      panel.setProjectedAnnotations(rows);
      expect(calls.map((node) => node.dataset['annotationRowId'])).toEqual(['row-2', 'row-1']);
      calls.length = 0;
      panel.setProjectedAnnotations(
        rows.map((row) => ({ ...row, annotation: { ...row.annotation, comment: 'changed' } })),
      );
      expect(calls).toHaveLength(0);
      panel.setProjectedAnnotations(base);
      const leaving = host.querySelector<HTMLElement>('.abyss-annotation-departure');
      expect(leaving?.getAttribute('aria-hidden')).toBe('true');
      expect(leaving?.querySelector('button,textarea,[tabindex]')).toBeNull();
      expect(host.querySelectorAll('.abyss-annotation-card')).toHaveLength(2);
      expect(calls).toContain(leaving);
      for (const effect of running)
        effect.onfinish?.call(effect, new Event('finish') as AnimationPlaybackEvent);
      expect(leaving?.isConnected).toBe(false);
      calls.length = 0;
      motion.mockReturnValue({ matches: true });
      frames.length = 0;
      panel.setProjectedAnnotations(rows);
      expect(calls.map((node) => node.dataset['annotationRowId'])).toEqual(['row-1']);
      panel.setProjectedAnnotations(base);
      expect(frames).toEqual([
        [{ opacity: 0 }, { opacity: 1 }],
        [{ opacity: 1 }, { opacity: 0 }],
      ]);
      motion.mockReturnValue({ matches: false });
      panel.setProjectedAnnotations([]);
      panel.setProjectedAnnotations(base);
      calls.length = 0;
      // A genuine reorder plus insertion is a bulk update, even after spatial sorting.
      panel.setProjectedAnnotations(
        rows.map((row, index) => ({ ...row, annotation: annotation(2 - index) })),
      );
      expect(calls).toHaveLength(0);
      panel.setProjectedAnnotations([...base].reverse());
      panel.destroy();
      expect(cancel).toHaveBeenCalled();
      expect(host.querySelector('.abyss-annotation-departure')).toBeNull();
    } finally {
      if (original === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'animate');
      else Object.defineProperty(HTMLElement.prototype, 'animate', original);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      panel.destroy();
      host.remove();
    }
  });

  it('isolates annotation filters from PDF.js global Backspace and clipboard handlers', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0)]);
    const inputs = [
      root.querySelector<HTMLInputElement>('[data-annotation-search]'),
      root.querySelector<HTMLInputElement>('[data-annotation-color-search]'),
    ];
    if (inputs.some((input) => input === null))
      throw new Error('Expected annotation filter fields.');
    const filters = inputs as HTMLInputElement[];
    const annotationState = { color: '#ffd400', count: 1 };
    const documentMutation = vi.fn(() => {
      annotationState.count = 0;
      annotationState.color = '#ff0000';
    });
    const windowMutation = vi.fn(() => {
      annotationState.count = 0;
      annotationState.color = '#ff0000';
    });
    const owner = root.win as Window & { Event: typeof Event; KeyboardEvent: typeof KeyboardEvent };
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
    root.doc.addEventListener('keydown', documentMutation);
    root.doc.addEventListener('copy', documentMutation);
    root.doc.addEventListener('cut', documentMutation);
    root.doc.addEventListener('paste', documentMutation);
    owner.addEventListener('keydown', windowMutation);
    owner.addEventListener('copy', windowMutation);
    owner.addEventListener('cut', windowMutation);
    owner.addEventListener('paste', windowMutation);

    try {
      for (const [index, input] of filters.entries()) {
        input.value = `Keep annotation filter ${String(index)} intact`;
        for (const init of keyEvents) {
          const event = new owner.KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            ...init,
          });
          input.dispatchEvent(event);
          events.push(event);
        }
        for (const type of ['copy', 'cut', 'paste'] as const) {
          const event = new owner.Event(type, { bubbles: true, cancelable: true });
          input.dispatchEvent(event);
          events.push(event);
        }
      }

      expect({
        annotation: annotationState,
        defaultPrevented: events.map((event) => event.defaultPrevented),
        documentMutations: documentMutation.mock.calls.length,
        inputs: filters.map((input) => ({
          autocomplete: input.autocomplete,
          role: input.getAttribute('role'),
          spellcheck: input.spellcheck,
          type: input.type,
          value: input.value,
        })),
        windowMutations: windowMutation.mock.calls.length,
      }).toEqual({
        annotation: { color: '#ffd400', count: 1 },
        defaultPrevented: Array.from({ length: 38 }, () => false),
        documentMutations: 0,
        inputs: [
          {
            autocomplete: 'off',
            role: 'searchbox',
            spellcheck: false,
            type: 'text',
            value: 'Keep annotation filter 0 intact',
          },
          {
            autocomplete: 'off',
            role: 'searchbox',
            spellcheck: false,
            type: 'text',
            value: 'Keep annotation filter 1 intact',
          },
        ],
        windowMutations: 0,
      });
    } finally {
      root.doc.removeEventListener('keydown', documentMutation);
      root.doc.removeEventListener('copy', documentMutation);
      root.doc.removeEventListener('cut', documentMutation);
      root.doc.removeEventListener('paste', documentMutation);
      owner.removeEventListener('keydown', windowMutation);
      owner.removeEventListener('copy', windowMutation);
      owner.removeEventListener('cut', windowMutation);
      owner.removeEventListener('paste', windowMutation);
      panel.destroy();
      root.remove();
    }
  });

  it('preserves the connected projected card, focus, and scroll through provisional reconciliation', async () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const provisional = annotation(0, {
      identity: { kind: 'legacy', fingerprint: 'provisional-native-id' },
      selectedText: 'Provisional quote',
    });
    const stable = annotation(0, { selectedText: 'Verified quote' });
    const row = {
      key: 'annotation-row-stable-key',
      annotation: provisional,
      nativeId: 'provisional-native-id',
      provisionalId: 'selection-token',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([row]);
    const before = root.querySelector<HTMLElement>('.abyss-annotation-card');
    if (before === null) throw new Error('Expected the provisional card.');
    const beforeRow = before.closest('.abyss-annotation-card-row');
    if (beforeRow === null) throw new Error('Expected the provisional card row.');
    const removedNodes: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) removedNodes.push(...Array.from(record.removedNodes));
    });
    observer.observe(root, { childList: true, subtree: true });
    before.focus();
    const scrollHost = annotationScrollHost(root);
    scrollHost.scrollTop = 137;

    panel.setProjectedAnnotations([{ ...row, annotation: stable, nativeId: 'annotation-0' }]);
    await Promise.resolve();
    observer.disconnect();

    const after = root.querySelector<HTMLElement>('[data-annotation-id="annotation-0"]');
    expect({
      exactCard: after === before,
      cardWasRemoved: removedNodes.some(
        (node) =>
          node === before ||
          node === beforeRow ||
          (node instanceof ownerWindow(root).Element && node.contains(before)),
      ),
      focusedRowId: root.doc.activeElement?.getAttribute('data-annotation-row-id'),
      rowId: after?.dataset['annotationRowId'],
      scrollTop: scrollHost.scrollTop,
    }).toEqual({
      exactCard: true,
      cardWasRemoved: false,
      focusedRowId: 'annotation-row-stable-key',
      rowId: 'annotation-row-stable-key',
      scrollTop: 137,
    });
    root.remove();
  });

  it('drops the inline editor state only when its projected row disappears', () => {
    const panel = new AnnotationsPanel(createDiv(), { onNavigate: vi.fn() });
    const rows = [0, 1, 2].map((index) => ({
      key: `row-${index}`,
      annotation: annotation(index),
      nativeId: `id-${index}`,
      writable: true,
    }));
    panel.setProjectedAnnotations(rows);
    panel.setInlineEditor('row-1');
    panel.setProjectedAnnotations(rows.slice(1));
    expect(panel.root.hasAttribute('data-inline-editor')).toBe(true);
    panel.setProjectedAnnotations(rows.slice(2));
    expect(panel.root.hasAttribute('data-inline-editor')).toBe(false);
    const reads = vi.spyOn(panel.root, 'toggleAttribute');
    panel.setInlineEditor();
    expect(reads).not.toHaveBeenCalled();
    panel.destroy();
  });

  it('marks a projected row provisional until its native identity is reconciled', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const projected = annotation(0);
    const row = {
      annotation: projected,
      key: 'selection-row',
      nativeId: 'selection-token',
      provisionalId: 'selection-token',
      writable: true,
    } satisfies AnnotationProjectionRow;

    panel.setProjectedAnnotations([row]);
    const provisionalCard = root.querySelector<HTMLElement>('.abyss-annotation-card');
    expect(provisionalCard?.dataset['annotationProvisional']).toBe('true');

    panel.setProjectedAnnotations([{ ...row, nativeId: 'annotation-0' }]);
    const stableCard = root.querySelector<HTMLElement>('.abyss-annotation-card');
    expect(stableCard).toBe(provisionalCard);
    expect(stableCard?.hasAttribute('data-annotation-provisional')).toBe(false);
  });

  it('does not rerender an unchanged projected snapshot', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const rows = [
      {
        key: 'annotation-row-unchanged',
        annotation: annotation(0),
        nativeId: 'annotation-0',
        writable: false,
      },
    ] satisfies readonly AnnotationProjectionRow[];
    panel.setProjectedAnnotations(rows);
    panel.setCurrentPage(0);
    const card = root.querySelector('.abyss-annotation-card');

    panel.setProjectedAnnotations(rows);
    panel.setCurrentPage(0);

    expect(root.querySelector('.abyss-annotation-card')).toBe(card);
  });

  it('re-resolves the exact current projected row and rendered anchor without public-ID ambiguity', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const first = annotation(0, {
      identity: { kind: 'stable', id: asAnnotationId('duplicate-public-id') },
      selectedText: 'First duplicate',
    });
    const second = annotation(1, {
      identity: { kind: 'stable', id: asAnnotationId('duplicate-public-id') },
      selectedText: 'Second duplicate',
    });
    const refreshedSecond = { ...second, comment: 'Reprojected second duplicate' };
    panel.setProjectedAnnotations([
      { annotation: first, key: 'row-first', nativeId: 'native-first', writable: false },
      { annotation: second, key: 'row-second', nativeId: 'native-second', writable: false },
    ]);
    panel.setProjectedAnnotations([
      { annotation: first, key: 'row-first', nativeId: 'native-first', writable: false },
      {
        annotation: refreshedSecond,
        key: 'row-second',
        nativeId: 'native-second',
        writable: false,
      },
    ]);
    const secondCard = root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="row-second"]',
    );
    if (secondCard === null) throw new Error('Expected the second duplicate card.');
    vi.spyOn(secondCard, 'getBoundingClientRect').mockReturnValue({
      bottom: 340,
      height: 52,
      left: 64,
      right: 376,
      top: 288,
      width: 312,
      x: 64,
      y: 288,
      toJSON: () => ({}),
    });

    expect(panel.resolveActivation('row-second')).toEqual({
      annotation: refreshedSecond,
      clientPosition: { x: 64, y: 340 },
      location: {
        coordinateSpace: 'page-points-top-left',
        pageIndex: 1,
        x: 0,
        y: 0,
      },
      nativeId: 'native-second',
      rowId: 'row-second',
    });
    expect(
      root
        .querySelector('.abyss-annotation-card[aria-current="true"]')
        ?.getAttribute('data-annotation-row-id'),
    ).toBe('row-second');
    panel.destroy();
    root.remove();
  });

  it('keeps already visible cards still on a new selection from the document', () => {
    const root = document.body.createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0), annotation(1), annotation(2)]);
    const host = annotationScrollHost(root);
    const second = root.querySelectorAll('.abyss-annotation-card')[1];
    if (second === undefined) throw new Error('Second card missing');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 500));
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 90, 320, 90));
    host.scrollTop = 6;
    expect(panel.selectAnnotation('annotation-1', false)).toBe(true);
    expect(host.scrollTop).toBe(6);
    expect(second.getAttribute('aria-current')).toBe('true');
    panel.destroy();
    root.remove();
  });

  it('preserves Home focus and scroll when the same selection is synchronized without focus', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const rows = Array.from({ length: 200 }, (_, index) => ({
      annotation: annotation(index),
      key: `row-${String(index)}`,
      nativeId: `native-${String(index)}`,
      writable: true,
    }));
    try {
      panel.setProjectedAnnotations(rows);
      expect(panel.selectAnnotation('native-1', false)).toBe(true);
      const selected = root.querySelector<HTMLButtonElement>(
        '.abyss-annotation-card[data-annotation-row-id="row-1"]',
      );
      if (selected === null) throw new Error('Expected the selected annotation card.');
      selected.focus();
      selected.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Home' }));
      const first = root.querySelector<HTMLButtonElement>(
        '.abyss-annotation-card[data-annotation-row-id="row-0"]',
      );
      const scrollHost = annotationScrollHost(root);
      scrollHost.scrollTop = 1;
      expect(root.doc.activeElement).toBe(first);

      // Public identity and native identity refer to the same projected row.
      expect(panel.selectAnnotation('annotation-1', false)).toBe(true);

      expect(scrollHost.scrollTop).toBe(1);
      expect(root.doc.activeElement).toBe(first);
      expect(root.querySelectorAll('.abyss-annotation-card[tabindex="0"]')).toHaveLength(1);
      expect(first?.tabIndex).toBe(0);
      expect(selected.getAttribute('aria-current')).toBe('true');
    } finally {
      panel.destroy();
      root.remove();
    }
  });

  it('preserves a manually scrolled virtual window when the same selection is synchronized without focus', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const rows = Array.from({ length: 200 }, (_, index) => ({
      annotation: annotation(index),
      key: `row-${String(index)}`,
      nativeId: `native-${String(index)}`,
      writable: true,
    }));
    try {
      panel.setProjectedAnnotations(rows);
      expect(panel.selectAnnotation('native-1', false)).toBe(true);
      const scrollHost = annotationScrollHost(root);
      scrollHost.scrollTop = 120 * 112;
      scrollHost.dispatchEvent(new Event('scroll'));
      const firstRow = root.querySelector('.abyss-annotation-card-row');
      expect(Number(firstRow?.getAttribute('aria-posinset'))).toBeGreaterThan(100);
      expect(
        root.querySelector('.abyss-annotation-card[data-annotation-row-id="row-1"]'),
      ).toBeNull();

      expect(panel.selectAnnotation('native-1', false)).toBe(true);

      expect(scrollHost.scrollTop).toBe(120 * 112);
      expect(root.querySelector('.abyss-annotation-card-row')).toBe(firstRow);
      expect(
        root.querySelector('.abyss-annotation-card[data-annotation-row-id="row-1"]'),
      ).toBeNull();
    } finally {
      panel.destroy();
    }
  });

  it.each(['focus', 'activation'] as const)(
    'still reveals an offscreen selected row for an explicit %s request',
    (request) => {
      const root = createDiv();
      root.doc.body.append(root);
      const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
      const rows = Array.from({ length: 200 }, (_, index) => ({
        annotation: annotation(index),
        key: `row-${String(index)}`,
        nativeId: `native-${String(index)}`,
        writable: true,
      }));
      const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        bottom: 128,
        height: 112,
        left: 16,
        right: 256,
        top: 16,
        width: 240,
        x: 16,
        y: 16,
        toJSON: () => ({}),
      });
      try {
        panel.setProjectedAnnotations(rows);
        expect(panel.selectAnnotation('native-1', false)).toBe(true);
        const scrollHost = annotationScrollHost(root);
        scrollHost.scrollTop = 120 * 112;
        scrollHost.dispatchEvent(new Event('scroll'));
        expect(
          root.querySelector('.abyss-annotation-card[data-annotation-row-id="row-1"]'),
        ).toBeNull();

        if (request === 'focus') expect(panel.selectAnnotation('native-1', true)).toBe(true);
        else
          expect(panel.resolveActivation('row-1')).toMatchObject({
            clientPosition: { x: 16, y: 128 },
            nativeId: 'native-1',
            rowId: 'row-1',
          });

        const selected = root.querySelector<HTMLButtonElement>(
          '.abyss-annotation-card[data-annotation-row-id="row-1"]',
        );
        expect(selected).not.toBeNull();
        expect(scrollHost.scrollTop).toBeLessThan(120 * 112);
        expect(selected?.getAttribute('aria-current')).toBe('true');
        if (request === 'focus') expect(root.doc.activeElement).toBe(selected);
      } finally {
        geometry.mockRestore();
        panel.destroy();
        root.remove();
      }
    },
  );

  it('does not resolve an activation after its projected row is removed', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setProjectedAnnotations([
      {
        annotation: annotation(0),
        key: 'removed-row',
        nativeId: 'native-removed',
        writable: false,
      },
    ]);
    panel.setProjectedAnnotations([]);

    expect(panel.resolveActivation('removed-row')).toBeNull();
    panel.destroy();
  });

  it('moves roving focus to the nearest projected row when the focused annotation is deleted', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const rows = [0, 1, 2].map((index) => ({
      key: `row-${String(index)}`,
      annotation: annotation(index),
      nativeId: `annotation-${String(index)}`,
      writable: true,
    })) satisfies AnnotationProjectionRow[];
    panel.setProjectedAnnotations(rows);
    const scrollHost = annotationScrollHost(root);
    scrollHost.scrollTop = 37;
    root.querySelector<HTMLButtonElement>('[data-annotation-id="annotation-1"]')?.focus();

    panel.setProjectedAnnotations([
      rows[0] as AnnotationProjectionRow,
      rows[2] as AnnotationProjectionRow,
    ]);

    const cards = Array.from(root.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'));
    expect(cards.map((card) => [card.dataset['annotationId'], card.tabIndex])).toEqual([
      ['annotation-0', -1],
      ['annotation-2', 0],
    ]);
    expect(root.doc.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-2');
    expect(scrollHost.scrollTop).toBe(37);
    root.remove();
  });

  it('renders exactly No annotations when empty', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });

    panel.setAnnotations([]);

    expect(root.querySelector('[data-annotations-status]')?.textContent).toBe('No annotations');
    expect(
      root
        .querySelector('[data-annotations-status]')
        ?.classList.contains('abyss-reader-sidebar-empty'),
    ).toBe(true);
    expect(root.querySelector<HTMLInputElement>('[data-annotation-search]')?.hidden).toBe(false);
    expect(root.querySelector('[data-section="tags"]')).toBeNull();
    expect(root.querySelector('.abyss-annotation-card')).toBeNull();
  });

  it('renders No matching annotations only for filtered content', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0)]);

    panel.setFilter({ query: 'absent', colors: new Set() });

    expect(root.querySelector('[data-annotations-status]')?.textContent).toBe(
      'No matching annotations',
    );
    expect(root.querySelector<HTMLInputElement>('[data-annotation-search]')?.hidden).toBe(false);
    panel.setFilter({ query: '', colors: new Set() });
    expect(root.querySelector<HTMLElement>('[data-annotations-status]')?.hidden).toBe(true);
  });

  it('settles loading when the verified list is still empty after deletion', () => {
    vi.useFakeTimers();
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    try {
      panel.setProjectedAnnotations([]);
      panel.setLoading();
      panel.setProjectedAnnotations([]);
      vi.advanceTimersByTime(251);
      expect(root.querySelector('[data-annotations-spinner]')).toBeNull();
      expect(root.querySelector('[data-annotations-status]')?.textContent).toBe('No annotations');
    } finally {
      panel.destroy();
      vi.useRealTimers();
    }
  });

  it('keeps order, DOM identity and keyboard focus when toggling filters and clearing all', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    try {
      panel.setAnnotations([annotation(0), annotation(1, { color: '#123456' })]);
      const chip = root.querySelectorAll<HTMLButtonElement>('[data-annotation-color]')[1];
      if (chip === undefined) throw new Error('Expected two color filters');
      const first = root.querySelector<HTMLButtonElement>('[data-annotation-color]');
      first?.focus();
      first?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      expect(root.doc.activeElement).toBe(chip);
      expect(chip.getAttribute('aria-pressed')).toBe('false');
      chip.click();
      expect(root.querySelectorAll('[data-annotation-color][tabindex="0"]')).toHaveLength(1);
      const focused = root.doc.activeElement;
      expect(focused?.getAttribute('tabindex')).toBe('0');
      expect(focused?.getAttribute('data-annotation-color')).toBe(chip.dataset['annotationColor']);
      expect(focused?.getAttribute('aria-pressed')).toBe('true');
      expect(root.querySelectorAll('[data-annotation-color]')[1]).toBe(chip);
      expect(focused).toBe(chip);
      root.querySelector<HTMLButtonElement>('[data-clear-colors]')?.click();
      expect(chip.getAttribute('aria-pressed')).toBe('false');
      expect(panel.visibleIds()).toHaveLength(2);
    } finally {
      panel.destroy();
      root.remove();
    }
  });

  it('delays the textless loading spinner for 250 ms and cancels it on resolution', () => {
    vi.useFakeTimers();
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    try {
      const status = root.querySelector<HTMLElement>('[data-annotations-status]');
      expect(status?.hidden).toBe(true);
      expect(status?.textContent).toBe('');

      vi.advanceTimersByTime(249);
      expect(root.querySelector('[data-annotations-spinner]')).toBeNull();

      vi.advanceTimersByTime(1);
      expect(status?.hidden).toBe(false);
      expect(root.querySelector('[data-annotations-spinner]')).not.toBeNull();
      expect(status?.textContent).toBe('');

      panel.setAnnotations([]);
      expect(root.querySelector('[data-annotations-spinner]')).toBeNull();
      expect(status?.textContent).toBe('No annotations');
    } finally {
      panel.destroy();
      vi.useRealTimers();
    }
  });

  it('keeps the shared search strip visible and hides only the color footer when empty', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });

    panel.setAnnotations([]);

    const controls = root.querySelector<HTMLElement>('.abyss-annotation-controls');
    expect(controls?.classList.contains('abyss-reader-panel-searchbar')).toBe(true);
    expect(controls?.hidden).toBe(false);
    expect(controls?.querySelector<HTMLInputElement>('[data-annotation-search]')?.hidden).toBe(
      false,
    );
    expect(annotationFooter(root).hidden).toBe(true);
  });

  it('keeps accessible color filters without visible Colors copy', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });

    panel.setAnnotations([annotation(0), annotation(1)]);

    const footer = annotationFooter(root);
    const colors = footer.querySelector<HTMLElement>('[data-section="colors"]');
    const controls = root.querySelector<HTMLElement>('.abyss-annotation-controls');
    const chips = Array.from(
      colors?.querySelectorAll<HTMLButtonElement>('[data-annotation-color]') ?? [],
    );
    expect(panel.root.lastElementChild).toBe(footer);
    expect(Array.from(footer.children)).toEqual([colors]);
    expect(colors?.getAttribute('aria-label')).toBe('Annotation colors');
    expect(colors?.querySelector('[data-annotation-colors-label]')).toBeNull();
    expect(
      chips.map((chip) => [chip.getAttribute('aria-label'), chip.getAttribute('aria-pressed')]),
    ).toEqual([['Color, 2 annotations', 'false']]);
    expect(controls?.children).toHaveLength(1);
    expect(controls?.firstElementChild).toBe(
      root.querySelector<HTMLInputElement>('[data-annotation-search]'),
    );
    expect(annotationScrollHost(root).contains(colors)).toBe(false);
    expect(root.querySelector('[data-section="tags"]')).toBeNull();
  });

  it('shows ink paths in place of a second color dot', () => {
    const host = createDiv();
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    const ink = annotation(0, {
      type: 'ink',
      selectedText: null,
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: {
          kind: 'ink',
          paths: [
            [
              { x: 55, y: 20 },
              { x: 70, y: 30 },
            ],
            [
              { x: 22, y: 5 },
              { x: 23, y: 7 },
            ],
          ],
        },
      },
    });
    panel.setAnnotations([ink]);
    expect(host.querySelector('.abyss-annotation-card svg path')?.getAttribute('d')).toMatch(
      /M55 20L70 30M22 5L23 7/u,
    );
    expect(host.querySelector('[data-annotation-color-swatch]')).toBeNull();
    panel.destroy();
  });

  it('renders deterministic compact headers without unsupported or custom-color jargon', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([
      annotation(0, { color: '#123456', comment: '', selectedText: null }),
      annotation(1, {
        color: null,
        comment: '',
        externalType: 'Stamp',
        selectedText: null,
        type: 'unsupported',
      }),
    ]);

    const cards = Array.from(root.querySelectorAll<HTMLElement>('.abyss-annotation-card'));
    expect(
      cards.map((card) => ({
        comment: card.querySelector('[data-annotation-comment]') !== null,
        header: card.querySelector('[data-annotation-header]')?.textContent,
        quote: card.querySelector('[data-annotation-quote]') !== null,
        swatch: card.querySelector('[data-annotation-color-swatch]') !== null,
      })),
    ).toEqual([
      { comment: false, header: 'Page 1 · Highlight', quote: false, swatch: true },
      { comment: false, header: 'Page 2 · Stamp', quote: false, swatch: false },
    ]);
    expect(root.textContent).not.toMatch(/unsupported|custom color/iu);

    panel.destroy();
  });

  it('hides the color footer when annotations have no display or retained active color', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const footer = annotationFooter(root);

    panel.setAnnotations([]);
    expect(footer.hidden).toBe(true);

    panel.setAnnotations([annotation(0, { color: null })]);
    expect(footer.hidden).toBe(true);

    panel.setAnnotations([annotation(0)]);
    panel.setFilter({ query: 'absent', colors: new Set() });
    expect(footer.hidden).toBe(false);

    panel.setAnnotations([annotation(0, { color: null })]);
    panel.setFilter({ query: '', colors: new Set(['#5fb236']) });
    expect(footer.hidden).toBe(false);
  });

  it('keeps stale data after extraction failure', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0)]);

    panel.setUnavailable();

    expect(panel.visibleIds()).toEqual(['annotation-0']);
    expect(root.querySelector<HTMLElement>('[data-annotations-status]')?.hidden).toBe(true);
    expect(root.querySelector('[data-annotation-id="annotation-0"]')).not.toBeNull();
    expect(root.textContent).not.toContain('unavailable');
  });

  it('can show terminal unavailable without misreporting live unverified rows as empty', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0)]);

    panel.setUnavailable(false);

    expect(
      root.querySelector<HTMLElement>('[data-sidebar-panel="annotations"]')?.dataset[
        'annotationState'
      ],
    ).toBe('unavailable');
    expect(root.querySelector('[data-annotations-status]')?.textContent).toBe(
      "Couldn't load annotations",
    );
    expect(root.querySelector<HTMLElement>('.abyss-annotations-list')?.hidden).toBe(true);
    expect(root.textContent).not.toContain('No annotations');
  });

  it('renders a quiet annotation failure without a button or technical jargon', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });

    panel.setUnavailable();

    expect(root.querySelector('[data-annotations-status]')?.textContent).toBe(
      "Couldn't load annotations",
    );
    expect(root.querySelector('[data-annotations-status]')?.getAttribute('role')).toBe('status');
    expect(root.querySelector('[data-action="retry-annotations"]')).toBeNull();
    expect(root.textContent).not.toMatch(/unavailable|try again|index|cache|reopen/i);
  });

  it('keeps resolution feedback through scroll resize filter and page renders until navigation', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 100 }, (_, index) => annotation(index)));
    panel.setResolutionError('unresolved', 'Books/Source.pdf');
    const scrollHost = annotationScrollHost(root);

    scrollHost.scrollTop = 50 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    ownerWindow(root).dispatchEvent(new Event('resize'));
    panel.setFilter({ query: 'concept', colors: new Set() });
    panel.setCurrentPage(60);

    expect(root.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(
      'The linked annotation in Books/Source.pdf could not be found.',
    );
    expect(scrollHost.contains(root.querySelector('[role="alert"]'))).toBe(false);
    expect(panel.root.dataset['annotationState']).toBe('content');
    panel.selectAnnotation('annotation-60');
    expect(root.querySelector('[role="alert"]:not([hidden])')).toBeNull();
    root.remove();
  });

  it('clears resolution feedback on loading recovery and unavailable boundaries', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0)]);
    panel.setResolutionError('ambiguous', 'Books/Source.pdf');

    panel.setLoading();
    expect(root.querySelector('[role="alert"]:not([hidden])')).toBeNull();
    panel.setAnnotations([annotation(1)]);
    panel.setResolutionError('unresolved', 'Books/Source.pdf');
    panel.setUnavailable();
    expect(root.querySelector('[role="alert"]:not([hidden])')).toBeNull();
    expect(root.querySelector('[data-annotation-id="annotation-1"]')).not.toBeNull();

    panel.setResolutionError('unresolved', 'Books/Source.pdf');
    panel.setAnnotations([]);
    expect(root.querySelector('[data-annotations-status]')?.textContent).toBe('No annotations');
    expect(root.querySelector('[role="alert"]:not([hidden])')).toBeNull();
  });

  it('uses an independent list scrollHost', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 100 }, (_, index) => annotation(index)));
    const scrollHost = annotationScrollHost(root);

    scrollHost.scrollTop = 50 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));

    expect(panel.visibleIds()).toContain('annotation-50');
    expect(panel.root.scrollTop).toBe(0);
    expect(scrollHost.contains(root.querySelector('.abyss-annotations-list'))).toBe(true);
    expect(scrollHost.contains(root.querySelector('[data-section="tags"]'))).toBe(false);
  });

  it('restores a page requested while the tab could not scroll, then respects manual scroll', () => {
    const sidebar = new ReaderSidebar(createDiv(), {
      onAnnotationNavigate: vi.fn(),
      onClose: vi.fn(),
      onOutlineNavigate: vi.fn(),
      onSearchNavigate: vi.fn(),
      onSearchQuery: vi.fn(),
      onTabChange: vi.fn(),
    });
    const panel = sidebar.annotationsPanel;
    if (panel === undefined) throw new Error('Missing panel');
    const host = annotationScrollHost(panel.root);
    let top = 0;
    Object.defineProperties(host, {
      clientHeight: { get: () => (panel.root.hasAttribute('hidden') ? 0 : 896) },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          if (!panel.root.hasAttribute('hidden')) top = value;
        },
      },
    });
    sidebar.open('outline');
    panel.setAnnotations(Array.from({ length: 1000 }, (_, i) => annotation(i)));
    panel.setCurrentPage(650);
    sidebar.open('annotations');
    expect(panel.visibleIds()).toContain('annotation-650');
    expect(panel.visibleIds().length).toBeGreaterThan(8);
    host.scrollTop = 100 * 112;
    host.dispatchEvent(new Event('scroll'));
    sidebar.open('outline');
    sidebar.open('annotations');
    expect(panel.visibleIds()).toContain('annotation-100');
    sidebar.destroy();
  });

  it('keeps the active row in place when navigating within a densely annotated page', () => {
    const root = document.body.createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const host = annotationScrollHost(root);
    Object.defineProperty(host, 'clientHeight', { value: 448 });
    const rows = Array.from({ length: 250 }, (_, i) => ({
      key: `row-${i}`,
      annotation: annotation(i, {
        anchor: {
          kind: 'fixed-page',
          pageIndex: 5,
          coordinateSpace: 'page-points-top-left',
          geometry: { kind: 'point', point: { x: 0, y: i } },
        },
      }),
      nativeId: `native-${i}`,
      writable: true,
    }));
    panel.setProjectedAnnotations(rows);
    host.scrollTop = 245 * 112;
    host.dispatchEvent(new Event('scroll'));
    const card = root.querySelector<HTMLButtonElement>('[data-annotation-id="annotation-245"]');
    if (card === null) throw new Error('Expected the target card');
    card.click();
    const before = host.scrollTop;
    panel.setCurrentPage(5);
    expect(host.scrollTop).toBe(before);
    expect(card.isConnected).toBe(true);
    panel.destroy();
    root.remove();
  });

  it('sizes the window for a short viewport and pins the same live editor across distant scrolls', () => {
    const root = document.body.createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const host = annotationScrollHost(root);
    Object.defineProperty(host, 'clientHeight', { value: 448 });
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      key: `row-${i}`,
      annotation: annotation(i),
      nativeId: `native-${i}`,
      writable: true,
    }));
    panel.setProjectedAnnotations(rows);
    expect(root.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(12);
    host.scrollTop = 200 * 112;
    host.dispatchEvent(new Event('scroll'));
    panel.setInlineEditor('row-200');
    const row = root.querySelector<HTMLElement>('article[data-annotation-row-id="row-200"]');
    if (row === null) throw new Error('Missing editing row');
    const editor = row.createEl('textarea');
    editor.focus();
    for (const target of [105, 305, 105, 7500]) {
      host.scrollTop = target * 112;
      host.dispatchEvent(new Event('scroll'));
      expect(document.activeElement).toBe(editor);
      expect(panel.visibleIds()).toContain(`annotation-${target}`);
      expect(root.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(14);
    }
    panel.setInlineEditor();
    expect(editor.isConnected).toBe(false);
    panel.destroy();
    root.remove();
  });

  it('keeps ten thousand items at forty eight cards or fewer with stable anchors', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 10_000 }, (_, index) => annotation(index)));
    const scrollHost = annotationScrollHost(root);

    scrollHost.scrollTop = 7_500 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    const anchored = 'annotation-7500';
    root.querySelector<HTMLElement>(`[data-annotation-id="${anchored}"]`)?.focus();
    ownerWindow(root).dispatchEvent(new Event('resize'));

    expect(panel.visibleIds()).toContain(anchored);
    expect(root.doc.activeElement?.getAttribute('data-annotation-id')).toBe(anchored);
    expect(root.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);
    root.remove();
  });

  it('keeps the last card visible when its window measures taller than estimated', () => {
    const root = document.body.createDiv();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(ownerWindow(root), 'requestAnimationFrame').mockImplementation((callback) =>
      frames.push(callback),
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return DOMRect.fromRect({
        height: this.classList.contains('abyss-annotation-card-row') ? 240 : 0,
      });
    });
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const host = annotationScrollHost(root);
    Object.defineProperties(host, {
      clientHeight: { value: 448 },
      scrollHeight: {
        get: () =>
          1000 * 112 + host.querySelectorAll('.abyss-annotation-card-row').length * (240 - 112),
      },
    });
    host.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options !== 'number') host.scrollTop = options?.top ?? 0;
    };
    try {
      panel.setAnnotations(Array.from({ length: 1000 }, (_, i) => annotation(i)));
      host.scrollTop = 1000 * 112 - 448;
      host.dispatchEvent(new Event('scroll'));
      expect(panel.visibleIds()).toContain('annotation-999');
      frames.shift()?.(0);
      expect(panel.visibleIds()).toContain('annotation-999');
      expect(host.scrollTop).toBeGreaterThan(1000 * 112 - 448);
    } finally {
      panel.destroy();
      root.remove();
    }
  });

  it('maps mixed-height rows through measured prefix offsets without losing scroll anchoring', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const owner = ownerWindow(host);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(owner, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const heights = [64, 112, 240];
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const id = this.dataset['annotationId'] ?? this.dataset['annotationCardId'];
      const index = id === undefined ? -1 : Number(id.slice('annotation-'.length));
      // The middle window must have a different mean from the first measured rows.
      const extra = index > 100 ? 8 : 0;
      const height = index < 0 ? 0 : (heights[index % heights.length] ?? 0) + extra;
      return DOMRect.fromRect({ height });
    });
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    Object.defineProperty(annotationScrollHost(host), 'clientHeight', { value: 896 });
    panel.setAnnotations(Array.from({ length: 10_000 }, (_, index) => annotation(index)));
    frames.shift()?.(0);
    const bottomBefore = Number.parseFloat(
      host.querySelector<HTMLElement>('[data-virtual-spacer="bottom"]')?.style.height ?? '0',
    );

    const target = 5000;
    const cycles = Math.floor(target / 3);
    const remainder = target % 3;
    const exactOffset =
      cycles * 416 + heights.slice(0, remainder).reduce((sum, value) => sum + value, 0);
    const scrollHost = annotationScrollHost(host);
    scrollHost.scrollTop = exactOffset;
    scrollHost.dispatchEvent(new Event('scroll'));
    const firstMiddle = Number(panel.visibleIds()[0]?.slice('annotation-'.length));
    expect(Math.abs(firstMiddle - target)).toBeLessThanOrEqual(50);
    expect(host.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);

    const anchoredId = 'annotation-5000';
    frames.shift()?.(1);
    expect(panel.visibleIds()).toContain(anchoredId);
    scrollHost.scrollTop = 0;
    scrollHost.dispatchEvent(new Event('scroll'));
    const bottomAfter = Number.parseFloat(
      host.querySelector<HTMLElement>('[data-virtual-spacer="bottom"]')?.style.height ?? '0',
    );
    expect(bottomAfter).not.toBe(bottomBefore);

    const focused = host.querySelector<HTMLElement>('[data-annotation-id="annotation-10"]');
    focused?.focus();
    expect(owner.document.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-10');
    heights[0] = 320;
    owner.dispatchEvent(new Event('resize'));
    expect(owner.document.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-10');
    frames.shift()?.(2);
    expect(owner.document.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-10');
    expect(host.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);
    frames.shift()?.(3);

    const outside = owner.createEl('button');
    owner.document.body.append(outside);
    outside.focus();
    owner.dispatchEvent(new Event('resize'));
    expect(owner.document.activeElement).toBe(outside);

    scrollHost.scrollTop = Number.MAX_SAFE_INTEGER;
    scrollHost.dispatchEvent(new Event('scroll'));
    expect(panel.visibleIds()).toContain('annotation-9999');
    host.remove();
  });

  it('falls back for zero-height DOM measurements and cancels coalesced measurement on destroy', () => {
    const host = createDiv();
    const owner = ownerWindow(host);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(owner, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return 42;
    });
    const cancel = vi.spyOn(owner, 'cancelAnimationFrame');
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 100 }, (_, index) => annotation(index)));
    frames.shift()?.(0);
    const scrollHost = annotationScrollHost(host);
    scrollHost.scrollTop = 50 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    expect(panel.visibleIds()).toContain('annotation-50');

    panel.destroy();
    expect(cancel).toHaveBeenCalledWith(42);
    frames.forEach((frame) => {
      frame(0);
    });
    expect(panel.visibleIds()).toContain('annotation-50');
  });

  it('keeps a 10,000-item virtual list at 48 cards or fewer and filters raw card text', () => {
    beginPluginActivation();
    endPluginActivation();
    const root = createDiv();
    const onNavigate = vi.fn<(location: DocumentLocation) => void>();
    const panel = new AnnotationsPanel(root, { onNavigate });
    panel.setAnnotations(Array.from({ length: 10_000 }, (_, index) => annotation(index)));

    expect(root.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);
    panel.setFilter({ query: 'concept', colors: new Set(['#ffd400']) });
    expect(panel.visibleIds().slice(0, 3)).toEqual([
      'annotation-0',
      'annotation-1',
      'annotation-2',
    ]);
    expect(root.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);
    expect(readerPerformanceSnapshot()).toMatchObject({
      counters: { maxAnnotationCards: root.querySelectorAll('.abyss-annotation-card').length },
      samples: {
        annotationFilterMs: [expect.any(Number)],
        annotationSearchMs: [expect.any(Number)],
      },
    });
  });

  it('selects one of 10,000 rows without rebuilding the virtual card window or contextual activation', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onActivate = vi.fn();
    const onNavigate = vi.fn();
    const onSelect = vi.fn();
    const panel = new AnnotationsPanel(root, { onActivate, onNavigate, onSelect });
    panel.setAnnotations(Array.from({ length: 10_000 }, (_, index) => annotation(index)));
    const before = Array.from(root.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'));
    const target = before[2];
    if (target === undefined) throw new Error('Expected a mounted annotation card.');

    target.click();

    expect(onSelect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ nativeId: target.dataset['annotationId'] }),
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onActivate).not.toHaveBeenCalled();
    expect(Array.from(root.querySelectorAll('.abyss-annotation-card'))).toEqual(before);
    expect(root.querySelectorAll('.abyss-annotation-card[aria-current="true"]')).toHaveLength(1);
    panel.destroy();
    root.remove();
  });

  it('does not retain detached card buttons beyond the mounted virtual window', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    panel.setProjectedAnnotations(
      Array.from({ length: 10_000 }, (_, index) => ({
        annotation: annotation(index),
        key: `projection-${index}`,
        nativeId: `annotation-${index}`,
        writable: true,
      })),
    );
    const firstCard = host.querySelector<HTMLElement>('[data-annotation-id="annotation-0"]');
    expect(firstCard).not.toBeNull();

    const scrollHost = annotationScrollHost(host);
    scrollHost.scrollTop = 5000 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    expect(firstCard?.isConnected).toBe(false);
    expect(host.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);
    expect(host.querySelectorAll('.abyss-annotation-card-edit').length).toBeLessThanOrEqual(48);
    expect(panel.root.querySelectorAll('*').length).toBeLessThanOrEqual(1_024);

    scrollHost.scrollTop = 0;
    scrollHost.dispatchEvent(new Event('scroll'));
    const remountedFirstCard = host.querySelector<HTMLElement>(
      '[data-annotation-id="annotation-0"]',
    );
    expect(remountedFirstCard).not.toBe(firstCard);
    expect(host.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);
  });

  it('keeps a distant scroll window after measuring rows that displaced the focused card', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(ownerWindow(host), 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return DOMRect.fromRect({
        height: this.classList.contains('abyss-annotation-card-row') ? 112 : 0,
      });
    });
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 10_000 }, (_, index) => annotation(index)));
    for (let frame = 0; frame < 3; frame += 1)
      frames.splice(0).forEach((callback) => {
        callback(frame);
      });
    const oldCard = host.querySelector<HTMLButtonElement>('[data-annotation-id="annotation-1"]');
    expect(oldCard).toBeTruthy();
    oldCard?.focus();
    const scrollHost = annotationScrollHost(host);

    scrollHost.scrollTop = 600 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    expect(oldCard?.isConnected).toBe(false);
    expect(Number(panel.visibleIds()[0]?.slice('annotation-'.length))).toBeGreaterThan(500);
    frames.splice(0).forEach((callback) => {
      callback(4);
    });

    expect(Number(panel.visibleIds()[0]?.slice('annotation-'.length))).toBeGreaterThan(500);
    expect(oldCard?.isConnected).toBe(false);
    expect(host.querySelectorAll('.abyss-annotation-card[tabindex="0"]')).toHaveLength(1);
    panel.destroy();
    host.remove();
  });

  it('moves its bounded virtual window on scroll, resize, filters, and page sync', () => {
    const host = createDiv();
    host.doc.body.append(host);
    const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 10_000 }, (_, index) => annotation(index)));
    const firstIds = panel.visibleIds();
    expect(firstIds[0]).toBe('annotation-0');

    const scrollHost = annotationScrollHost(host);
    scrollHost.scrollTop = 5000 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    const middleIds = panel.visibleIds();
    expect(middleIds[0]).not.toBe('annotation-0');
    expect(middleIds.some((id) => id === 'annotation-5000')).toBe(true);
    expect(host.querySelectorAll('.abyss-annotation-card')).toHaveLength(middleIds.length);
    expect(middleIds.length).toBeLessThanOrEqual(48);

    scrollHost.scrollTop = Number.MAX_SAFE_INTEGER;
    scrollHost.dispatchEvent(new Event('scroll'));
    expect(panel.visibleIds()).toContain('annotation-9999');
    expect(host.querySelectorAll('.abyss-annotation-card').length).toBeLessThanOrEqual(48);

    ownerWindow(panel.root).dispatchEvent(new Event('resize'));
    expect(panel.visibleIds()).toContain('annotation-9999');
    panel.setFilter({ query: 'concept 42', colors: new Set() });
    expect(scrollHost.scrollTop).toBe(0);
    expect(panel.visibleIds()[0]).toBe('annotation-42');
    panel.setFilter({ query: '', colors: new Set() });
    panel.setCurrentPage(7500);
    expect(panel.visibleIds()).toContain('annotation-7500');
    expect(host.querySelector('[data-annotation-id="annotation-7500"]')).not.toBeNull();

    const beforeDestroy = panel.visibleIds();
    panel.destroy();
    panel.destroy();
    scrollHost.scrollTop = 0;
    scrollHost.dispatchEvent(new Event('scroll'));
    expect(panel.visibleIds()).toEqual(beforeDestroy);
    host.remove();
  });

  it('offers query and color controls without a separate tag surface', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#ffd400': 'Important', '#00ff00': 'Question' },
      onNavigate: vi.fn(),
    });
    panel.setAnnotations([
      annotation(0),
      annotation(1, { color: '#00ff00', selectedText: 'Different' }),
    ]);
    const input = root.querySelector<HTMLInputElement>('[data-annotation-search]');
    if (input === null) throw new Error('Expected annotation search.');
    input.value = 'different';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(panel.visibleIds()).toEqual(['annotation-1']);

    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const color = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[data-annotation-color]'),
    ).find((candidate) => candidate.dataset['annotationColor'] === '#ffd400');
    if (color === undefined) throw new Error('Expected Important color filter.');
    color.click();
    expect(panel.visibleIds()).toEqual(['annotation-0']);
    expect(root.querySelector('[data-section="tags"]')).toBeNull();
  });

  it('counts semantic color facets', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorNames: { '#ffd400': 'Yellow', '#00ff00': 'Green' },
      colorMeanings: { '#ffd400': 'Important', '#00ff00': 'Question' },
      onNavigate: vi.fn(),
    });
    panel.setAnnotations([
      annotation(0),
      annotation(1),
      annotation(2, { color: '#00ff00' }),
      annotation(3, { color: '#ff00ff' }),
    ]);

    const chips = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-annotation-color]'));
    expect(chips.map((chip) => chip.dataset['annotationColor'])).toEqual([
      '#ffd400',
      '#00ff00',
      '#ff00ff',
    ]);
    expect(
      Object.fromEntries(chips.map((chip) => [chip.dataset['annotationColor'], chip.textContent])),
    ).toEqual({ '#00ff00': 'Question1', '#ffd400': 'Important2', '#ff00ff': '1' });
    expect(chips.map((chip) => chip.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
      'false',
    ]);
  });

  it('keeps unknown color filters to their swatch and count', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#ffd400': '  ', '#00ff00': 'Review', '#0000ff': 'Review' },
      onNavigate: vi.fn(),
    });
    panel.setAnnotations([
      annotation(0),
      annotation(1, { color: '#00ff00' }),
      annotation(2, { color: '#0000ff' }),
    ]);

    const chips = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-annotation-color]'));
    expect(chips.map((chip) => chip.textContent)).toEqual(['Review1', 'Review1', '1']);
    expect(root.querySelector('.abyss-annotation-colors')?.textContent).not.toMatch(
      /#[\da-f]{6}/iu,
    );
    expect(chips.map((chip) => chip.dataset['annotationColor'])).toEqual([
      '#0000ff',
      '#00ff00',
      '#ffd400',
    ]);
  });

  it('does not expose an empty native color as an actionable color facet', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0, { color: '' })]);

    expect(root.querySelector('[data-annotation-color]')).toBeNull();
    expect(root.querySelector('[data-annotation-meaning]')?.textContent).toBe('Highlight');
    panel.destroy();
  });

  it('disambiguates duplicate semantic facet names without exposing hex', () => {
    const root = createDiv();
    const options = {
      colorMeanings: { '#0000ff': 'Review', '#00ff00': 'Review' },
      colorNames: { '#0000ff': 'Blue', '#00ff00': 'Green' },
      onNavigate: vi.fn(),
    };
    const panel = new AnnotationsPanel(root, options);
    panel.setAnnotations([
      annotation(0, { color: '#0000ff' }),
      annotation(1, { color: '#00ff00' }),
      annotation(2, { color: '#123456' }),
      annotation(3, { color: '#654321' }),
    ]);

    const chips = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-annotation-color]'));
    expect(chips.map((chip) => chip.textContent)).toEqual(['Review1', 'Review1', '1', '1']);
    const names = chips.map((chip) => chip.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(4);
    expect(names).toEqual([
      'Review, Blue, 1 annotation',
      'Review, Green, 1 annotation',
      'Color 1, 1 annotation',
      'Color 2, 1 annotation',
    ]);
    expect(names.join(' ')).not.toMatch(/#[\da-f]{6}/iu);

    const repeatedRoot = createDiv();
    const repeatedPanel = new AnnotationsPanel(repeatedRoot, {
      colorMeanings: { '#0000ff': 'Later', '#00ff00': 'Later' },
      colorNames: { '#0000ff': 'Marker', '#00ff00': 'Marker' },
      onNavigate: vi.fn(),
    });
    repeatedPanel.setAnnotations([
      annotation(0, { color: '#0000ff' }),
      annotation(1, { color: '#00ff00' }),
    ]);
    expect(
      Array.from(
        repeatedRoot.querySelectorAll<HTMLButtonElement>('[data-annotation-color]'),
        (chip) => chip.getAttribute('aria-label'),
      ),
    ).toEqual(['Later, Color 1 of 2, 1 annotation', 'Later, Color 2 of 2, 1 annotation']);
  });

  it('filters without scanning rendered DOM', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#ffd400': 'Important', '#00ff00': 'Question' },
      onNavigate: vi.fn(),
    });
    panel.setAnnotations([
      annotation(0),
      annotation(1, { color: '#00ff00' }),
      annotation(2, { color: '#00ff00' }),
    ]);
    root
      .querySelector<HTMLElement>('[data-annotation-id="annotation-0"]')
      ?.replaceChildren('Question');
    const question = root.querySelector<HTMLButtonElement>('[data-annotation-color="#00ff00"]');
    if (question === null) throw new Error('Expected Question color facet.');

    question.click();

    expect(panel.visibleIds()).toEqual(['annotation-1', 'annotation-2']);
    expect(
      root
        .querySelector<HTMLButtonElement>('[data-annotation-color="#00ff00"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('keeps a selected zero-count color available after live projection deletion', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#0000ff': 'Review', '#ffd400': 'Important' },
      onNavigate: vi.fn(),
    });
    const blue = {
      key: 'blue-row',
      annotation: annotation(0, { color: '#0000ff', tags: ['Question'] }),
      nativeId: 'annotation-0',
      writable: true,
    } satisfies AnnotationProjectionRow;
    const yellow = {
      key: 'yellow-row',
      annotation: annotation(1, { color: '#ffd400', tags: ['Theory'] }),
      nativeId: 'annotation-1',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([blue, yellow]);
    root.querySelector<HTMLButtonElement>('[data-annotation-color="#0000ff"]')?.click();

    panel.setProjectedAnnotations([yellow]);

    const color = root.querySelector<HTMLButtonElement>('[data-annotation-color="#0000ff"]');
    expect(color?.getAttribute('aria-pressed')).toBe('true');
    expect(color?.querySelector('[class$="-count"]')?.textContent).toBe('0');
    expect(root.querySelector('[data-annotations-status]')?.textContent).toBe(
      'No matching annotations',
    );

    color?.click();
    expect(panel.visibleIds()).toEqual(['annotation-1']);
    expect(root.querySelector('[data-annotation-color="#0000ff"]')).toBeNull();
  });

  it('renders links and tags only inside the raw comment text', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#ffd400': 'Important' },
      onNavigate: vi.fn(),
    });
    panel.setAnnotations([
      annotation(0, {
        selectedText: 'A precise passage from the document.',
        comment: 'Compare #Evidence with [[Governing rule|the governing rule]].',
        links: ['Governing rule', 'Case notes'],
        tags: ['Evidence', 'Review'],
      }),
      annotation(1, { selectedText: ' ', comment: '', links: [], tags: [] }),
    ]);

    const card = root.querySelector<HTMLElement>('[data-annotation-id="annotation-0"]');
    expect(card?.querySelector('[data-annotation-page]')?.textContent).toBe('Page 1');
    expect(card?.querySelector('[data-annotation-meaning]')?.textContent).toBe('Important');
    expect(card?.querySelector('[data-annotation-quote]')?.textContent).toBe(
      'A precise passage from the document.',
    );
    expect(card?.querySelector('[data-annotation-comment]')?.textContent).toBe(
      'Compare #Evidence with [[Governing rule|the governing rule]].',
    );
    expect(card?.querySelector('[data-annotation-link]')).toBeNull();
    expect(card?.querySelector('[data-annotation-card-tag]')).toBeNull();
    expect(root.querySelector('[data-section="tags"]')).toBeNull();
    expect(card?.querySelector('div')).toBeNull();
    expect(Array.from(card?.children ?? [], (element) => element.tagName)).toEqual([
      'SPAN',
      'SPAN',
      'SPAN',
    ]);
    expect(card?.querySelector('.internal-link')).toBeNull();
    const empty = root.querySelector<HTMLElement>('[data-annotation-id="annotation-1"]');
    expect(empty?.querySelector('[data-annotation-quote]')).toBeNull();
    expect(empty?.querySelector('[data-annotation-comment]')).toBeNull();
    expect(empty?.querySelector('[data-annotation-links]')).toBeNull();
    expect(empty?.querySelector('[data-annotation-card-tags]')).toBeNull();
  });

  it('uses one neutral navigation target with a colored quote rail and true roving focus', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onNavigate = vi.fn();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#ffd400': 'Important' },
      onNavigate,
    });
    panel.setAnnotations([annotation(0), annotation(1)]);
    const firstRow = root.querySelector<HTMLElement>('.abyss-annotation-card-row');
    const firstCard = firstRow?.querySelector<HTMLButtonElement>('.abyss-annotation-card');
    const quote = firstCard?.querySelector<HTMLElement>('[data-annotation-quote]');
    const comment = firstCard?.querySelector<HTMLElement>('[data-annotation-comment]');

    expect(firstRow?.tagName).toBe('ARTICLE');
    expect(firstRow?.getAttribute('role')).toBe('listitem');
    expect(firstRow?.querySelectorAll(':scope > .abyss-annotation-card')).toHaveLength(1);
    expect(firstCard?.querySelector('button, a, input, textarea, select')).toBeNull();
    expect(firstCard?.style.getPropertyValue('--abyss-annotation-color')).toBe('');
    expect(quote?.style.getPropertyValue('--abyss-annotation-color')).toBe('#ffd400');
    expect(comment?.style.getPropertyValue('--abyss-annotation-color')).toBe('');
    expect(firstCard?.querySelector('[data-annotation-color-swatch]')).toBeNull();

    firstCard?.focus();
    firstCard?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    const cards = Array.from(root.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'));
    expect(cards.map((card) => card.tabIndex)).toEqual([-1, 0]);
    expect(root.doc.activeElement).toBe(cards[1]);
    cards[1]?.click();
    expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 1 }));
    root.remove();
  });

  it('finds a late palette name and clears a hidden color query when only a few colors remain', () => {
    const root = createDiv();
    const list = Array.from({ length: 17 }, (_, index) =>
      annotation(index, { color: `#${index.toString(16).padStart(6, '0')}` }),
    );
    const colorNames = Object.fromEntries(
      list.map((item, index) => [item.color ?? '', `Swatch ${index}`] as const),
    );
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn(), colorNames });
    panel.setAnnotations(list);
    const search = root.querySelector<HTMLInputElement>('[data-annotation-color-search]');
    if (search === null) throw new Error('Expected color search');
    search.value = 'swatch 16';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelector('[data-annotation-color="#000010"]')).not.toBeNull();
    panel.setAnnotations(list.slice(0, 2));
    expect(search.hidden).toBe(true);
    expect(root.querySelectorAll('[data-annotation-color]')).toHaveLength(2);
    panel.destroy();
  });
  it('keeps imported color facets bounded and finds a late color on demand', () => {
    beginPluginActivation();
    endPluginActivation();
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations(
      Array.from({ length: 10_000 }, (_, index) =>
        annotation(index, { color: `#${index.toString(16).padStart(6, '0')}` }),
      ),
    );
    expect(root.querySelectorAll('[data-annotation-color-row]').length).toBeLessThanOrEqual(16);
    const search = root.querySelector<HTMLInputElement>('[data-annotation-color-search]');
    if (search === null) throw new Error('Expected color search for a high-cardinality facet.');
    search.value = '#00270f';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const lateColor = root.querySelector<HTMLButtonElement>('[data-annotation-color="#00270f"]');
    if (lateColor === null) throw new Error('Expected the searched late color.');
    lateColor.click();

    expect(panel.visibleIds()).toEqual(['annotation-9999']);
    expect(root.querySelectorAll('[data-annotation-color-row]').length).toBeLessThanOrEqual(16);
    expect(readerPerformanceSnapshot().counters.maxAnnotationPanelNodes).toBeLessThanOrEqual(1_024);
  });

  it('renders color meanings, supports arrows, and syncs current page', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onNavigate = vi.fn();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#ffd400': 'Important' },
      onNavigate,
    });
    panel.setAnnotations([annotation(0), annotation(1)]);
    expect(root.querySelector('[data-section="tags"]')).toBeNull();
    expect(root.textContent).toContain('Important');
    panel.setCurrentPage(1);
    const current = root.querySelector<HTMLElement>('[data-annotation-id="annotation-1"]');
    current?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(root.doc.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-0');
    current?.click();
    expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 1 }));
    root.remove();
  });

  it('focus does not activate while roving with arrows, Home, and End', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onActivate = vi.fn<(activation: AnnotationPanelActivation) => void>();
    const panel = new AnnotationsPanel(root, { onActivate, onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0), annotation(1), annotation(2)]);
    const first = root.querySelector<HTMLButtonElement>('[data-annotation-id="annotation-0"]');
    if (first === null) throw new Error('Expected the first annotation card.');

    first.focus();
    for (const key of ['ArrowDown', 'ArrowUp', 'End', 'Home']) {
      root.doc.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }),
      );
    }

    expect(onActivate).not.toHaveBeenCalled();
    expect(root.doc.activeElement).toBe(first);
    panel.destroy();
    root.remove();
  });

  it('navigates on primary activation and opens the editor only from explicit context commands', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onActivate = vi.fn<(activation: AnnotationPanelActivation) => void>();
    const onNavigate = vi.fn<(location: DocumentLocation) => void>();
    const panel = new AnnotationsPanel(root, { onActivate, onNavigate });
    const overlapping = [
      {
        key: 'overlap-first-row',
        annotation: annotation(0, { selectedText: 'First overlap' }),
        nativeId: 'native-first',
        writable: true,
      },
      {
        key: 'overlap-second-row',
        annotation: annotation(1, {
          anchor: annotation(0).anchor,
          selectedText: 'Second overlap',
        }),
        nativeId: 'native-second',
        writable: true,
      },
    ] satisfies readonly AnnotationProjectionRow[];
    panel.setProjectedAnnotations(overlapping);
    const second = root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="overlap-second-row"]',
    );
    if (second === null) throw new Error('Expected the second overlapping annotation card.');
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 40, width: 240, x: 64, y: 288 }),
    );

    second.focus();
    onActivate.mockClear();
    second.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 64, clientY: 328 }),
    );
    second.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 64,
        clientY: 328,
      }),
    );
    for (const init of [
      { key: 'Enter' },
      { key: ' ' },
      { key: 'F2' },
      { key: 'ContextMenu' },
      { key: 'F10', shiftKey: true },
    ] satisfies KeyboardEventInit[]) {
      second.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
      );
    }

    const expectedContextActivation = {
      annotation: overlapping[1]?.annotation,
      clientPosition: { x: 64, y: 328 },
      location: {
        coordinateSpace: 'page-points-top-left',
        pageIndex: 0,
        x: 0,
        y: 0,
      },
      nativeId: 'native-second',
      rowId: 'overlap-second-row',
    };
    expect(onNavigate.mock.calls.map(([location]) => location)).toEqual(
      Array.from({ length: 3 }, () => expectedContextActivation.location),
    );
    expect(onActivate.mock.calls.map(([activation]) => activation)).toEqual([
      expectedContextActivation,
    ]);
    const selected = root.querySelectorAll('.abyss-annotation-card[aria-current="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0]?.getAttribute('data-annotation-row-id')).toBe('overlap-second-row');
    panel.destroy();
    root.remove();
  });

  it('exposes only supported native menu actions and routes edits by row', () => {
    const choices = cardMenuChoices();
    const root = createDiv();
    const onActivate = vi.fn();
    const onCopy = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      onActivate,
      onCopy,
      canCopyText: true,
    });
    const item = annotation(0, {
      comment: '',
      capabilities: {
        ...annotation(0).capabilities,
        comment: { available: true },
        deletion: { available: true },
      },
    });
    panel.setProjectedAnnotations([
      { key: 'a', nativeId: '389R', writable: true, annotation: item },
    ]);
    root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit')?.click();
    expect(root.querySelector('[data-add-comment]')).toBeNull();
    root.querySelector<HTMLButtonElement>('.abyss-annotation-card')?.click();
    expect(root.querySelector('button[data-add-comment]')?.textContent).toBe('Add comment…');
    panel.clearSelection();
    expect(root.querySelector('[data-add-comment]')).toBeNull();
    expect([...choices.keys()]).toEqual([
      'Go to annotation',
      'Add comment',
      'Copy annotation',
      'Insert annotation into note',
      'Copy quote',
      'Copy link',
      'Delete annotation',
    ]);
    choices.get('Copy annotation')?.();
    expect(onCopy).toHaveBeenCalledWith(item, 'annotation');
    choices.get('Insert annotation into note')?.();
    expect(onCopy).toHaveBeenCalledWith(item, 'insert');
    choices.get('Copy quote')?.();
    expect(onCopy).toHaveBeenCalledWith(item, 'quote');
    choices.get('Add comment')?.();
    expect(onActivate).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'comment', rowId: 'a' }),
    );
    choices.get('Delete annotation')?.();
    expect(onActivate).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'delete', nativeId: '389R' }),
    );
    panel.setProjectedAnnotations([]);
    choices.get('Delete annotation')?.();
    expect(onActivate).toHaveBeenCalledTimes(2);
    panel.destroy();
    choices.clear();
    const host = createDiv();
    const protectedPanel = new AnnotationsPanel(host, {
      onNavigate: vi.fn(),
      onCopy,
      canCopyText: false,
    });
    protectedPanel.setProjectedAnnotations([
      { key: 'b', nativeId: 'runtime', runtimeId: 'runtime', writable: true, annotation: item },
    ]);
    host.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit')?.click();
    expect(choices.has('Copy link')).toBe(false);
    expect(choices.has('Copy quote')).toBe(false);
    protectedPanel.setProjectedAnnotations([
      { key: 'b', nativeId: 'verified', runtimeId: 'runtime', writable: true, annotation: item },
    ]);
    host
      .querySelector<HTMLButtonElement>('.abyss-annotation-card')
      ?.dispatchEvent(new MouseEvent('contextmenu'));
    expect(choices.has('Copy link')).toBe(true);
    protectedPanel.destroy();
  });

  it('keeps the previous selection when its edit cannot flush', () => {
    const root = createDiv();
    const onSelect = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      beforeSelect: () => false,
      onSelect,
    });
    panel.setAnnotations([annotation(0), annotation(1)]);
    panel.selectAnnotation('annotation-0', false);
    root.querySelector<HTMLButtonElement>('[data-annotation-id="annotation-1"]')?.click();
    expect(onSelect).not.toHaveBeenCalled();
    expect(root.querySelector('[aria-current=true]')?.getAttribute('data-annotation-id')).toBe(
      'annotation-0',
    );
    panel.destroy();
  });

  it('routes every compact writable-card edit gesture through the one activation callback', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onActivate = vi.fn<(activation: AnnotationPanelActivation) => void>();
    const onSelect = vi.fn<(activation: AnnotationPanelActivation) => void>();
    const panel = new AnnotationsPanel(root, { onActivate, onNavigate: vi.fn(), onSelect });
    const item = annotation(0, {
      comment: 'A visible editable comment',
      capabilities: { ...annotation(0).capabilities, comment: { available: true } },
    });
    panel.setProjectedAnnotations([
      {
        annotation: item,
        key: 'writable-row',
        nativeId: 'native-writable',
        writable: true,
      },
    ]);
    const card = root.querySelector<HTMLButtonElement>('.abyss-annotation-card');
    const edit = root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit');
    const comment = root.querySelector<HTMLElement>('[data-annotation-comment]');
    if (card === null || edit === null || comment === null)
      throw new Error('Expected one complete writable annotation card.');
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ height: 52, width: 240, x: 40, y: 80 }),
    );

    card.click();
    card.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }),
    );
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onActivate).not.toHaveBeenCalled();

    edit.click();
    expect(edit.getAttribute('aria-expanded')).toBe('true');
    expect(onActivate).not.toHaveBeenCalled();
    const editGestures = [
      () => {
        comment.click();
      },
      () =>
        card.dispatchEvent(
          new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'F2' }),
        ),
    ];
    for (const [index, gesture] of editGestures.entries()) {
      gesture();
      expect(onActivate).toHaveBeenCalledTimes(index + 1);
      expect(onActivate).toHaveBeenLastCalledWith({
        annotation: item,
        clientPosition: { x: 40, y: 132 },
        location: {
          coordinateSpace: 'page-points-top-left',
          pageIndex: 0,
          x: 0,
          y: 0,
        },
        nativeId: 'native-writable',
        action: 'comment',
        rowId: 'writable-row',
      });
    }
    expect(root.querySelectorAll('.abyss-annotation-editor-popover')).toHaveLength(0);
    panel.destroy();
    root.remove();
  });

  it('keeps comments visible and exposes a geometry-neutral sibling menu trigger for every row', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onActivate: vi.fn(), onNavigate: vi.fn() });
    panel.setProjectedAnnotations([
      {
        annotation: annotation(0, { comment: 'Writable note' }),
        key: 'writable-row',
        nativeId: 'native-writable',
        writable: true,
      },
      {
        annotation: annotation(1, { comment: 'Read-only note' }),
        key: 'read-only-row',
        nativeId: 'native-read-only',
        writable: false,
      },
      {
        annotation: annotation(2, {
          comment: 'Provisional but writable note',
          identity: { kind: 'legacy', fingerprint: 'pending-native' },
        }),
        key: 'provisional-row',
        nativeId: 'pending-native',
        provisionalId: 'pending-native',
        writable: true,
      },
    ]);

    const writableRow = root.querySelector<HTMLElement>(
      '.abyss-annotation-card-row[data-annotation-row-id="writable-row"]',
    );
    const readOnlyRow = root.querySelector<HTMLElement>(
      '.abyss-annotation-card-row[data-annotation-row-id="read-only-row"]',
    );
    const provisionalRow = root.querySelector<HTMLElement>(
      '.abyss-annotation-card-row[data-annotation-row-id="provisional-row"]',
    );
    expect(
      Array.from(root.querySelectorAll('[data-annotation-comment]'), (node) => node.textContent),
    ).toEqual(['Writable note', 'Read-only note', 'Provisional but writable note']);
    expect(writableRow?.querySelector(':scope > .abyss-annotation-card-edit')).not.toBeNull();
    expect(readOnlyRow?.querySelector(':scope > .abyss-annotation-card-edit')).not.toBeNull();
    expect(provisionalRow?.querySelector(':scope > .abyss-annotation-card-edit')).not.toBeNull();
    expect(
      writableRow?.querySelector('.abyss-annotation-card .abyss-annotation-card-edit'),
    ).toBeNull();
    panel.destroy();
  });

  it('updates the retained edit trigger with the current semantic color name and fallback', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      colorMeanings: { '#00aa44': 'Question' },
      colorNames: { '#5fb236': 'Green' },
      onActivate: vi.fn(),
      onNavigate: vi.fn(),
    });
    const row = {
      annotation: annotation(0, { color: '#5fb236' }),
      key: 'semantic-color-row',
      nativeId: 'native-semantic-color',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([row]);
    const action = root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit');
    if (action === null) throw new Error('Expected the writable edit trigger.');
    expect({ label: action.getAttribute('aria-label'), title: action.title }).toEqual({
      label: 'Annotation actions, Green',
      title: '',
    });

    panel.setProjectedAnnotations([{ ...row, annotation: annotation(0, { color: '#00aa44' }) }]);
    expect(root.querySelector('.abyss-annotation-card-edit')).toBe(action);
    expect({ label: action.getAttribute('aria-label'), title: action.title }).toEqual({
      label: 'Annotation actions, Question',
      title: '',
    });

    panel.setProjectedAnnotations([{ ...row, annotation: annotation(0, { color: '#123456' }) }]);
    expect(root.querySelector('.abyss-annotation-card-edit')).toBe(action);
    expect({ label: action.getAttribute('aria-label'), title: action.title }).toEqual({
      label: 'Annotation actions, Custom color',
      title: '',
    });
    panel.destroy();
  });

  it('retains and prunes row-keyed writable capability without remounting unrelated cards', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onActivate: vi.fn(), onNavigate: vi.fn() });
    const first = annotation(0);
    const second = annotation(1);
    const rows = [
      { annotation: first, key: 'first-row', nativeId: 'native-first', writable: true },
      { annotation: second, key: 'second-row', nativeId: 'native-second', writable: true },
    ] satisfies readonly AnnotationProjectionRow[];
    const firstRow = rows[0];
    const secondRow = rows[1];
    if (firstRow === undefined || secondRow === undefined)
      throw new Error('Expected two projected annotation rows.');
    panel.setProjectedAnnotations(rows);
    const unrelatedCard = root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card[data-annotation-row-id="second-row"]',
    );
    const unrelatedAction = root.querySelector<HTMLButtonElement>(
      '.abyss-annotation-card-row[data-annotation-row-id="second-row"] > .abyss-annotation-card-edit',
    );
    const unrelatedHeader = unrelatedCard?.querySelector('[data-annotation-header]');
    const unrelatedComment = unrelatedCard?.querySelector('[data-annotation-comment]');
    expect(unrelatedHeader).toBeTruthy();
    expect(unrelatedComment).toBeTruthy();

    const updatedFirst = {
      ...firstRow,
      annotation: annotation(0, { color: '#00aa44', comment: 'Updated first comment' }),
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([updatedFirst, secondRow]);
    expect(unrelatedCard?.querySelector('[data-annotation-header]')).toBe(unrelatedHeader);
    expect(unrelatedCard?.querySelector('[data-annotation-comment]')).toBe(unrelatedComment);
    expect(root.querySelector('[data-annotation-row-id="first-row"]')?.textContent).toContain(
      'Updated first comment',
    );
    expect(root.querySelector('.abyss-annotation-card[data-annotation-row-id="second-row"]')).toBe(
      unrelatedCard,
    );
    expect(
      root.querySelector(
        '.abyss-annotation-card-row[data-annotation-row-id="second-row"] > .abyss-annotation-card-edit',
      ),
    ).toBe(unrelatedAction);

    panel.setProjectedAnnotations([{ ...updatedFirst, writable: false }, secondRow]);
    expect(
      root.querySelector(
        '.abyss-annotation-card-row[data-annotation-row-id="first-row"] > .abyss-annotation-card-edit',
      ),
    ).not.toBeNull();
    expect(root.querySelector('.abyss-annotation-card[data-annotation-row-id="second-row"]')).toBe(
      unrelatedCard,
    );
    expect(
      root.querySelector(
        '.abyss-annotation-card-row[data-annotation-row-id="second-row"] > .abyss-annotation-card-edit',
      ),
    ).toBe(unrelatedAction);

    panel.setProjectedAnnotations([secondRow]);
    expect(unrelatedCard?.querySelector('[data-annotation-header]')).toBe(unrelatedHeader);
    expect(unrelatedCard?.querySelector('[data-annotation-comment]')).toBe(unrelatedComment);
    expect(root.querySelector('[data-annotation-row-id="first-row"]')).toBeNull();
    expect(root.querySelector('.abyss-annotation-card[data-annotation-row-id="second-row"]')).toBe(
      unrelatedCard,
    );
    panel.setProjectedAnnotations([updatedFirst, secondRow]);
    expect(
      root.querySelector(
        '.abyss-annotation-card-row[data-annotation-row-id="first-row"] > .abyss-annotation-card-edit',
      ),
    ).not.toBeNull();
    panel.destroy();
  });

  it('clears a removed selected row without resurrecting aria-current when the key returns', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const row = {
      annotation: annotation(0),
      key: 'selected-row',
      nativeId: 'native-selected',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([row]);
    panel.selectAnnotation('native-selected', false);
    expect(root.querySelector('.abyss-annotation-card[aria-current="true"]')).not.toBeNull();

    panel.setProjectedAnnotations([]);
    panel.setProjectedAnnotations([row]);

    expect(root.querySelector('.abyss-annotation-card[aria-current="true"]')).toBeNull();
    panel.destroy();
  });

  it('context menu activation prevents default and exposes no Copy or Insert surface', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const onActivate = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onActivate,
      onNavigate: vi.fn(),
    });
    panel.setAnnotations([annotation(0)]);
    const card = root.querySelector<HTMLButtonElement>('.abyss-annotation-card');
    if (card === null) throw new Error('Expected an annotation card.');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });

    card.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(onActivate).not.toHaveBeenCalled();
    expect(card.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('.abyss-annotation-card-actions')).toBeNull();
    expect(root.textContent).not.toMatch(/Copy|Insert/u);
    panel.destroy();
    root.remove();
  });

  it('makes a mouse-context invoking card the roving focus restoration target', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onActivate: vi.fn(), onNavigate: vi.fn() });
    panel.setAnnotations([annotation(0), annotation(1)]);
    const cards = Array.from(root.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'));
    const first = cards[0];
    const second = cards[1];
    if (first === undefined || second === undefined)
      throw new Error('Expected two annotation cards.');
    first.focus();

    second.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));

    expect(root.doc.activeElement).toBe(second);
    expect(cards.map((card) => card.tabIndex)).toEqual([-1, 0]);
    panel.destroy();
    root.remove();
  });

  it('shows one background failure state without throwing', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setUnavailable();
    expect(root.querySelector('[role="status"]')?.textContent).toBe("Couldn't load annotations");
  });

  it('keeps focus in the owning list and preserves the active card action on refresh', () => {
    const host = document.body.createDiv();
    const first = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    const second = new AnnotationsPanel(host, { onNavigate: vi.fn() });
    const row = { key: 'same', annotation: annotation(0), nativeId: 'id', writable: false };
    first.setProjectedAnnotations([row]);
    second.setProjectedAnnotations([row]);
    const button = first.root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit');
    if (button === null) throw new Error('Missing action');
    button.focus();
    const changed = { ...row, annotation: annotation(0, { comment: 'Changed' }) };
    first.setProjectedAnnotations([changed]);
    expect.soft(document.activeElement).toBe(button);
    button.focus();
    second.setProjectedAnnotations([changed]);
    expect(document.activeElement).toBe(button);
    first.destroy();
    second.destroy();
    host.remove();
  });

  it('sets drag payloads without exposing a separate card action surface', () => {
    const root = createDiv();
    const onTransfer = vi.fn();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn(), onTransfer });
    const item = annotation(2);
    panel.setAnnotations([item]);
    const row = root.querySelector<HTMLElement>('[draggable="true"]');
    if (row === null) throw new Error('Expected draggable annotation row.');
    const transfer = { setData: vi.fn() } as unknown as DataTransfer;
    row.dispatchEvent(
      Object.assign(new Event('dragstart', { bubbles: true }), { dataTransfer: transfer }),
    );
    expect(onTransfer).toHaveBeenCalledWith(item, transfer);
    expect(root.querySelector('.abyss-annotation-card-actions')).toBeNull();
  });

  it.each(['runtimeId', 'provisionalId'])(
    'prevents drag with only a %s until the row is persisted',
    (field) => {
      const root = createDiv();
      const onTransfer = vi.fn();
      const panel = new AnnotationsPanel(root, { onNavigate: vi.fn(), onTransfer });
      const item = {
        key: 'row',
        nativeId: 'local',
        [field]: 'local',
        annotation: annotation(0),
        writable: true,
      };
      panel.setProjectedAnnotations([item]);
      const card = root.querySelector<HTMLButtonElement>('.abyss-annotation-card');
      const drag = () =>
        card?.dispatchEvent(
          Object.assign(new Event('dragstart', { bubbles: true }), {
            dataTransfer: { setData: vi.fn() },
          }),
        );
      expect.soft(card?.draggable).toBe(false);
      drag();
      expect(onTransfer).not.toHaveBeenCalled();
      panel.setProjectedAnnotations([{ ...item, nativeId: 'saved' }]);
      expect(card?.draggable).toBe(true);
      drag();
      expect(onTransfer).toHaveBeenCalledOnce();
      panel.destroy();
    },
  );

  it('keeps uncommitted annotations silent with no transfer surface', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      onTransfer: vi.fn(),
    });
    panel.setAnnotations([
      { ...annotation(1), identity: { kind: 'legacy', fingerprint: 'pending' } },
    ]);
    expect(root.textContent).not.toMatch(/save|autosave|pending/iu);
    expect(root.querySelector('[data-annotation-provisional="true"]')).not.toBeNull();
    expect(root.querySelector('[draggable="true"]')).toBeNull();
    expect(root.querySelector('[data-action="copy-annotation-link"]')).toBeNull();
    expect(root.querySelector('[data-action="insert-annotation"]')).toBeNull();
  });

  it('does not expose PDF transfer controls for stable reflowable annotations', () => {
    const root = createDiv();
    const onNavigate = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onNavigate,
      onTransfer: vi.fn(),
    });
    panel.setAnnotations([
      {
        ...annotation(1),
        anchor: {
          kind: 'reflowable-text',
          selector: { exact: 'text', prefix: '', suffix: '' },
          progression: 0.2,
        },
      },
    ]);
    root.querySelector<HTMLButtonElement>('.abyss-annotation-card')?.click();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(root.querySelector('[data-annotation-page]')).toBeNull();
    expect(root.querySelector('[data-action="annotation-actions"]')).toBeNull();
    expect(root.querySelector('[data-comment-editable]')).toBeNull();
    expect(root.querySelector('[draggable="true"]')).toBeNull();
    expect(root.querySelector('[data-action="copy-annotation-link"]')).toBeNull();
    expect(root.querySelector('[data-action="insert-annotation"]')).toBeNull();
  });

  it('uses direct listitem rows and contains drag failures', () => {
    const root = createDiv();
    const item = annotation(1);
    const onTransferFailure = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      onTransfer: () => {
        throw new Error('drag failed');
      },
      onTransferFailure,
    });
    panel.setAnnotations([item]);
    const row = root.querySelector<HTMLElement>('[role="listitem"]');
    expect(row?.parentElement).toBe(root.querySelector('[role="list"]'));
    row?.dispatchEvent(
      Object.assign(new Event('dragstart', { bubbles: true }), {
        dataTransfer: { setData: vi.fn() },
      }),
    );
    expect(onTransferFailure).toHaveBeenCalledWith(item, expect.any(Error));
  });

  it('selects a resolved annotation and renders explicit unresolved/ambiguous state', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 200 }, (_, index) => annotation(index)));
    expect(panel.selectAnnotation('annotation-150')).toBe(true);
    expect(
      root.querySelector('[data-annotation-id="annotation-150"]')?.getAttribute('aria-current'),
    ).toBe('true');
    panel.setResolutionError('ambiguous', 'Books/Book.pdf');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(
      'matches more than one annotation',
    );
    panel.setResolutionError('unresolved', 'Books/Book.pdf');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('could not be found');
    root.remove();
  });

  it('clears active facets, renders empty state, and navigates every geometry kind', () => {
    const root = createDiv();
    const onNavigate = vi.fn();
    const panel = new AnnotationsPanel(root, { onNavigate });
    const annotations = [
      annotation(0, { selectedText: null, comment: '' }),
      annotation(1, {
        anchor: {
          kind: 'fixed-page',
          pageIndex: 1,
          coordinateSpace: 'page-points-top-left',
          geometry: { kind: 'rectangle', rectangle: { x: 2, y: 3, width: 4, height: 5 } },
        },
      }),
      annotation(2, {
        anchor: {
          kind: 'fixed-page',
          pageIndex: 2,
          coordinateSpace: 'page-points-top-left',
          geometry: {
            kind: 'quadrilaterals',
            quadrilaterals: [
              {
                topLeft: { x: 6, y: 7 },
                topRight: { x: 8, y: 7 },
                bottomLeft: { x: 6, y: 9 },
                bottomRight: { x: 8, y: 9 },
              },
            ],
          },
        },
      }),
      annotation(3, {
        anchor: {
          kind: 'fixed-page',
          pageIndex: 3,
          coordinateSpace: 'page-points-top-left',
          geometry: { kind: 'ink', paths: [[{ x: 10, y: 11 }]] },
        },
      }),
    ];
    panel.setAnnotations(annotations);
    root.querySelectorAll<HTMLButtonElement>('[data-annotation-id]').forEach((card) => {
      card.click();
    });
    expect(onNavigate).toHaveBeenNthCalledWith(1, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 0,
      x: 0,
      y: 0,
    });
    expect(onNavigate).toHaveBeenNthCalledWith(2, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 1,
      x: 2,
      y: 3,
    });
    expect(onNavigate).toHaveBeenNthCalledWith(3, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 2,
      x: 6,
      y: 7,
    });
    expect(onNavigate).toHaveBeenNthCalledWith(4, {
      coordinateSpace: 'page-points-top-left',
      pageIndex: 3,
      x: 10,
      y: 11,
    });

    panel.setFilter({ query: 'missing', colors: new Set() });
    expect(root.textContent).toContain('No matching annotations');
    panel.setFilter({ query: '', colors: new Set() });
    const firstColor = root.querySelector<HTMLButtonElement>('[data-annotation-color]');
    if (firstColor === null) throw new Error('Expected color facet.');
    firstColor.click();
    root.querySelector<HTMLButtonElement>('[data-annotation-color]')?.click();
  });

  it('moves the virtual window with End, Down, Home and current-page synchronization', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    panel.setAnnotations(Array.from({ length: 200 }, (_, index) => annotation(index)));
    const keyboard = (key: string): KeyboardEvent =>
      new KeyboardEvent('keydown', { bubbles: true, key });
    root
      .querySelector<HTMLElement>('[data-annotation-id="annotation-0"]')
      ?.dispatchEvent(keyboard('End'));
    expect(root.doc.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-199');
    root.doc.activeElement?.dispatchEvent(keyboard('Home'));
    expect(root.doc.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-0');
    root.doc.activeElement?.dispatchEvent(keyboard('ArrowDown'));
    expect(root.doc.activeElement?.getAttribute('data-annotation-id')).toBe('annotation-1');
    panel.setCurrentPage(150);
    expect(root.querySelector('[data-annotation-id="annotation-150"]')).not.toBeNull();
    root.remove();
  });

  it('keeps exactly one mounted roving tab stop after every virtual-window transition', () => {
    const root = createDiv();
    root.doc.body.append(root);
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const rows = Array.from({ length: 200 }, (_, index) => ({
      annotation: annotation(index),
      key: `row-${String(index)}`,
      nativeId: `native-${String(index)}`,
      writable: true,
    }));
    const expectOneMountedTabStop = (): void => {
      const cards = Array.from(root.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'));
      expect(cards.filter((card) => card.tabIndex === 0)).toHaveLength(1);
    };
    panel.setProjectedAnnotations(rows);
    expectOneMountedTabStop();

    const scrollHost = annotationScrollHost(root);
    scrollHost.scrollTop = 120 * 112;
    scrollHost.dispatchEvent(new Event('scroll'));
    expectOneMountedTabStop();

    panel.setCurrentPage(175);
    expectOneMountedTabStop();

    panel.setFilter({ query: 'Concept 190', colors: new Set() });
    expectOneMountedTabStop();

    panel.setFilter({ query: '', colors: new Set() });
    panel.selectAnnotation('annotation-190');
    panel.setProjectedAnnotations(rows.filter((row) => row.nativeId !== 'native-190'));
    expectOneMountedTabStop();
    root.remove();
  });
});

describe('AnnotationsPanel retained presentation', () => {
  it('edits a writable anchored book comment with F2', () => {
    const root = createDiv();
    const onActivate = vi.fn();
    const panel = new AnnotationsPanel(root, { onActivate, onNavigate: vi.fn() });
    const item = {
      ...annotation(0),
      anchor: {
        kind: 'reflowable-text',
        location: { coordinateSpace: 'text', section: 0, address: 'mark:abc' },
        selector: { exact: 'Moon', prefix: '', suffix: '' },
        progression: null,
      },
    } as const;
    panel.setProjectedAnnotations([
      { annotation: item, key: 'mark', nativeId: 'abc', writable: true },
    ]);
    root
      .querySelector('.abyss-annotation-card')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2' }));
    expect(onActivate).toHaveBeenCalledWith(
      expect.objectContaining({ annotation: item, nativeId: 'abc' }),
    );
    panel.destroy();
  });
  it('retains unchanged facets and edit controls while rebinding actions to the latest annotation', () => {
    const root = createDiv();
    const onActivate = vi.fn<(activation: AnnotationPanelActivation) => void>();
    const onSelect = vi.fn<(activation: AnnotationPanelActivation) => void>();
    const panel = new AnnotationsPanel(root, { onActivate, onNavigate: vi.fn(), onSelect });
    const first = annotation(0);
    const row = {
      annotation: first,
      key: 'retained-presentation',
      nativeId: 'native-before',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([row]);
    const card = root.querySelector<HTMLButtonElement>('.abyss-annotation-card');
    const action = root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit');
    const color = root.querySelector<HTMLButtonElement>('[data-annotation-color]');
    if (card === null || action === null || color === null)
      throw new Error('Expected a writable card and its facet.');
    const header = card.querySelector('[data-annotation-header]');
    const quote = card.querySelector('[data-annotation-quote]');
    const comment = card.querySelector('[data-annotation-comment]');
    const observer = new MutationObserver(() => undefined);
    observer.observe(action, { attributes: true });
    const latest = { ...first, author: 'Current author metadata' };

    panel.setProjectedAnnotations([{ ...row, annotation: latest, nativeId: 'native-after' }]);

    expect(root.querySelector('[data-annotation-color]')).toBe(color);
    expect(root.querySelector('.abyss-annotation-card')).toBe(card);
    expect(root.querySelector('.abyss-annotation-card-edit')).toBe(action);
    expect(card.querySelector('[data-annotation-header]')).toBe(header);
    expect(card.querySelector('[data-annotation-quote]')).toBe(quote);
    expect(card.querySelector('[data-annotation-comment]')).toBe(comment);
    expect(observer.takeRecords()).toEqual([]);
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2' }));
    expect(onActivate).toHaveBeenLastCalledWith(
      expect.objectContaining({ annotation: latest, nativeId: 'native-after' }),
    );
    expect(onActivate.mock.calls[0]?.[0].annotation).toBe(latest);
    card.click();
    expect(onSelect.mock.calls[0]?.[0].annotation).toBe(latest);
    observer.disconnect();
    panel.destroy();
    root.remove();
  });

  it('refreshes visible facet labels when hidden peers change and keeps retained filters current', () => {
    const root = createDiv();
    const colors = Array.from(
      { length: 18 },
      (_, index) => `#${index.toString(16).padStart(6, '0')}`,
    );
    const meanings = Object.fromEntries(colors.map((color) => [color, 'Important']));
    const panel = new AnnotationsPanel(root, { colorMeanings: meanings, onNavigate: vi.fn() });
    const rows = colors.map(
      (color, index) =>
        ({
          annotation: annotation(index, { color }),
          key: `facet-row-${index}`,
          nativeId: `facet-native-${index}`,
          writable: true,
        }) satisfies AnnotationProjectionRow,
    );
    panel.setProjectedAnnotations(rows.slice(0, 17));
    const first = root.querySelector<HTMLButtonElement>('[data-annotation-color="#000000"]');
    expect(first?.getAttribute('aria-label')).toBe('Important, Color 1 of 17, 1 annotation');

    panel.setProjectedAnnotations(rows);

    const current = root.querySelector<HTMLButtonElement>('[data-annotation-color="#000000"]');
    if (current === null) throw new Error('Expected the first visible facet.');
    expect(current.getAttribute('aria-label')).toBe('Important, Color 1 of 18, 1 annotation');
    current.click();
    expect(panel.visibleIds()).toEqual(['annotation-0']);
    const search = root.querySelector<HTMLInputElement>('[data-annotation-color-search]');
    if (search === null) throw new Error('Expected a high-cardinality color search.');
    search.value = 'missing';
    search.dispatchEvent(new Event('input'));
    const selected = root.querySelector<HTMLButtonElement>('[data-annotation-color="#000000"]');
    expect(selected?.getAttribute('aria-pressed')).toBe('true');
    panel.setProjectedAnnotations(
      rows.map((row) => ({ ...row, annotation: { ...row.annotation, author: 'Updated author' } })),
    );
    expect(root.querySelector('[data-annotation-color="#000000"]')).toBe(selected);
    selected?.click();
    expect(root.querySelector('article')?.getAttribute('aria-setsize')).toBe('18');
    expect(root.querySelectorAll('[data-annotation-color]')).toHaveLength(0);
    panel.destroy();
    root.remove();
  });
});

describe('AnnotationsPanel differential projection rendering', () => {
  it('deletes an obsolete first row without detaching retained rows', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const rows = Array.from(
      { length: 60 },
      (_, index) =>
        ({
          annotation: annotation(index),
          key: `retained-row-${index}`,
          nativeId: `retained-native-${index}`,
          writable: true,
        }) satisfies AnnotationProjectionRow,
    );
    panel.setProjectedAnnotations(rows);
    const retained = Array.from(
      root.querySelectorAll<HTMLElement>('.abyss-annotation-card-row'),
    ).slice(1);
    const firstRetained = retained[0];
    if (firstRetained === undefined) throw new Error('Expected retained annotation rows.');
    const observer = new MutationObserver(() => undefined);
    observer.observe(root, { childList: true, subtree: true });

    panel.setProjectedAnnotations(rows.slice(1));

    const removed = observer.takeRecords().flatMap((record) => Array.from(record.removedNodes));
    expect(retained.some((row) => removed.includes(row))).toBe(false);
    expect(
      root.querySelector('.abyss-annotation-card-row[data-annotation-row-id="retained-row-1"]'),
    ).toBe(firstRetained);
    expect(firstRetained.getAttribute('aria-posinset')).toBe('1');
    expect(panel.visibleIds()).toEqual(
      Array.from({ length: retained.length + 1 }, (_, index) => `annotation-${index + 1}`),
    );
    observer.disconnect();
    panel.destroy();
    root.remove();
  });

  it.each([
    {
      name: 'page',
      update: { anchor: annotation(3).anchor },
      selector: '[data-annotation-page]',
      text: 'Page 4',
    },
    { name: 'type', update: { type: 'ink' }, selector: '[data-annotation-meaning]', text: 'Ink' },
    {
      name: 'external type',
      update: { type: 'unsupported', externalType: 'Polygon' },
      selector: '[data-annotation-meaning]',
      text: 'Polygon',
    },
    {
      name: 'quote',
      update: { selectedText: 'Current quote' },
      selector: '[data-annotation-quote]',
      text: 'Current quote',
    },
    {
      name: 'comment',
      update: { comment: 'Current comment' },
      selector: '[data-annotation-comment]',
      text: 'Current comment',
    },
    {
      name: 'empty quote',
      update: { selectedText: '   ' },
      selector: '[data-annotation-quote]',
      text: undefined,
    },
    {
      name: 'empty comment',
      update: { comment: '   ' },
      selector: '[data-annotation-comment]',
      text: undefined,
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly update: Partial<DocumentAnnotation>;
    readonly selector: string;
    readonly text: string | undefined;
  }>)('updates retained card content when its $name changes', ({ update, selector, text }) => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const row = {
      annotation: annotation(0),
      key: 'visual-row',
      nativeId: 'visual-native',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([row]);
    const card = root.querySelector('.abyss-annotation-card');

    panel.setProjectedAnnotations([{ ...row, annotation: { ...row.annotation, ...update } }]);

    expect(root.querySelector('.abyss-annotation-card')).toBe(card);
    expect(card?.querySelector(selector)?.textContent).toBe(text);
    panel.destroy();
    root.remove();
  });

  it('updates retained quote and header colors when annotation color changes', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    const row = {
      annotation: annotation(0),
      key: 'color-row',
      nativeId: 'color-native',
      writable: true,
    } satisfies AnnotationProjectionRow;
    panel.setProjectedAnnotations([row]);

    panel.setProjectedAnnotations([
      { ...row, annotation: { ...row.annotation, color: '#123456' } },
    ]);

    expect(root.querySelector('[data-annotation-color-swatch]')).toBeNull();
    expect(
      root
        .querySelector<HTMLElement>('[data-annotation-quote]')
        ?.style.getPropertyValue('--abyss-annotation-color'),
    ).toBe('#123456');
    panel.destroy();
    root.remove();
  });
});

it('can filter the same IME text again after clearing the annotation filter', () => {
  const host = document.body.createDiv();
  const panel = new AnnotationsPanel(host, { onNavigate: vi.fn() });
  try {
    panel.setAnnotations([annotation(0, { comment: '日本' }), annotation(1, { comment: 'Other' })]);
    const input = host.querySelector<HTMLInputElement>('[data-annotation-search]');
    if (input === null) throw new Error('Missing search field');
    input.dispatchEvent(new Event('compositionstart'));
    input.value = '日本';
    input.dispatchEvent(new Event('compositionend'));
    expect(host.querySelectorAll('.abyss-annotation-card')).toHaveLength(1);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(host.querySelectorAll('.abyss-annotation-card')).toHaveLength(2);
    input.value = '日本';
    input.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
    expect(host.querySelectorAll('.abyss-annotation-card')).toHaveLength(1);
  } finally {
    panel.destroy();
    host.remove();
  }
});

describe('area cards', () => {
  function area(y = 5) {
    return annotation(0, {
      type: 'area',
      selectedText: null,
      comment: '',
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: {
          kind: 'rectangle',
          rectangle: { x: 10, y, width: 120, height: 50 },
        },
      },
    });
  }

  function previewEnvironment() {
    const observers = new Map<Element, (intersects: boolean) => void>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        target?: Element;
        constructor(
          private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        ) {}
        observe(target: Element) {
          this.target = target;
          observers.set(target, (isIntersecting) => {
            this.callback([{ isIntersecting }]);
          });
        }
        disconnect() {
          if (this.target !== undefined) observers.delete(this.target);
        }
      },
    );
    const createObjectURL = vi.fn(() => 'blob:test');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    function show(intersects = true) {
      const notify = [...observers.values()][0];
      if (notify === undefined) throw new Error('Missing thumbnail observer');
      notify(intersects);
    }
    return { observers, show, createObjectURL, revokeObjectURL };
  }

  it('names area, shape, strikethrough and sticky note cards', () => {
    const root = createDiv();
    const panel = new AnnotationsPanel(root, { onNavigate: vi.fn() });
    Object.defineProperty(annotationScrollHost(root), 'clientHeight', { value: 600 });
    const types = ['area', 'rectangle', 'ellipse', 'arrow', 'strikeout', 'text-note'] as const;
    panel.setAnnotations(
      types.map((type, index) => annotation(index, { type, selectedText: null })),
    );
    expect(
      Array.from(root.querySelectorAll('[data-annotation-meaning]')).map(
        (node) => node.textContent,
      ),
    ).toEqual(['Area', 'Rectangle', 'Ellipse', 'Arrow', 'Strikethrough', 'Sticky Note']);
    panel.destroy();
  });

  it('offers image actions alongside copy link and rechecks the row and saved identity', () => {
    const root = createDiv();
    const choices = cardMenuChoices();
    const onAreaImage = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      onCopy: vi.fn(),
      onAreaImage,
      canCopyText: true,
    });
    const saved = { key: 'row', nativeId: '12R', writable: true, annotation: area() };
    panel.setProjectedAnnotations([saved]);
    const button = root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit');
    button?.click();
    expect(choices.has('Copy link')).toBe(true);
    choices.get('Copy image')?.();
    choices.get('Save as PNG')?.();
    choices.get('Insert into note')?.();
    expect(onAreaImage.mock.calls).toEqual([
      [saved.annotation, 'copy'],
      [saved.annotation, 'save'],
      [saved.annotation, 'insert'],
    ]);
    panel.setProjectedAnnotations([{ ...saved, runtimeId: '12R' }]);
    choices.get('Insert into note')?.();
    expect(onAreaImage).toHaveBeenCalledTimes(3);
    choices.clear();
    root
      .querySelector<HTMLButtonElement>('.abyss-annotation-card')
      ?.dispatchEvent(new MouseEvent('contextmenu'));
    expect(choices.has('Insert into note')).toBe(false);
    expect(choices.has('Save as PNG')).toBe(true);
    panel.setProjectedAnnotations([{ ...saved, annotation: annotation(0) }]);
    choices.get('Copy image')?.();
    expect(onAreaImage).toHaveBeenCalledTimes(3);
    panel.destroy();
  });

  it('requires explicit copy permission for image exports and previews', () => {
    const root = createDiv();
    const choices = cardMenuChoices();
    const { observers } = previewEnvironment();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      onCopy: vi.fn(),
      onAreaImage: vi.fn(),
      renderAreaThumbnail: vi.fn(),
    });
    panel.setAnnotations([area()]);
    root.querySelector<HTMLButtonElement>('.abyss-annotation-card-edit')?.click();
    expect(choices.has('Copy link')).toBe(true);
    expect(choices.has('Copy image')).toBe(false);
    expect(choices.has('Save as PNG')).toBe(false);
    expect(choices.has('Insert into note')).toBe(false);
    expect(observers.size).toBe(0);
    panel.destroy();
  });

  it('renders only visible crops, reuses them on comment edits, and revokes URLs on resize and removal', async () => {
    const root = createDiv();
    const { observers, show, revokeObjectURL } = previewEnvironment();
    const renderAreaThumbnail = vi.fn(async () => new Blob(['image']));
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      canCopyText: true,
      renderAreaThumbnail,
    });
    const row = { key: 'row', nativeId: '12R', writable: true, annotation: area() };
    panel.setProjectedAnnotations([row]);
    show(false);
    expect(renderAreaThumbnail).not.toHaveBeenCalled();
    show();
    await vi.waitFor(() => {
      expect(root.querySelector('img')?.src).toBe('blob:test');
    });
    expect(renderAreaThumbnail).toHaveBeenCalledWith(row.annotation);
    const preview = root.querySelector('img');
    panel.setProjectedAnnotations([
      { ...row, annotation: area() },
      { key: 'other', nativeId: '13R', annotation: annotation(1), writable: true },
    ]);
    expect(root.querySelector('img')).toBe(preview);
    panel.setProjectedAnnotations([{ ...row, annotation: { ...row.annotation, comment: 'Note' } }]);
    expect(root.querySelector('img')).toBe(preview);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    const resized = { ...row, annotation: area(33) };
    panel.setProjectedAnnotations([resized]);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test');
    show();
    await vi.waitFor(() => {
      expect(root.querySelector('img')?.src).toBe('blob:test');
    });
    expect(renderAreaThumbnail).toHaveBeenLastCalledWith(resized.annotation);
    panel.setProjectedAnnotations([]);
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    panel.setAnnotations([area()]);
    panel.destroy();
    expect(observers.size).toBe(0);
  });

  it('limits concurrent previews per panel and drops hidden or disposed work after a failure', async () => {
    const { observers, createObjectURL } = previewEnvironment();
    const finish: Array<(blob: Blob) => void> = [];
    const renderAreaThumbnail = vi
      .fn(
        () =>
          new Promise<Blob>((resolve) => {
            finish.push(resolve);
          }),
      )
      .mockRejectedValueOnce(new Error('Broken page'));
    const options = { onNavigate: vi.fn(), canCopyText: true, renderAreaThumbnail };
    const panel = new AnnotationsPanel(createDiv(), options);
    const other = new AnnotationsPanel(createDiv(), options);
    const rows = Array.from({ length: 5 }, (_, i) => ({
      key: String(i),
      nativeId: String(i),
      writable: true,
      annotation: area(i),
    }));
    try {
      panel.setProjectedAnnotations(rows);
      const signals = [...observers.values()];
      expect(signals).toHaveLength(5);
      for (const notify of signals) notify(true);
      expect(renderAreaThumbnail).toHaveBeenCalledTimes(2);
      signals[2]?.(false);
      other.setProjectedAnnotations(rows.slice(0, 1));
      for (const notify of observers.values()) {
        if (!signals.includes(notify)) notify(true);
      }
      expect(renderAreaThumbnail).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => {
        expect(renderAreaThumbnail).toHaveBeenNthCalledWith(4, rows[3]?.annotation);
      });
      panel.setProjectedAnnotations([]);
      other.destroy();
      expect(observers.size).toBe(0);
      for (const resolve of finish) resolve(new Blob(['late']));
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      expect(renderAreaThumbnail).toHaveBeenCalledTimes(4);
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      panel.destroy();
      other.destroy();
    }
  });

  it('discards an undecodable preview without losing the area card or revoking its URL twice', async () => {
    const root = createDiv();
    const { show, revokeObjectURL } = previewEnvironment();
    const panel = new AnnotationsPanel(root, {
      onNavigate: vi.fn(),
      canCopyText: true,
      renderAreaThumbnail: async () => new Blob(['invalid']),
    });
    panel.setAnnotations([area()]);
    show();
    await vi.waitFor(() => {
      expect(root.querySelector('img')?.src).toBe('blob:test');
    });
    root.querySelector('img')?.dispatchEvent(new Event('error'));
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[data-annotation-meaning]')?.textContent).toBe('Area');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test');
    panel.destroy();
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('ignores late renders and keeps cards usable if the renderer fails', async () => {
    const root = createDiv();
    const { show, createObjectURL } = previewEnvironment();
    const renderAreaThumbnail = vi
      .fn(async () => new Blob(['image']))
      .mockRejectedValueOnce(new Error('Broken page'));
    const onNavigate = vi.fn();
    const panel = new AnnotationsPanel(root, {
      onNavigate,
      canCopyText: true,
      renderAreaThumbnail,
    });
    panel.setAnnotations([area()]);
    show();
    await vi.waitFor(() => {
      expect(root.querySelector('img')).toBeNull();
    });
    root.querySelector<HTMLButtonElement>('.abyss-annotation-card')?.click();
    expect(onNavigate).toHaveBeenCalledOnce();
    panel.setAnnotations([area()]);
    show();
    panel.destroy();
    await Promise.resolve();
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
