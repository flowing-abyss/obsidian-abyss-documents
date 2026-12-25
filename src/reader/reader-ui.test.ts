import { createAgent } from '@ui-sdk/core/agent';
import { checkPattern } from '@ui-sdk/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureMenuItems } from '../../tests/mocks/capture-menu-items.js';
import { ReaderShell } from './reader-shell.js';

const agent = createAgent({
  allow: (step) =>
    step.component === 'reader-buttons' && step.action === 'focus' && step.args.length === 0,
});
describe('reader UI SDK contracts', () => {
  let shell: ReaderShell;
  let host: HTMLElement;
  beforeEach(() => {
    host = document.body.createDiv();
    shell = new ReaderShell(host);
    shell.configureAnnotationToolbar(
      [{ color: '#123456', name: 'Ocean', meaning: 'Verify' }],
      null,
    );
    shell.toolbar.setPageCount(3);
    shell.toolbar.setCurrentPage(1);
  });
  afterEach(() => {
    shell.destroy();
    host.remove();
  });
  it('has a single keyboard stop, lands on an enabled neighbour at a page boundary and skips hidden controls', async () => {
    const root = shell.toolbar.root;
    await checkPattern(root, 'toolbar');
    const next = root.querySelector<HTMLButtonElement>('[data-control="next-page"]');
    next?.focus();
    shell.toolbar.setCurrentPage(2);
    expect(root.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(next);
    shell.configureSurface({ ...shell.features, zoom: false, annotationTools: false }, undefined);
    shell.toolbar.sidebarButton.focus();
    shell.toolbar.sidebarButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(document.activeElement?.getAttribute('data-control')).toBe('previous-page');
    expect(root.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  });

  it('binds only the chosen tools, with a single keyboard stop after a preference refresh', async () => {
    const root = shell.toolbar.root;
    const toolbar = shell.configureAnnotationToolbar([], null, false, ['arrow', 'underline']);
    await checkPattern(root, 'toolbar');
    expect(
      Array.from(root.querySelectorAll('[data-annotation-tool]'), (button) =>
        button.getAttribute('data-annotation-tool'),
      ),
    ).toEqual(['select', 'arrow', 'underline']);
    expect(root.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    expect(toolbar.hasTool('arrow')).toBe(true);
    expect(toolbar.hasTool('highlight')).toBe(false);
    expect(
      agent
        .snapshot()
        .filter((entry) => entry.offPage !== true && entry.label === 'Document controls'),
    ).toHaveLength(1);
    const select = root.querySelector<HTMLButtonElement>('[data-annotation-tool=select]');
    select?.focus();
    select?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(document.activeElement?.getAttribute('data-annotation-tool')).toBe('arrow');
    shell.configureAnnotationToolbar([], null, false, []);
    expect(root.querySelectorAll('[data-annotation-tool]')).toHaveLength(1);
    expect(root.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  });

  it('lists only collapsed, enabled tools when Highlight is hidden', () => {
    const entries = captureMenuItems();
    const root = shell.toolbar.root;
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 44));
    shell.configureAnnotationToolbar([], null, false, ['arrow', 'underline']);
    root.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    expect(
      entries
        .filter((entry) => entry.section === 'abyss-documents-tools' && !entry.disabled)
        .map((entry) => entry.title),
    ).toEqual(['Underline']);
  });

  it('offers tools collapsed by the layout even on a wide pane', () => {
    const entries = captureMenuItems();
    const root = shell.toolbar.root;
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 810, 44));
    const toolbar = shell.configureAnnotationToolbar([], null, false, [
      'arrow',
      'underline',
      'text-note',
      'highlight',
      'ink',
      'area',
      'ellipse',
      'rectangle',
    ]);
    toolbar.setTool('arrow');
    toolbar.root.setCssProps({ '--abyss-inactive-tool-display': 'none' });
    root.querySelector<HTMLButtonElement>('[data-control=overflow]')?.click();
    expect(
      entries
        .filter((entry) => entry.section === 'abyss-documents-tools' && !entry.disabled)
        .map((entry) => entry.title),
    ).toEqual([
      'Underline',
      'Sticky Note',
      'Sticky Highlight',
      'Ink',
      'Area',
      'Ellipse',
      'Rectangle',
    ]);
  });

  it('keeps native caret arrows while a page number is being edited', () => {
    shell.toolbar.setPageCount(300);
    shell.toolbar.setCurrentPage(2);
    const field = shell.toolbar.root.querySelector<HTMLInputElement>('[data-control="page-field"]');
    if (field === null) throw new Error('Missing page field');
    field.focus();
    field.value = '123';
    field.dispatchEvent(new Event('input'));
    const arrow = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      bubbles: true,
      cancelable: true,
    });
    field.dispatchEvent(arrow);
    expect(document.activeElement).toBe(field);
    expect(arrow.defaultPrevented).toBe(false);
    expect(field.value).toBe('123');
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(document.activeElement?.getAttribute('data-control')).toBe('previous-page');
  });

  it('moves the tab stop when a compact annotation tool becomes hidden', () => {
    const root = shell.toolbar.root;
    const quick = root.querySelector<HTMLButtonElement>('[data-annotation-tool="highlight"]');
    if (quick === null) throw new Error('Highlight control missing');
    quick.focus();
    expect(quick.tabIndex).toBe(0);
    quick.hidden = true;
    shell.annotationToolbar?.setTool('ink');
    expect(quick.tabIndex).toBe(-1);
    expect(root.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  });

  it('names each mounted SDK group and allows focus without invoking an action', async () => {
    const sidebar = shell.openSidebar('outline', {
      onClose: vi.fn(),
      onOutlineNavigate: vi.fn(),
      onSearchNavigate: vi.fn(),
      onSearchQuery: vi.fn(),
      onTabChange: vi.fn(),
    });
    const clicks = vi.fn();
    shell.root.addEventListener('click', clicks);
    const entries = agent.snapshot().filter((entry) => entry.offPage !== true);
    expect(entries.map((entry) => entry.label ?? '').sort((a, b) => a.localeCompare(b))).toEqual([
      'Document controls',
      'Document sidebar',
    ]);
    for (const entry of entries) {
      expect(entry.actions).toEqual(['focus']);
      expect((await agent.act({ steps: [{ ref: entry.ref, action: 'focus', args: [] }] })).ok).toBe(
        true,
      );
      expect(document.activeElement?.closest(`[aria-label="${entry.label ?? ''}"]`)).toBeTruthy();
      expect((await agent.act({ steps: [{ ref: entry.ref, action: 'press', args: [] }] })).ok).toBe(
        false,
      );
    }
    expect(clicks).not.toHaveBeenCalled();
    await checkPattern(sidebar.root, 'tabs');
    shell.destroy();
    expect(agent.snapshot().filter((entry) => entry.offPage !== true)).toHaveLength(0);
  });
});

it('excludes disabled and unavailable tool groups during keyboard navigation', async () => {
  const host = document.body.createDiv();
  const shell = new ReaderShell(host);
  try {
    shell.configureAnnotationToolbar([], 'Read only');
    const root = shell.toolbar.root;
    const controls = root.querySelectorAll('button:disabled');
    expect(controls.length).toBeGreaterThan(0);
    shell.toolbar.sidebarButton.focus();
    shell.toolbar.sidebarButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
    expect(document.activeElement?.getAttribute('data-control')).toBe('overflow');
    expect(Array.from(controls).every((button) => button.getAttribute('tabindex') === '-1')).toBe(
      true,
    );
    shell.configureSurface(
      {
        ...shell.features,
        pages: false,
        tabs: [],
        annotationTools: false,
        zoom: false,
        appearance: false,
        layout: false,
        exportAnnotations: false,
        writable: false,
      },
      undefined,
    );
    const group = agent
      .snapshot()
      .find((entry) => entry.label === 'Document controls' && entry.offPage !== true);
    if (group !== undefined)
      expect((await agent.act({ steps: [{ ref: group.ref, action: 'focus', args: [] }] })).ok).toBe(
        false,
      );
  } finally {
    shell.destroy();
    host.remove();
  }
});
