import { createAgent } from '@ui-sdk/core/agent';
import { checkPattern } from '@ui-sdk/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
