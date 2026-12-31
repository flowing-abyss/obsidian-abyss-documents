import { $, $$, browser, expect } from '@wdio/globals';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { Key } from 'webdriverio';
import { chooseCardAction } from './annotation-menu.js';
import { waitForAnimationFrames } from './annotation-performance-oracle.js';
import {
  captureAnnotationSaveBaseline,
  isVerifiedAnnotationSaveSettled,
  readAnnotationSaveLifecycleSnapshot,
  type AnnotationSaveBaseline,
} from './annotation-save-oracle.js';
import { waitForPdfPageReady } from './pdf-ready.js';
import { chooseReaderMenuItem } from './reader-menu.js';
import { checkVirtualSearch } from './virtual-search.js';

const pluginId = 'abyss-documents';

interface AnnotationLoadTestFault {
  readonly cacheRead?: 'fail';
  readonly extractionDelayMs?: number;
  readonly extractionFailure?: boolean;
}

interface AnnotationLoadTestSnapshot {
  readonly cacheReadFaults: number;
  readonly extractionFaults: number;
  readonly loadsFailed: number;
  readonly loadsSettled: number;
  readonly loadsStarted: number;
}

async function setAnnotationLoadTestFault(fault: AnnotationLoadTestFault | null): Promise<void> {
  await browser.executeObsidian(({ app }, nextFault) => {
    const view = app.workspace.getMostRecentLeaf()?.view;
    if (
      view === undefined ||
      !('setAnnotationLoadTestFault' in view) ||
      typeof view.setAnnotationLoadTestFault !== 'function'
    )
      throw new Error('Typed annotation-load test fault boundary is unavailable.');
    (view.setAnnotationLoadTestFault as (value: AnnotationLoadTestFault | null) => void)(nextFault);
  }, fault);
}

async function readAnnotationLoadTestSnapshot(): Promise<AnnotationLoadTestSnapshot> {
  return browser.executeObsidian(({ app }) => {
    const leaf = app.workspace.getMostRecentLeaf();
    if (leaf === null) throw new Error('Active reader leaf is unavailable.');
    const view = leaf.view as unknown as {
      annotationLoadTestSnapshot?: () => AnnotationLoadTestSnapshot;
    };
    const snapshot = view.annotationLoadTestSnapshot?.();
    if (snapshot === undefined)
      throw new Error('Typed annotation-load test telemetry is unavailable.');
    return snapshot;
  });
}
const nativeEditorSelector =
  '.workspace-leaf.mod-active .abyss-documents [data-annotation-editor-popover]:not([hidden])';
const activeReaderLeafSelector = '.workspace-leaf.mod-active';

function activeReaderDescendant(selector: string): string {
  return `${activeReaderLeafSelector} ${selector}`;
}

async function openSidebarAfterAnnotationLink(): Promise<void> {
  await $(activeReaderDescendant('.page [data-abyss-annotation-selected]')).waitForExist({
    timeout: 10_000,
  });
  await expect($(activeReaderDescendant('[data-region="sidebar"]'))).not.toBeDisplayed();
  await $(activeReaderDescendant('[data-control="sidebar"]')).click();
  await $(activeReaderDescendant('[data-tab="annotations"]')).click();
}

async function openPdf(path: string): Promise<void> {
  const openState = await browser.executeObsidian(
    async ({ app }, input) => {
      await app.workspace.openLinkText(input.documentPath, '', false);
      const activeLeaf = app.workspace.getMostRecentLeaf();
      return {
        activeFile: app.workspace.getActiveFile()?.path ?? null,
        activeView: activeLeaf?.getViewState() ?? null,
        customLeaves: app.workspace
          .getLeavesOfType('abyss-document-view')
          .map((leaf) => leaf.getViewState()),
        enabled: app.plugins.enabledPlugins.has(input.pluginId),
        fileExists: app.vault.getAbstractFileByPath(input.documentPath) !== null,
        manifestVersion: app.plugins.manifests[input.pluginId]?.version ?? null,
        pdfLeaves: app.workspace.getLeavesOfType('pdf').map((leaf) => leaf.getViewState()),
      };
    },
    { documentPath: path, pluginId },
  );
  try {
    await $('[data-abyss-document]').waitForDisplayed({ timeout: 15_000 });
  } catch (error) {
    const diagnostics = await browser.execute(() => {
      const root = document.querySelector<HTMLElement>('[data-abyss-document]');
      return {
        performance: (
          window as Window & {
            __abyssDocumentsPerformance?: {
              marks: Array<{ name: string; startTime: number }>;
            };
          }
        ).__abyssDocumentsPerformance,
        root:
          root === null
            ? null
            : {
                connected: root.isConnected,
                display: getComputedStyle(root).display,
                height: root.getBoundingClientRect().height,
                visibility: getComputedStyle(root).visibility,
                width: root.getBoundingClientRect().width,
              },
      };
    });
    throw new Error(
      `PDF reader did not display: ${JSON.stringify({ diagnostics, openState })}; ${String(error)}`,
    );
  }
}

async function closeReaderLeaves(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    for (const leaf of app.workspace.getLeavesOfType('abyss-document-view')) {
      const controller = (leaf.view as unknown as { controller?: { close(): Promise<void> } })
        .controller;
      await controller?.close();
    }
    app.workspace.detachLeavesOfType('abyss-document-view');
    const metrics = (
      window as Window & {
        __abyssDocumentsPerformance?: {
          activeAnnotationOperations: { serializations: number; writes: number };
        };
      }
    ).__abyssDocumentsPerformance;
    if (
      app.workspace.getLeavesOfType('abyss-document-view').length !== 0 ||
      metrics?.activeAnnotationOperations.serializations !== 0 ||
      metrics.activeAnnotationOperations.writes !== 0
    )
      throw new Error('Reader teardown did not settle.');
  });
}

async function chooseMoreOption(label: string): Promise<void> {
  await $('[data-control="overflow"]').click();
  await chooseReaderMenuItem(label);
}

async function inputValue(selector: string, value: string): Promise<void> {
  await browser.execute(
    (inputSelector, nextValue) => {
      const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(inputSelector);
      if (input === null) throw new Error(`Input unavailable: ${inputSelector}`);
      input.value = nextValue;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    },
    selector,
    value,
  );
}

async function activateLeaf(id: string): Promise<void> {
  await browser.executeObsidian(({ app }, leafId) => {
    const leaf = app.workspace.getLeafById(leafId);
    if (leaf === null) throw new Error(`Reader leaf unavailable: ${leafId}`);
    app.workspace.setActiveLeaf(leaf, { focus: true });
  }, id);
}

async function waitForFirstPage(): Promise<void> {
  try {
    await $(
      '.workspace-leaf.mod-active [data-page-number="1"] .canvasWrapper > canvas:not(.detailView)',
    ).waitForExist({
      timeout: 15_000,
    });
    await waitForPdfPageReady();
  } catch (error) {
    const diagnostics = await browser
      .execute(() => ({
        errorBoundary:
          document.querySelector<HTMLElement>('[data-reader-error]')?.innerText ?? null,
        pages: document.querySelectorAll('[data-page-number]').length,
        performance: (
          window as Window & {
            __abyssDocumentsPerformance?: unknown;
          }
        ).__abyssDocumentsPerformance,
        readerText: document.querySelector<HTMLElement>('[data-abyss-document]')?.innerText ?? null,
        viewer: document.querySelector('.pdfViewer') !== null,
      }))
      .catch((diagnosticError: unknown) => ({ diagnosticFailure: String(diagnosticError) }));
    throw new Error(
      `First PDF page did not become usable: ${JSON.stringify(diagnostics)}; ${String(error)}`,
    );
  }
}

async function waitForNativeHighlightReadiness(): Promise<void> {
  await waitForPdfPageReady();
  await browser.waitUntil(
    async () =>
      browser.executeObsidian(({ app }) => {
        const leaf = app.workspace.getMostRecentLeaf();
        const view = leaf?.view as unknown as
          | {
              containerEl?: HTMLElement;
              controller?: {
                viewport?: {
                  annotationEditorInstance?: {
                    manager?: {
                      getLayer?(pageIndex: number):
                        | {
                            hasTextLayer?(layer: HTMLElement): boolean;
                          }
                        | undefined;
                    };
                  };
                };
              };
            }
          | undefined;
        const root = view?.containerEl?.querySelector<HTMLElement>('[data-abyss-document]');
        const textLayer = root?.querySelector<HTMLElement>('[data-page-number="1"] .textLayer');
        const pageLayer =
          view?.controller?.viewport?.annotationEditorInstance?.manager?.getLayer?.(0);
        return (
          textLayer instanceof HTMLElement &&
          root?.querySelectorAll('[data-page-number="1"] .textLayer span')[1] !== undefined &&
          pageLayer?.hasTextLayer?.(textLayer) === true
        );
      }),
    {
      timeout: 10_000,
      timeoutMsg: 'PDF.js annotation editor did not bind to the selectable page text.',
    },
  );
}

async function dragFixtureText(scope = '.workspace-leaf.mod-active'): Promise<void> {
  await waitForNativeHighlightReadiness();
  const points = await browser.execute(async (activeScope) => {
    const text = document.querySelectorAll<HTMLElement>(
      `${activeScope} [data-page-number="1"] .textLayer span`,
    )[1];
    if (text === undefined) throw new Error('Expected selectable text on fixture page 1.');
    const scrollHost = text.closest<HTMLElement>('.pdfViewerContainer');
    if (scrollHost === null) throw new Error('Expected the PDF viewer scroll host.');
    const before = text.getBoundingClientRect();
    scrollHost.scrollTop += before.top - window.innerHeight / 2;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
    const bounds = text.getBoundingClientRect();
    return {
      end: {
        x: Math.round(bounds.left + bounds.width * 0.8),
        y: Math.round(bounds.top + bounds.height / 2),
      },
      start: {
        x: Math.round(bounds.left + bounds.width * 0.2),
        y: Math.round(bounds.top + bounds.height / 2),
      },
    };
  }, scope);
  try {
    await browser.performActions([
      {
        type: 'pointer',
        id: 'reader-highlight-selection',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', duration: 0, origin: 'viewport', ...points.start },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerMove', duration: 400, origin: 'viewport', ...points.end },
          { type: 'pause', duration: 150 },
        ],
      },
    ]);
    // Native Highlight creation may clear the DOM range on pointerup.
    const held = await browser.execute(
      ({ point, scope: activeScope }) => {
        const target = document.elementFromPoint(point.x, point.y);
        const text =
          target?.closest<HTMLElement>('.textLayer span') ??
          document.querySelectorAll<HTMLElement>(
            `${activeScope} [data-page-number="1"] .textLayer span`,
          )[1];
        const style = text === undefined ? null : getComputedStyle(text);
        const targetStyle = target === null ? null : getComputedStyle(target);
        return {
          selectedText: window.getSelection()?.toString().trim() ?? '',
          target: target?.outerHTML.slice(0, 350),
          focus: document.hasFocus(),
          targetStyle: {
            zIndex: targetStyle?.zIndex,
            position: targetStyle?.position,
            inset: targetStyle?.inset,
            userSelect: targetStyle?.userSelect,
          },
          text:
            text === undefined
              ? null
              : {
                  bounds: {
                    width: text.getBoundingClientRect().width,
                    height: text.getBoundingClientRect().height,
                    left: text.getBoundingClientRect().left,
                    top: text.getBoundingClientRect().top,
                  },
                  text: text.textContent,
                  fontSize: style?.fontSize,
                  userSelect: style?.userSelect,
                  transform: style?.transform,
                  zIndex: style?.zIndex,
                  leaf: text.closest('.workspace-leaf')?.className,
                },
          isMobile: document.body.classList.contains('is-mobile'),
          width: innerWidth,
          height: innerHeight,
        };
      },
      { point: points.start, scope },
    );
    if (held.selectedText.length === 0)
      throw new Error(
        `Trusted PDF text drag selected nothing: ${JSON.stringify({ held, points })}`,
      );
    await browser.performActions([
      {
        type: 'pointer',
        id: 'reader-highlight-selection',
        parameters: { pointerType: 'mouse' },
        actions: [{ type: 'pointerUp', button: 0 }],
      },
    ]);
  } finally {
    await browser.releaseActions();
  }
}

async function resetWorkingPdf(sourcePath: string, targetPath: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, input) => {
      const bytes = await app.vault.adapter.readBinary(input.sourcePath);
      const existing = app.vault.getAbstractFileByPath(input.targetPath);
      if (existing !== null) {
        await app.fileManager.trashFile(existing);
      }
      await app.vault.createBinary(input.targetPath, bytes);
    },
    { sourcePath, targetPath },
  );
}

// Navigation persists in the PDF, so each independent scenario starts
// with its own copy of the pristine shared fixture.
async function openNavigationCopy(name: string): Promise<void> {
  const working = `Documents/reader-navigation-${name}.pdf`;
  await resetWorkingPdf(`Documents/${name}.pdf`, working);
  await openPdf(working);
}

async function waitForAnnotationSave(
  baseline: AnnotationSaveBaseline,
  leafId?: string,
): Promise<void> {
  try {
    await browser.waitUntil(
      async () =>
        isVerifiedAnnotationSaveSettled(
          await readAnnotationSaveLifecycleSnapshot(leafId),
          baseline,
        ),
      { timeout: 15_000 },
    );
  } catch (cause) {
    const diagnostics = await readAnnotationSaveLifecycleSnapshot(leafId).catch(() => null);
    throw new Error(
      `Expected at least ${baseline.minimumSaves} completed annotation save(s): ${JSON.stringify(diagnostics)}; ${String(cause)}`,
    );
  }
}

async function waitForTargetPageCanvas(target: string): Promise<void> {
  try {
    await browser.waitUntil(
      async () =>
        browser.execute(
          (pageNumber, readerLeafSelector) => {
            const leaf = document.querySelector<HTMLElement>(readerLeafSelector);
            const page = leaf?.querySelector<HTMLElement>(`[data-page-number="${pageNumber}"]`);
            const canvas = page?.querySelector<HTMLCanvasElement>('canvas');
            const bounds = canvas?.getBoundingClientRect();
            return (
              leaf?.querySelector<HTMLInputElement>('[data-control="page-field"]')?.value ===
                pageNumber &&
              canvas instanceof HTMLCanvasElement &&
              canvas.isConnected &&
              canvas.width > 0 &&
              canvas.height > 0 &&
              canvas.dataset['abyssPageRendered'] === 'true' &&
              (bounds?.width ?? 0) > 0 &&
              (bounds?.height ?? 0) > 0
            );
          },
          target,
          activeReaderLeafSelector,
        ),
      {
        timeout: 20_000,
        timeoutMsg: `Target page ${target} did not become rendered and usable.`,
      },
    );
  } catch (cause) {
    const diagnostics = await browser.execute(
      (pageNumber, readerLeafSelector) => {
        const leaf = document.querySelector<HTMLElement>(readerLeafSelector);
        return {
          activePage:
            leaf?.querySelector<HTMLInputElement>('[data-control="page-field"]')?.value ?? null,
          canvases: Array.from(
            leaf?.querySelectorAll<HTMLCanvasElement>('[data-page-number] canvas') ?? [],
          ).map((canvas) => ({
            connected: canvas.isConnected,
            intrinsicSize: [canvas.width, canvas.height],
            page: canvas.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber'] ?? null,
            rendered: canvas.dataset['abyssPageRendered'] === 'true',
            size: [canvas.getBoundingClientRect().width, canvas.getBoundingClientRect().height],
          })),
          target: pageNumber,
        };
      },
      target,
      activeReaderLeafSelector,
    );
    throw new Error(
      `Target page render diagnostic=${JSON.stringify(diagnostics)}; ${String(cause)}`,
    );
  }
}

async function activatePersistedHighlightForComment(): Promise<void> {
  await waitForPdfPageReady();
  const persistedHighlight = activeReaderDescendant(
    '.annotationLayer .highlightAnnotation[data-annotation-id]',
  );
  await $(persistedHighlight).waitForClickable({ timeout: 15_000 });
  await $(persistedHighlight).click({ button: 'right' });
  try {
    await browser.waitUntil(
      async () =>
        browser.execute((readerLeafSelector) => {
          const leaf = document.querySelector<HTMLElement>(readerLeafSelector);
          const selected = leaf?.querySelector<HTMLElement>('.highlightEditor.selectedEditor');
          const comment = leaf?.querySelector<HTMLTextAreaElement>(
            '[data-annotation-editor-popover]:not([hidden]) textarea[aria-label="Comment"]',
          );
          return selected !== null && selected !== undefined && comment?.disabled === false;
        }, activeReaderLeafSelector),
      {
        timeout: 20_000,
        timeoutMsg:
          'Persisted Highlight context activation did not expose an editable Comment field.',
      },
    );
  } catch (cause) {
    const diagnostics = await browser.execute((readerLeafSelector) => {
      const leaf = document.querySelector<HTMLElement>(readerLeafSelector);
      return {
        comment:
          leaf?.querySelector<HTMLTextAreaElement>(
            '[data-annotation-editor-popover] textarea[aria-label="Comment"]',
          )?.outerHTML ?? null,
        popover:
          leaf?.querySelector<HTMLElement>('[data-annotation-editor-popover]')?.outerHTML ?? null,
        selectedEditors: Array.from(
          leaf?.querySelectorAll<HTMLElement>('.annotationEditorLayer .selectedEditor') ?? [],
          (editor) => editor.className,
        ),
      };
    }, activeReaderLeafSelector);
    throw new Error(
      `Persisted Highlight context activation diagnostic=${JSON.stringify(diagnostics)}; ${String(cause)}`,
    );
  }
}

async function vaultFileSha256(path: string): Promise<string> {
  return browser.executeObsidian(async ({ app }, filePath) => {
    const bytes = await app.vault.adapter.readBinary(filePath);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }, path);
}

async function createFreeText(text: string): Promise<void> {
  await $('[data-annotation-tool="freetext"]').click();
  await expect($('[data-annotation-tool="freetext"]')).toHaveAttribute('aria-pressed', 'true');
  const layer = $('[data-page-number="1"] .annotationEditorLayer');
  await layer.waitForDisplayed({ timeout: 5_000 });
  await browser.execute(() => {
    const editorLayer = document.querySelector<HTMLElement>(
      '[data-page-number="1"] .annotationEditorLayer',
    );
    if (editorLayer === null) throw new Error('FreeText editor layer unavailable.');
    editorLayer.focus();
  });
  await browser.keys(Key.Enter);
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => document.querySelector('.freeTextEditor [contenteditable="true"]') !== null,
      ),
    { timeout: 5_000, timeoutMsg: 'FreeText content editor did not become available.' },
  );
  const input = $('.freeTextEditor [contenteditable="true"]');
  await input.click();
  await browser.keys(text);
  await expect(input).toHaveText(text);
  await browser.keys(Key.Escape);
  await expect(input).toHaveAttribute('contenteditable', 'false');
  await $('[data-annotation-tool="freetext"]').click();
  await expect($('[data-annotation-tool="freetext"]')).toHaveAttribute('aria-pressed', 'false');
}

async function createInk(): Promise<void> {
  await $('[data-annotation-tool="ink"]').click();
  await expect($('[data-annotation-tool="ink"]')).toHaveAttribute('aria-pressed', 'true');
  await drawInk('[data-page-number="1"] .annotationEditorLayer');
  await $('[data-annotation-tool="ink"]').click();
  await expect($('[data-annotation-tool="ink"]')).toHaveAttribute('aria-pressed', 'false');
  await $('.inkEditor').waitForExist({ timeout: 5_000 });
}

async function drawInk(selector: string, offset = 0): Promise<void> {
  await $(selector).waitForDisplayed({ timeout: 5_000 });
  const points = await browser.execute(
    (layerSelector, dy) => {
      const layer = document.querySelector<HTMLElement>(layerSelector);
      if (layer === null) throw new Error(`Ink editor layer unavailable: ${layerSelector}`);
      const bounds = layer.getBoundingClientRect();
      return [
        { x: Math.round(bounds.left + bounds.width * 0.3), y: Math.round(bounds.top + dy + 30) },
        { x: Math.round(bounds.left + bounds.width * 0.45), y: Math.round(bounds.top + dy + 60) },
        { x: Math.round(bounds.left + bounds.width * 0.6), y: Math.round(bounds.top + dy + 35) },
      ];
    },
    selector,
    offset,
  );
  const [start, middle, end] = points;
  if (start === undefined || middle === undefined || end === undefined)
    throw new Error('Ink gesture points unavailable.');
  await browser
    .action('pointer')
    .move({ origin: 'viewport', ...start })
    .down()
    .move({ duration: 120, origin: 'viewport', ...middle })
    .move({ duration: 120, origin: 'viewport', ...end })
    .up()
    .perform();
}

async function inspectPassiveImportedAnnotation(
  selector: string,
  comment: string,
): Promise<{
  readonly commentFields: number;
  readonly editableControls: number;
  readonly nativeEditors: number;
  readonly popoverHeight: number;
  readonly readOnlyMetadata: boolean;
  readonly selectedEditors: number;
}> {
  const annotation = $(selector);
  await annotation.waitForDisplayed({ timeout: 5_000 });
  await browser
    .action('pointer')
    .move({ origin: annotation })
    .down({ button: 2 })
    .up({ button: 2 })
    .perform();
  await expect($(`${nativeEditorSelector} [data-field="comment"]`)).toHaveText(
    expect.stringContaining(comment),
  );
  const width = await $(nativeEditorSelector).getSize('width');
  expect(width).toBeGreaterThanOrEqual(240);
  expect(width).toBeLessThanOrEqual(304);
  return browser.execute((annotationSelector) => {
    if (document.querySelector<HTMLElement>(annotationSelector) === null)
      throw new Error(`Imported annotation unavailable: ${annotationSelector}`);
    const popover = document.querySelector<HTMLElement>(
      '[data-annotation-editor-popover]:not([hidden])',
    );
    const readOnly = popover?.querySelector<HTMLElement>(
      '.abyss-annotation-editor-readonly-metadata',
    );
    return {
      commentFields: Array.from(
        popover?.querySelectorAll<HTMLElement>(
          ':is(textarea, input, [contenteditable="true"])[aria-label="Comment"]',
        ) ?? [],
      ).filter((element) => element.offsetParent !== null).length,
      editableControls: Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-annotation-editor-popover]:not([hidden]) :is([data-editor-color], [data-action="delete-annotation"])',
        ),
      ).filter((element) => element.offsetParent !== null).length,
      nativeEditors: document.querySelectorAll(
        '.annotationEditorLayer :is(.highlightEditor, .inkEditor, .freeTextEditor)',
      ).length,
      popoverHeight: popover?.getBoundingClientRect().height ?? 0,
      readOnlyMetadata:
        popover?.getAttribute('aria-label') === 'Annotation details' && readOnly?.hidden === false,
      selectedEditors: document.querySelectorAll('.annotationEditorLayer .selectedEditor').length,
    };
  }, selector);
}

async function assertCompactReadOnlyCard(comment: string): Promise<void> {
  const rowSelector = await browser.execute((expectedComment) => {
    const card = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.abyss-annotation-card'),
    ).find(
      (candidate) =>
        candidate
          .querySelector<HTMLElement>('[data-annotation-comment]')
          ?.innerText.includes(expectedComment) === true,
    );
    const rowId = card?.dataset['annotationRowId'];
    if (rowId === undefined)
      throw new Error(`Read-only annotation card is missing: ${expectedComment}`);
    return `.abyss-annotation-card-row[data-annotation-row-id="${CSS.escape(rowId)}"]`;
  }, comment);
  const card = $(`${rowSelector} > .abyss-annotation-card`);
  const restingHeight = await card.getSize('height');
  expect(restingHeight).toBeGreaterThan(0);
  expect(restingHeight).toBeLessThanOrEqual(128);
  await card.click({ button: 'right' });
  await chooseCardAction('view');
  const popover = $(`${rowSelector}[data-editing] > [data-annotation-editor-popover][data-docked]`);
  await popover.waitForDisplayed({ timeout: 5_000 });
  await expect(popover.$('[data-field="comment"]')).toHaveText(expect.stringContaining(comment));
  await expect(card.$('[data-annotation-comment]')).not.toBeDisplayed();
  const geometry = await browser.execute((selector) => {
    const row = document.querySelector<HTMLElement>(selector);
    const card = row?.querySelector<HTMLElement>('.abyss-annotation-card');
    const editor = row?.querySelector<HTMLElement>('[data-annotation-editor-popover][data-docked]');
    const readOnly = editor?.querySelector<HTMLElement>(
      '.abyss-annotation-editor-readonly-metadata',
    );
    if (row === null || card == null || editor == null || readOnly == null)
      throw new Error('Read-only annotation geometry is incomplete.');
    const bounds = editor.getBoundingClientRect();
    const cardBounds = card.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    return {
      cardHeight: cardBounds.height,
      commentFields: Array.from(
        editor.querySelectorAll<HTMLElement>(
          ':is(textarea, input, [contenteditable="true"])[aria-label="Comment"]',
        ),
      ).filter((element) => element.offsetParent !== null).length,
      editableControls: Array.from(
        editor.querySelectorAll<HTMLElement>(
          '[data-editor-color], [data-action="delete-annotation"]',
        ),
      ).filter((element) => element.offsetParent !== null).length,
      label: editor.getAttribute('aria-label'),
      metadataVisible: readOnly.hidden === false,
      belowCard: bounds.top >= cardBounds.bottom,
      popoverHeight: bounds.height,
      popoverWidth: bounds.width,
      rowWidth: rowBounds.width,
      withinRow: bounds.left >= rowBounds.left && bounds.right <= rowBounds.right,
    };
  }, rowSelector);
  expect(geometry).toMatchObject({
    belowCard: true,
    commentFields: 0,
    editableControls: 0,
    label: 'Annotation details',
    metadataVisible: true,
    withinRow: true,
  });
  expect(geometry.cardHeight).toBeLessThanOrEqual(128);
  expect(geometry.popoverHeight).toBeGreaterThan(0);
  // A docked editor fills its row even when the sidebar is narrower than a floating editor.
  expect(geometry.popoverWidth).toBeGreaterThan(0);
  expect(geometry.popoverWidth).toBe(geometry.rowWidth);
  await browser.keys(Key.Escape);
  await expect($('[data-annotation-editor-popover]')).not.toBeDisplayed();
  await expect(card.$('[data-annotation-comment]')).toHaveText(expect.stringContaining(comment));
}

describe('PDF reader foundation', () => {
  beforeEach(async () => {
    await closeReaderLeaves();
  });

  afterEach(async () => {
    await closeReaderLeaves();
  });

  it('opens with only the PDF surface and no sidebar', async () => {
    await openPdf('Documents/text-12-pages.pdf');

    await expect($('[data-region="document"]')).toBeDisplayed();
    await expect($('[data-region="sidebar"]')).not.toExist();
  });

  it('scrolls to the last of 700 search results in a bounded window', async () => {
    await openNavigationCopy('text-700-pages');
    await waitForFirstPage();
    await checkVirtualSearch();
  });

  it('Ctrl/Cmd+F searches the PDF document only', async () => {
    await openNavigationCopy('text-12-pages');
    await waitForFirstPage();

    await browser.execute(() => {
      document
        .querySelector<HTMLElement>('.pdfViewerContainer')
        ?.setAttribute('data-e2e-search-viewport-identity', 'preserved');
    });

    const documentSurface = $('[data-region="document"]');
    await documentSurface.click();
    await browser.execute(() =>
      document.querySelector<HTMLElement>('[data-region="document"]')?.focus(),
    );
    await expect(documentSurface).toBeFocused();
    const isMacOs = process.platform === 'darwin';
    if (isMacOs) {
      // ChromeDriver routes Cmd+F to Electron's native menu and sends only the
      // Meta key to the renderer. Dispatch through the focused public DOM hook
      // so the reader-level shortcut remains deterministic in automation.
      await browser.execute(() => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'f',
            metaKey: true,
          }),
        );
      });
    } else {
      await browser.keys([Key.Control, 'f']);
    }
    await expect($('[data-tab="search"][aria-selected="true"]')).toExist();
    const searchTop = async () =>
      browser.execute(
        () => document.querySelector('[data-document-search]')?.getBoundingClientRect().top,
      );
    const baselineTop = await searchTop();
    await $('[data-document-search]').setValue('fixture');
    try {
      await expect($('[data-search-count]')).toHaveText(/^[1-9]/);
    } catch (cause) {
      const diagnostics = await browser.executeObsidian(({ app }) => {
        const view = app.workspace.getMostRecentLeaf()?.view as unknown as {
          controller?: { viewport?: { search(query: string): void; lastQuery?: string } };
        };
        const viewport = view.controller?.viewport;
        let dispatchError: string | null = null;
        try {
          viewport?.search('fixture');
        } catch (error) {
          dispatchError = String(error);
        }
        return {
          dispatchError,
          input: document.querySelector<HTMLInputElement>('[data-document-search]')?.value,
          lastQuery: viewport?.lastQuery,
          count: document.querySelector('[data-search-count]')?.textContent,
          focused: document.hasFocus(),
        };
      });
      throw new Error(`PDF search failed: ${JSON.stringify(diagnostics)}; ${String(cause)}`);
    }
    await expect($('[data-sidebar-panel="annotations"]')).not.toBeDisplayed();
    await expect($('[data-document-search]')).toBeFocused();

    expect(await searchTop()).toBe(baselineTop);
    const firstResult = $('.abyss-reader-search-result-item:first-child [data-search-result]');
    const firstResultId = await firstResult.getAttribute('data-search-result');
    if (firstResultId === null) throw new Error('The first search result has no identity.');
    await firstResult.click();
    await browser.waitUntil(
      async () =>
        browser.execute(
          (id) =>
            Array.from(document.querySelectorAll<HTMLElement>('[data-search-result]')).some(
              (result) =>
                result.dataset['searchResult'] === id &&
                result.getAttribute('aria-current') === 'true',
            ),
          firstResultId,
        ),
      { timeout: 5_000, timeoutMsg: 'The selected PDF search result did not become current.' },
    );
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            document.querySelectorAll('[data-page-number="1"] .textLayer .highlight').length >= 2 &&
            document.querySelectorAll('[data-page-number="1"] .textLayer .highlight.selected')
              .length === 1,
        ),
      {
        timeout: 5_000,
        timeoutMsg: 'PDF.js did not expose two visible matches and one active match.',
      },
    );

    const searchLayout = await browser.execute(() => {
      const panel = document.querySelector<HTMLElement>('.abyss-reader-search');
      const controls = document.querySelector<HTMLElement>('.abyss-reader-search-controls');
      const count = document.querySelector<HTMLElement>('[data-search-count]');
      const results = document.querySelector<HTMLElement>('.abyss-reader-search-results');
      if (panel === null || controls === null || count === null || results === null)
        throw new Error('Search layout unavailable.');
      const panelStyle = getComputedStyle(panel);
      const resultsStyle = getComputedStyle(results);
      const controlsTop = controls.getBoundingClientRect().top;
      const countTop = count.getBoundingClientRect().top;
      results.scrollTop = results.scrollHeight;
      return {
        controlsFixed: controls.getBoundingClientRect().top === controlsTop,
        countFixed: count.getBoundingClientRect().top === countTop,
        direction: panelStyle.flexDirection,
        display: panelStyle.display,
        overflow: panelStyle.overflow,
        resultsBounded:
          results.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom + 1,
        resultsOverflowY: resultsStyle.overflowY,
      };
    });
    expect(searchLayout).toMatchObject({
      controlsFixed: true,
      countFixed: true,
      direction: 'column',
      display: 'flex',
      overflow: 'hidden',
      resultsBounded: true,
      resultsOverflowY: 'auto',
    });

    // Opening the sidebar refits page-width canvases. Query edits retain the
    // rendered canvas once the sidebar has reached its final width.
    await browser.execute(() => {
      document
        .querySelector<HTMLElement>(
          '[data-page-number="1"] .canvasWrapper > canvas:not(.detailView)',
        )
        ?.setAttribute('data-e2e-search-canvas-identity', 'preserved');
    });
    await $('[data-document-search]').setValue('ordinary');
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const matches = Array.from(
            document.querySelectorAll<HTMLElement>('.textLayer .highlight'),
          );
          return (
            matches.length > 0 &&
            matches.every((match) => match.textContent.toLocaleLowerCase().includes('ordinary')) &&
            document.querySelectorAll('.textLayer .highlight.selected').length === 1
          );
        }),
      { timeout: 5_000, timeoutMsg: 'Replacement query retained stale PDF.js highlights.' },
    );

    await $('[data-document-search]').click();
    await browser.keys([process.platform === 'darwin' ? Key.Command : Key.Control, 'a']);
    await browser.keys(Key.Backspace);
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            document.querySelectorAll('.textLayer .highlight').length === 0 &&
            document.querySelectorAll('[data-search-result][aria-current]').length === 0,
        ),
      { timeout: 5_000, timeoutMsg: 'Cleared query retained stale search state.' },
    );
    await expect($('[data-e2e-search-viewport-identity="preserved"]')).toExist();
    await expect($('[data-e2e-search-canvas-identity="preserved"]')).toExist();
  });

  it('opens a two-level outline and navigates to its destination', async () => {
    await openNavigationCopy('outline-20-pages');
    await waitForFirstPage();

    await browser.execute(() => {
      document
        .querySelector<HTMLElement>('.pdfViewerContainer')
        ?.setAttribute('data-e2e-viewport-identity', 'preserved');
    });

    await $('[data-control="sidebar"]').click();
    await expect($('[data-tab="outline"][aria-selected="true"]')).toExist();
    await expect($$('[data-outline-item]')).toBeElementsArrayOfSize({ gte: 6 });
    const searchContract = await browser.execute(() => {
      const panel = document.querySelector<HTMLElement>('[data-sidebar-panel="outline"]');
      const tree = panel?.querySelector<HTMLElement>('[role="tree"]') ?? null;
      const searches = Array.from(
        panel?.querySelectorAll<HTMLInputElement>('[data-outline-search]') ?? [],
      );
      if (panel === null || tree === null) throw new Error('Outline search surface unavailable.');
      return {
        beforeTree:
          searches[0] !== undefined &&
          Boolean(searches[0].compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING),
        count: searches.length,
        toggleCount: panel.querySelectorAll('[data-action="toggle-outline-search"]').length,
        visibleCount: searches.filter((search) => search.offsetParent !== null).length,
      };
    });
    expect(searchContract).toEqual({
      beforeTree: true,
      count: 1,
      toggleCount: 0,
      visibleCount: 1,
    });
    const outlineSearch = $('[data-outline-search]');
    await outlineSearch.setValue('Section 2');
    await expect(outlineSearch).toHaveValue('Section 2');
    await browser.keys(Key.Escape);
    await expect(outlineSearch).toHaveValue('');
    await expect(outlineSearch).toBeDisplayed();
    await expect(outlineSearch).toBeFocused();

    const treeLayout = await browser.execute(() => {
      const tree = document.querySelector<HTMLElement>('.abyss-reader-outline-tree');
      const row = document.querySelector<HTMLElement>('[data-outline-row]');
      const label = document.querySelector<HTMLElement>('[data-outline-label]');
      const group = document.querySelector<HTMLElement>('.tree-item-children');
      if (tree === null || row === null || label === null || group === null)
        throw new Error('Outline layout unavailable.');
      const labelStyle = getComputedStyle(label);
      const groupStyle = getComputedStyle(group);
      return {
        guide: groupStyle.borderInlineStartStyle,
        labelOverflow: labelStyle.textOverflow,
        labelWhiteSpace: labelStyle.whiteSpace,
        noHorizontalOverflow: tree.scrollWidth <= tree.clientWidth + 1,
        rowHeight: row.getBoundingClientRect().height,
      };
    });
    const mobileSidebar = await browser.execute(
      () =>
        document.querySelector('.abyss-reader-sidebar')?.classList.contains('is-mobile') === true,
    );
    expect(treeLayout.rowHeight).toBeGreaterThanOrEqual(mobileSidebar ? 44 : 26);
    expect(treeLayout.rowHeight).toBeLessThanOrEqual(mobileSidebar ? 44 : 30);
    expect(treeLayout.noHorizontalOverflow).toBe(true);
    expect(treeLayout.labelOverflow).toBe('ellipsis');
    expect(treeLayout.labelWhiteSpace).toBe('nowrap');
    expect(treeLayout.guide).not.toBe('none');
    await $('[data-outline-id="outline-1-0"]').click();
    await expect($('[data-control="page-field"]')).toHaveValue('12');
    await waitForTargetPageCanvas('12');
    await expect($('[data-e2e-viewport-identity="preserved"]')).toExist();
  });

  it('resumes mid-page after an immediate reopen and from the PDF copied under another name', async () => {
    const path = 'Documents/reader-position.pdf';
    const copy = 'Documents/reader-position-copy.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', path);
    await openPdf(path);
    await waitForFirstPage();
    await $('[data-control="page-field"]').setValue('6');
    await browser.keys(Key.Enter);
    await waitForTargetPageCanvas('6');
    const offset = (scroll = false) =>
      browser.execute(async (move) => {
        const viewport = document.querySelector<HTMLElement>('[data-document-viewport]');
        const page = viewport?.querySelector<HTMLElement>('.page[data-page-number="6"]');
        if (viewport === null || page == null) throw new Error('Expected the sixth page');
        if (move) {
          // Deliver the synthetic scroll before detaching its DOM. Close on
          // the first visible frame, without waiting for any save to finish.
          viewport.scrollTop += 170;
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }
        return viewport.getBoundingClientRect().top - page.getBoundingClientRect().top;
      }, scroll);
    const expected = await offset(true);
    expect(expected).toBeGreaterThan(100);
    await browser.executeObsidian(({ app }) => {
      app.workspace.detachLeavesOfType('abyss-document-view');
    });
    await openPdf(path);
    await waitForTargetPageCanvas('6');
    expect(Math.abs((await offset()) - expected)).toBeLessThan(3);
    await closeReaderLeaves();
    await resetWorkingPdf(path, copy);
    await openPdf(copy);
    await waitForTargetPageCanvas('6');
    expect(Math.abs((await offset()) - expected)).toBeLessThan(3);
  });

  it('saves before closing when switching to a note and skips unchanged tab switches', async () => {
    const path = 'Documents/reader-switch.pdf';
    const copy = 'Documents/reader-switch-copy.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', path);
    await openPdf(path);
    await waitForFirstPage();
    const baseline = await captureAnnotationSaveBaseline();
    await $('[data-control="page-field"]').setValue('5');
    await browser.keys(Key.Enter);
    await waitForTargetPageCanvas('5');
    const tabs = await browser.executeObsidian(async ({ app }) => {
      const pdf = app.workspace.getMostRecentLeaf();
      if (pdf === null) throw new Error('Missing PDF leaf');
      const path = 'Documents/reader-switch.md';
      const note = app.vault.getFileByPath(path) ?? (await app.vault.create(path, 'Reading notes'));
      const other = app.workspace.getLeaf('tab');
      await other.openFile(note, { active: true });
      return {
        pdf: (pdf as unknown as { id: string }).id,
        note: (other as unknown as { id: string }).id,
      };
    });
    try {
      await waitForAnnotationSave(baseline, tabs.pdf);
      const stat = () =>
        browser.executeObsidian(({ app }, file) => app.vault.adapter.stat(file), path);
      const saved = await stat();
      // Copy the bytes before closing the original. A close-only save cannot pass.
      await resetWorkingPdf(path, copy);
      await activateLeaf(tabs.pdf);
      await waitForTargetPageCanvas('5');
      await activateLeaf(tabs.note);
      await closeReaderLeaves();
      expect(await stat()).toMatchObject({ size: saved?.size, mtime: saved?.mtime });
    } finally {
      await browser.executeObsidian(
        ({ app }, id) => app.workspace.getLeafById(id)?.detach(),
        tabs.note,
      );
    }
    await openPdf(copy);
    await waitForTargetPageCanvas('5');
  });

  it('accepts bounded direct page entry', async () => {
    await openNavigationCopy('text-12-pages');
    await waitForFirstPage();

    const page = $('[data-control="page-field"]');
    await page.setValue('999');
    await browser.keys(Key.Enter);
    await expect(page).toHaveValue('12');
  });

  it('switches reading profiles through the public profile control', async () => {
    await openPdf('Documents/outline-20-pages.pdf');
    await waitForFirstPage();

    await chooseMoreOption('Sepia');
    try {
      await browser.waitUntil(
        async () =>
          (await $('[data-abyss-document]').getAttribute('data-reading-profile')) === 'sepia',
        { timeout: 5_000, timeoutMsg: 'Sepia profile selection did not settle.' },
      );
    } catch (cause) {
      const diagnostics = await browser.executeObsidian(({ app }) => {
        const leaf = app.workspace.getMostRecentLeaf();
        const view = leaf?.view as unknown as {
          controller?: { currentProfile?: unknown; shell?: { root?: HTMLElement } };
        };
        return {
          controllerProfile: view.controller?.currentProfile ?? null,
          rootProfile: view.controller?.shell?.root?.dataset['readingProfile'] ?? null,
        };
      });
      const menuDiagnostics = await browser.execute(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.menu-item-title'))
          .filter((item) => item.innerText.trim() === 'Sepia')
          .map((item) => {
            const parent = item.closest<HTMLElement>('.menu-item');
            const bounds = item.getBoundingClientRect();
            return {
              bounds: [bounds.left, bounds.top, bounds.width, bounds.height],
              classes: parent?.className ?? null,
              displayed: item.offsetParent !== null,
              parentText: parent?.innerText ?? null,
            };
          }),
      );
      throw new Error(
        `Sepia profile selection diagnostic=${JSON.stringify({ diagnostics, menuDiagnostics })}; ${String(cause)}`,
      );
    }
    await closeReaderLeaves();
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();
    await expect($('[data-abyss-document]')).toHaveAttribute('data-reading-profile', 'sepia');
    await chooseMoreOption('Default');
    await expect($('[data-abyss-document]')).toHaveAttribute('data-reading-profile', 'default');
  });

  it('returns focus to the sidebar invoker after close', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();

    const invoker = $('[data-control="sidebar"]');
    await invoker.click();
    await $('[data-control="sidebar"]').click();
    await expect(invoker).toBeFocused();
  });

  it('reopens the real PDF after a plugin reload', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();

    const obsidian = browser.getObsidianPage();
    await obsidian.disablePlugin(pluginId);
    await obsidian.enablePlugin(pluginId);
    await openPdf('Documents/text-12-pages.pdf');
    await expect($('[data-page-number="1"] .canvasWrapper > canvas:not(.detailView)')).toExist();
  });

  it('opens in a popout and tears down its owner-window session before reopening', async () => {
    const mainWindow = await browser.getWindowHandle();
    const leafId = await browser.executeObsidian(async ({ app }, documentPath) => {
      const file = app.vault.getFileByPath(documentPath);
      if (file === null) throw new Error(`PDF fixture unavailable: ${documentPath}`);
      const leaf = app.workspace.openPopoutLeaf();
      await leaf.openFile(file);
      return (leaf as unknown as { id: string }).id;
    }, 'Documents/text-12-pages.pdf');
    let popoutWindow: string | null = null;
    try {
      await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 2, {
        timeout: 10_000,
        timeoutMsg: 'PDF popout window did not open.',
      });
      popoutWindow =
        (await browser.getWindowHandles()).find((handle) => handle !== mainWindow) ?? null;
      if (popoutWindow === null) throw new Error('PDF popout window handle unavailable.');
      await browser.switchToWindow(popoutWindow);
      await $('[data-abyss-document]').waitForDisplayed({ timeout: 15_000 });
      await $('[data-page-number="1"] .canvasWrapper > canvas:not(.detailView)').waitForExist({
        timeout: 15_000,
      });
      expect(
        await browser.execute(() => {
          const root = document.querySelector<HTMLElement>('[data-abyss-document]');
          return root?.ownerDocument.defaultView === window;
        }),
      ).toBe(true);

      await browser.switchToWindow(mainWindow);
      await browser.executeObsidian(async ({ app }, id) => {
        const leaf = app.workspace.getLeafById(id);
        if (leaf === null) throw new Error(`Popout reader leaf unavailable: ${id}`);
        const controller = (leaf.view as unknown as { controller?: { close(): Promise<void> } })
          .controller;
        await controller?.close();
        leaf.detach();
        const metrics = (
          window as Window & {
            __abyssDocumentsPerformance?: {
              activeAnnotationOperations: { serializations: number; writes: number };
            };
          }
        ).__abyssDocumentsPerformance;
        if (
          app.workspace.getLeafById(id) !== null ||
          metrics?.activeAnnotationOperations.serializations !== 0 ||
          metrics.activeAnnotationOperations.writes !== 0
        )
          throw new Error('Popout reader teardown did not settle.');
      }, leafId);
      await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1, {
        timeout: 10_000,
        timeoutMsg: 'PDF popout window did not close after leaf teardown.',
      });

      await openPdf('Documents/text-12-pages.pdf');
      await waitForFirstPage();
      await expect($('[data-abyss-document]')).toBeDisplayed();
    } finally {
      const handles = await browser.getWindowHandles();
      if (handles.includes(mainWindow)) await browser.switchToWindow(mainWindow);
      if (popoutWindow !== null && handles.includes(popoutWindow)) {
        await browser.switchToWindow(popoutWindow);
        await browser.closeWindow();
        await browser.switchToWindow(mainWindow);
      }
    }
  });

  it('shows a retry boundary for invalid bytes', async () => {
    await browser.executeObsidian(async ({ app }) => {
      await app.workspace.openLinkText('Documents/invalid.pdf', '', false);
    });

    await expect($('[data-reader-error="open"]')).toBeDisplayed();
    await expect($('[data-action="retry"]')).toBeClickable();
  });

  it('keeps rendered long-document DOM bounded during distant navigation', async () => {
    await openNavigationCopy('text-700-pages');
    await waitForFirstPage();

    const page = $('[data-control="page-field"]');
    for (const target of ['350', '700', '1']) {
      await page.click();
      await browser.keys([process.platform === 'darwin' ? Key.Command : Key.Control, 'a']);
      await browser.keys(target);
      await browser.keys(Key.Enter);
      await waitForTargetPageCanvas(target);
    }
    const rendered = await browser.execute((readerLeafSelector) => {
      const leaf = document.querySelector<HTMLElement>(readerLeafSelector);
      return Array.from(
        leaf?.querySelectorAll<HTMLCanvasElement>('[data-page-number] canvas') ?? [],
      ).map(
        (canvas) =>
          canvas.closest<HTMLElement>('[data-page-number]')?.dataset['pageNumber'] ?? null,
      );
    }, activeReaderLeafSelector);
    expect(rendered.length).toBeLessThanOrEqual(10);
    const maximum = await browser.execute(() => {
      const metrics = (
        window as Window & {
          __abyssDocumentsPerformance?: {
            counters?: { maxRenderedPagesDuringLongNavigation?: number };
          };
        }
      ).__abyssDocumentsPerformance;
      return metrics?.counters?.maxRenderedPagesDuringLongNavigation ?? null;
    });
    expect(maximum).not.toBeNull();
    expect(maximum).toBeGreaterThan(0);
    expect(maximum).toBeLessThanOrEqual(10);
  });

  it('windows previews in two columns and reveals the current page on reopening the tab', async () => {
    await openNavigationCopy('text-700-pages');
    await waitForFirstPage();
    await $('[data-control="sidebar"]').click();
    const tab = $('[data-tab="previews"]');
    await tab.click();
    const panel = '[data-sidebar-panel="previews"]';
    const preview = (index: number) => $(`${panel} [data-page-index="${index}"][data-ready]`);
    await preview(0).waitForDisplayed();
    await preview(1).waitForDisplayed();
    const centers = await browser.execute(() => {
      const center = (selector: string) => {
        const node = document.querySelector(selector);
        if (node === null) throw new Error('Missing reader control');
        const rect = node.getBoundingClientRect();
        return [rect.left + rect.width / 2, rect.top + rect.height / 2];
      };
      return {
        toggle: center('[data-control="sidebar"]'),
        tab: center('[data-tab="previews"]'),
        first: center('.abyss-page-previews [data-page-index="0"]'),
        second: center('.abyss-page-previews [data-page-index="1"]'),
      };
    });
    expect(centers.tab[0]).toBeCloseTo(centers.toggle[0] ?? 0, 0);
    expect(centers.first[1]).toEqual(centers.second[1]);
    expect(centers.first[0]).toBeLessThan(centers.second[0] ?? 0);
    await preview(0).click();
    await browser.keys(Key.End);
    await preview(699).waitForDisplayed({ timeout: 15000 });
    await preview(699).click();
    await waitForTargetPageCanvas('700');
    await $('[data-tab="outline"]').click();
    await expect($(`${panel} canvas`)).not.toExist();
    await tab.click();
    await preview(699).waitForDisplayed({ timeout: 15000 });
    await expect(preview(699)).toHaveAttribute('aria-current', 'page');
    await expect($$(`${panel} canvas`)).toBeElementsArrayOfSize({ lte: 40 });
  });

  it('keeps the lazy left sidebar ordered and a ten-thousand-annotation list bounded', async () => {
    await openPdf('Documents/annotations-10000.pdf');
    await waitForFirstPage();
    await expect($('[data-region="sidebar"]')).not.toExist();

    await $('[data-control="sidebar"]').click();
    const tabLabels = await $$('[data-region="sidebar"] [data-tab]').map(async (tab) => {
      const label = await tab.getAttribute('aria-label');
      const text = tab.$('.abyss-reader-tab-label');
      const icon = tab.$('.abyss-reader-tab-icon svg');
      if (await text.isDisplayed()) {
        expect(await text.getText()).toBe(label);
      } else {
        await expect(icon).toBeDisplayed();
      }
      return label;
    });
    expect(tabLabels).toEqual(['Pages', 'Outline', 'Annotations', 'Search']);
    await $('[data-tab="annotations"]').click();
    await browser.waitUntil(
      async () =>
        (await browser.execute(() => document.querySelectorAll('.abyss-annotation-card').length)) >
        0,
      {
        timeout: 20_000,
        timeoutMsg: 'High-annotation cards did not become available.',
      },
    );
    await expect($$('.abyss-annotation-card')).toBeElementsArrayOfSize({ lte: 80 });

    const annotationSearch = $('[data-annotation-search]');
    await annotationSearch.setValue('Annotation 07500');
    await expect($('.abyss-annotation-card')).toHaveText(expect.stringContaining('07500'));
    await annotationSearch.clearValue();
    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('[data-annotation-search]');
      if (input === null) throw new Error('Annotation search input unavailable.');
      input.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }),
      );
    });
    const filteredSize = async (): Promise<number> => {
      const value = await $('.abyss-annotation-card-row:first-of-type').getAttribute(
        'aria-setsize',
      );
      return Number(value);
    };
    await browser.waitUntil(async () => (await filteredSize()) === 10_000);

    const colorFacets = $$(
      '[data-sidebar-panel="annotations"] .abyss-annotation-colors [data-annotation-color]',
    );
    await expect(colorFacets).toBeElementsArrayOfSize(12);
    const yellowFacet = $(
      '[data-sidebar-panel="annotations"] .abyss-annotation-colors ' +
        '[data-annotation-color="#ffd400"]',
    );
    await yellowFacet.click();
    await browser.waitUntil(async () => (await filteredSize()) === 834);

    await yellowFacet.click();
    await browser.waitUntil(async () => (await filteredSize()) === 10_000);

    const maximum = await browser.execute(
      () =>
        (
          window as Window & {
            __abyssDocumentsPerformance?: { counters: { maxAnnotationCards: number } };
          }
        ).__abyssDocumentsPerformance?.counters.maxAnnotationCards,
    );
    expect(maximum).toBeGreaterThan(0);
    expect(maximum).toBeLessThan(48);
  });

  it('starts in Default, Single + Continuous and composes all four layout combinations', async () => {
    await openPdf('Documents/text-12-pages.pdf');
    await waitForFirstPage();

    await expect($('[data-abyss-document]')).toHaveAttribute('data-reading-profile', 'default');
    const currentLayout = () =>
      browser.executeObsidian(({ app }) => {
        const view = app.workspace.getMostRecentLeaf()?.view as unknown as {
          controller?: { currentLayout?: unknown };
        };
        return view.controller?.currentLayout ?? null;
      });
    expect(await currentLayout()).toEqual({ pages: 'single', scrolling: 'continuous' });

    for (const [choice, pages, scrolling] of [
      ['Two pages', 'facing', 'continuous'],
      ['Page by page', 'facing', 'page-by-page'],
      ['Single page', 'single', 'page-by-page'],
      ['Continuous scrolling', 'single', 'continuous'],
    ] as const) {
      await chooseMoreOption(choice);
      expect(await currentLayout()).toEqual({ pages, scrolling });
    }
  });

  it('round-trips a native highlight and keeps annotation controls operable after save', async () => {
    const workingPath = 'Documents/e2e-native-annotations.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    const saveBaseline = await captureAnnotationSaveBaseline();

    await $('[data-annotation-tool="highlight"]').click();
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'true');
    await dragFixtureText();
    await expect($('.highlightEditor')).toExist();
    await expect($(nativeEditorSelector)).toBeDisplayed();
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(saveBaseline);

    await $('[data-annotation-tool="freetext"]').click();
    await expect($('[data-annotation-tool="freetext"]')).toHaveAttribute('aria-pressed', 'true');
    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await $('.annotationLayer .highlightAnnotation').waitForExist({ timeout: 10_000 });
    const reopenedGeometry = await browser.execute(() => {
      const annotation = document.querySelector<HTMLElement>(
        '.annotationLayer .highlightAnnotation',
      );
      const bounds = annotation?.getBoundingClientRect();
      return { height: bounds?.height ?? 0, width: bounds?.width ?? 0 };
    });
    expect(reopenedGeometry.height).toBeGreaterThan(0);
    expect(reopenedGeometry.width).toBeGreaterThan(0);
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await expect(
      $(
        '[data-sidebar-panel="annotations"] .abyss-annotation-colors ' +
          '[data-annotation-color="#ffd400"]',
      ),
    ).toExist();
  });

  it('serializes two live views and reloads each clean peer in verified write order', async () => {
    const workingPath = 'Documents/e2e-two-view.pdf';
    const active = '.workspace-leaf.mod-active';
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    const leaves = await browser.executeObsidian(async ({ app }) => {
      const primary = app.workspace.getMostRecentLeaf();
      if (primary === null) throw new Error('Primary reader leaf unavailable.');
      const secondary = app.workspace.getLeaf('split', 'vertical');
      await secondary.setViewState(primary.getViewState());
      return {
        primary: (primary as unknown as { id: string }).id,
        secondary: (secondary as unknown as { id: string }).id,
      };
    });
    await browser.waitUntil(async () => (await $$('[data-abyss-document]').length) === 2, {
      timeout: 10_000,
      timeoutMsg: 'Second live PDF view did not open.',
    });
    await activateLeaf(leaves.primary);
    let saveBaseline = await captureAnnotationSaveBaseline(leaves.primary);
    await $(`${active} [data-annotation-tool="highlight"]`).click();
    await expect($(`${active} [data-annotation-tool="highlight"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await dragFixtureText(active);
    await $(`${active} .highlightEditor, ${active} .highlightAnnotation`).waitForExist({
      timeout: 5_000,
    });
    await expect($(nativeEditorSelector)).toBeDisplayed();
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(saveBaseline, leaves.primary);

    await activateLeaf(leaves.secondary);
    await $(
      `${active} [data-page-number="1"] .canvasWrapper > canvas:not(.detailView)`,
    ).waitForExist({ timeout: 10_000 });
    await $(`${active} .annotationLayer .highlightAnnotation`).waitForExist({ timeout: 10_000 });
    saveBaseline = await captureAnnotationSaveBaseline(leaves.secondary);
    if (await $(`${active} [data-annotation-tool="ink"]`).isDisplayed()) {
      await $(`${active} [data-annotation-tool="ink"]`).click();
    } else {
      await $(`${active} [data-control="overflow"]`).click();
      await chooseReaderMenuItem('Ink');
    }
    await expect($(`${active} [data-annotation-tool="ink"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await drawInk(`${active} [data-page-number="1"] .annotationEditorLayer`);
    await $(`${active} [data-annotation-tool="ink"]`).click();
    await expect($(`${active} [data-annotation-tool="ink"]`)).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await waitForAnnotationSave(saveBaseline, leaves.secondary);

    await activateLeaf(leaves.primary);
    await $(
      `${active} [data-page-number="1"] .canvasWrapper > canvas:not(.detailView)`,
    ).waitForExist({ timeout: 10_000 });
    await $(`${active} .annotationLayer .highlightAnnotation`).waitForExist({ timeout: 10_000 });
    await $(`${active} .annotationLayer .inkAnnotation`).waitForExist({ timeout: 10_000 });
  });

  it('creates, saves, and reopens a native FreeText annotation', async () => {
    const workingPath = 'Documents/e2e-freetext.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    const saveBaseline = await captureAnnotationSaveBaseline();

    await createFreeText('Native FreeText round trip');
    await waitForAnnotationSave(saveBaseline);
    await expect($('.freeTextEditor')).toExist();

    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await expect($('.freeTextEditor, .freeTextAnnotation')).toExist();
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await $('[data-annotation-search]').setValue('Native FreeText round trip');
    await expect($('.abyss-annotation-card-quote')).toHaveText('Native FreeText round trip');
    await expect($('.abyss-annotation-card-comment')).not.toExist();
    await expect($('.abyss-annotation-card[data-comment-editable]')).not.toExist();
  });

  it('groups nearby ink and erases just the touched stroke across PDF reopen', async () => {
    const workingPath = 'Documents/e2e-ink-group.pdf';
    const layer = '[data-page-number="1"] .annotationEditorLayer';
    const pen = '[data-annotation-tool="ink"]';
    const reopen = async () => {
      await closeReaderLeaves();
      await openPdf(workingPath);
      await waitForFirstPage();
      await browser.waitUntil(
        async () =>
          browser.execute(() => document.querySelector('.inkAnnotation polyline') !== null),
        { timeout: 10000 },
      );
      return browser.execute(() =>
        Array.from(
          document.querySelectorAll('.inkAnnotation'),
          (item) => item.querySelectorAll('polyline[points]:not([points=""])').length,
        ).sort((a, b) => a - b),
      );
    };
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    const baseline = await captureAnnotationSaveBaseline();
    await $(pen).click();
    await $(`${layer}.inkEditing`).waitForDisplayed();
    for (const offset of [0, 42, 255]) await drawInk(layer, offset);
    await $(pen).click();
    await waitForAnnotationSave(baseline);
    expect(await reopen()).toEqual([1, 2]);
    const beforeErase = await captureAnnotationSaveBaseline();
    await $(pen).click({ button: 'right' });
    await $('//*[contains(@class,"menu-item-title") and normalize-space(.)="Eraser"]').click();
    await expect($(pen)).toHaveAttribute('aria-label', 'Eraser (3)');
    await browser.waitUntil(
      async () =>
        browser.execute(
          (selector) => document.querySelectorAll(`${selector}.inkEditing .inkEditor`).length === 2,
          layer,
        ),
      { timeout: 5000, timeoutMsg: 'Expected two editable ink groups.' },
    );
    const point = await browser.execute((selector) => {
      const bounds = document.querySelector(selector)?.getBoundingClientRect();
      if (bounds === undefined) throw new Error('Missing layer');
      return { x: Math.round(bounds.left + bounds.width * 0.3), y: Math.round(bounds.top + 30) };
    }, layer);
    await browser
      .action('pointer')
      .move({ origin: 'viewport', ...point })
      .down()
      .up()
      .perform();
    await $(pen).click();
    await waitForAnnotationSave(beforeErase);
    expect(await reopen()).toEqual([1, 1]);
  });

  it('creates, saves, and reopens a native Ink annotation', async () => {
    const workingPath = 'Documents/e2e-ink.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    const saveBaseline = await captureAnnotationSaveBaseline();

    await createInk();
    await waitForAnnotationSave(saveBaseline);
    await expect($('.inkEditor')).toExist();

    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await $('.inkEditor, .inkAnnotation').waitForExist({ timeout: 10_000 });
    expect(
      await browser.execute(() => {
        const annotation = document.querySelector<HTMLElement>('.inkEditor, .inkAnnotation');
        const bounds = annotation?.getBoundingClientRect();
        const strokes = Array.from(
          annotation?.querySelectorAll<SVGElement>('path[d], polyline[points]') ?? [],
        ).map((stroke) => stroke.getAttribute('d') ?? stroke.getAttribute('points') ?? '');
        return {
          height: bounds?.height ?? 0,
          strokes,
          width: bounds?.width ?? 0,
        };
      }),
    ).toEqual(
      expect.objectContaining({
        height: expect.any(Number),
        strokes: expect.arrayContaining([expect.stringMatching(/\S/u)]),
        width: expect.any(Number),
      }),
    );
  });

  it('focuses a clicked comment and keeps its icon mounted through dismissal', async () => {
    await openPdf('Documents/unicode-annotations.pdf');
    await waitForFirstPage();
    const icon = $('.abyss-pdf-comment-indicator');
    await icon.waitForDisplayed();
    await browser.execute(() => {
      const marker = document.querySelector('.abyss-pdf-comment-indicator');
      const page = marker?.closest('.page');
      if (marker === null || page == null) throw new Error('Missing saved comment indicator.');
      const observer = new MutationObserver((changes) => {
        if (changes.some((change) => Array.from(change.removedNodes).includes(marker))) {
          page.setAttribute('data-marker-removed', '');
          observer.disconnect();
        }
      });
      observer.observe(page, { childList: true });
    });

    await $('.annotationLayer .highlightAnnotation').click();
    const comment = $(`${nativeEditorSelector} textarea[aria-label="Comment"]`);
    await expect(comment).toBeFocused();
    await expect(comment).toHaveValue('Unicode annotation #résumé [[Café note]]');
    await browser
      .action('pointer')
      .move({ origin: $('.page[data-page-number="1"]'), x: 20, y: 80 })
      .down()
      .up()
      .perform();
    await expect($(nativeEditorSelector)).not.toBeDisplayed();
    await expect($('.annotationLayer .highlightAnnotation')).toBeDisplayed();
    await expect(icon).toBeDisplayed();
    await expect($('[data-marker-removed]')).not.toExist();
  });

  it('protects a third PDF version written while the overwrite dialog is open', async () => {
    const path = 'Documents/e2e-conflict.pdf';
    await resetWorkingPdf('Documents/unicode-annotations.pdf', path);
    await openPdf(path);
    await waitForFirstPage();
    await $('.annotationLayer .highlightAnnotation').click();
    const field = `${nativeEditorSelector} textarea[aria-label="Comment"]`;
    await expect($(field)).toBeFocused();
    await inputValue(field, 'My pending edit');
    const replace = (source: string) =>
      browser.executeObsidian(
        async ({ app }, input) => {
          const file = app.vault.getFileByPath(input.path);
          if (file === null) throw new Error('Missing working PDF.');
          await app.vault.modifyBinary(file, await app.vault.adapter.readBinary(input.source));
        },
        { path, source },
      );
    await replace('Documents/text-12-pages.pdf');
    await browser.keys([process.platform === 'darwin' ? Key.Command : Key.Control, 's']);
    const overwrite = $('.abyss-reader-dialog [data-action="overwrite"]');
    await overwrite.waitForDisplayed();
    const third = 'Documents/outline-20-pages.pdf';
    await replace(third);
    await overwrite.click();
    await browser.waitUntil(async () => {
      const state = await readAnnotationSaveLifecycleSnapshot();
      return state.paused && state.isDirty && !state.inFlight;
    });
    expect(await vaultFileSha256(path)).toBe(await vaultFileSha256(third));

    await $('[data-action="retry-save"]').click();
    await $('.abyss-reader-dialog [data-action="reload-discard"]').click();
    await waitForFirstPage();
    await expect($('[data-control="page-field"]')).toHaveAttribute('max', '20');
  });

  it('creates, edits, saves, and reopens an ordinary native Highlight comment', async () => {
    const workingPath = 'Documents/e2e-comment.pdf';
    await resetWorkingPdf('Documents/text-12-pages.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    let saveBaseline = await captureAnnotationSaveBaseline();

    await $('[data-annotation-tool="highlight"]').click();
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'true');
    await dragFixtureText();
    await $('.highlightEditor').waitForExist({ timeout: 5_000 });
    await expect($(nativeEditorSelector)).toBeDisplayed();
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(saveBaseline);
    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    saveBaseline = await captureAnnotationSaveBaseline();
    await activatePersistedHighlightForComment();
    const commentEditor = $(nativeEditorSelector);
    await commentEditor.waitForDisplayed({ timeout: 5_000 });
    await inputValue(
      `${nativeEditorSelector} [aria-label="Comment"]`,
      'Comment #review [[Linked note]]',
    );
    await expect(commentEditor).toBeDisplayed();
    await expect(commentEditor.$('[aria-label="Comment"]')).toHaveValue(
      'Comment #review [[Linked note]]',
    );
    await expect(commentEditor.$('[aria-label="Tags"]')).not.toExist();
    await expect(commentEditor.$('[aria-label="Links"]')).not.toExist();

    // Automatic saving resumes after the comment editor closes.
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(saveBaseline);

    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await $('[data-annotation-search]').setValue('review');
    await browser.waitUntil(
      async () =>
        browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLElement>('.abyss-annotation-card-text')).some(
            (card) => card.innerText.includes('#review'),
          ),
        ),
      { timeout: 5_000, timeoutMsg: 'Saved native comment did not appear in annotation search.' },
    );

    await $('[data-control="sidebar"]').click();
    await activatePersistedHighlightForComment();
    saveBaseline = await captureAnnotationSaveBaseline();
    const revisedComment = $(`${nativeEditorSelector} [aria-label="Comment"]`);
    await revisedComment.waitForDisplayed({ timeout: 5_000 });
    await inputValue(
      `${nativeEditorSelector} [aria-label="Comment"]`,
      'Revised #verified [[Linked note]]',
    );
    await expect(revisedComment).toHaveValue('Revised #verified [[Linked note]]');
    await expect($(nativeEditorSelector).$('[aria-label="Tags"]')).not.toExist();
    await expect($(nativeEditorSelector).$('[aria-label="Links"]')).not.toExist();
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(saveBaseline);

    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await $('[data-annotation-search]').setValue('verified');
    await browser.waitUntil(
      async () =>
        browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLElement>('.abyss-annotation-card-text')).some(
            (card) => card.innerText.includes('#verified'),
          ),
        ),
      { timeout: 5_000, timeoutMsg: 'Edited native comment did not reopen in annotation search.' },
    );
  });

  it('preserves imported Underline and Text Note annotations across a supported save', async () => {
    const workingPath = 'Documents/e2e-readonly-existing.pdf';
    await resetWorkingPdf('Documents/annotation-qualification.pdf', workingPath);
    await openPdf(workingPath);
    await waitForFirstPage();
    await expect($('.annotationLayer [data-text-style="underline"]')).toExist();
    await expect($('.textAnnotation')).toExist();
    expect(await inspectPassiveImportedAnnotation('.textAnnotation', 'Existing text note')).toEqual(
      {
        commentFields: 0,
        editableControls: 0,
        nativeEditors: 0,
        popoverHeight: expect.any(Number),
        readOnlyMetadata: true,
        selectedEditors: 0,
      },
    );
    const saveBaseline = await captureAnnotationSaveBaseline();

    await $('[data-annotation-tool="highlight"]').click();
    await expect($('[data-annotation-tool="highlight"]')).toHaveAttribute('aria-pressed', 'true');
    await dragFixtureText();
    await $('.highlightEditor').waitForExist({
      timeout: 5_000,
      timeoutMsg: 'Supported Highlight was not created beside imported annotations.',
    });
    await expect($(nativeEditorSelector)).toBeDisplayed();
    // The editor must survive the first layout pass as PDF.js returns to read mode.
    await waitForAnimationFrames(5);
    await expect($(`${nativeEditorSelector} [data-text-style="highlight"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(saveBaseline);
    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();

    await expect($('.annotationLayer [data-text-style="underline"]')).toExist();
    await expect($('.textAnnotation')).toExist();
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    await expect($('[data-sidebar-panel="annotations"]')).toHaveText(
      expect.stringContaining('Existing underline'),
    );
    await expect($('[data-sidebar-panel="annotations"]')).toHaveText(
      expect.stringContaining('Existing text note'),
    );
    await assertCompactReadOnlyCard('Existing text note');
    await browser.keys(Key.Escape);
    await $('.annotationLayer [data-text-style="underline"]').click();
    await expect($('.page[data-framed]')).toExist();
    await expect($(`${nativeEditorSelector} [aria-label="Comment"]`)).toHaveValue(
      'Existing underline',
    );
    await expect($(`${nativeEditorSelector} [data-text-style="underline"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const styleBaseline = await captureAnnotationSaveBaseline();
    await $(`${nativeEditorSelector} [data-text-style="strikeout"]`).click();
    await browser.keys(Key.Escape);
    await waitForAnnotationSave(styleBaseline);
    await closeReaderLeaves();
    await openPdf(workingPath);
    await waitForFirstPage();
    await expect($('.annotationLayer [data-text-style="strikeout"]')).toExist();
    await expect($('.annotationLayer [data-text-style="underline"]')).not.toExist();
  });

  for (const qualification of [
    {
      comment: 'Signed #secure',
      message: 'Signed PDF documents are opened read-only to preserve signatures.',
      path: 'Documents/signed-document.pdf',
    },
    {
      comment: 'Restricted #secure',
      message: 'This PDF does not grant permission to modify its contents.',
      path: 'Documents/permission-restricted.pdf',
    },
  ]) {
    it(`opens ${qualification.path} read-only without mutating its bytes`, async () => {
      const before = await vaultFileSha256(qualification.path);
      await openPdf(qualification.path);
      await waitForFirstPage();

      await expect($('[data-region="annotation-toolbar"]')).toHaveAttribute(
        'aria-description',
        qualification.message,
      );
      expect(
        await browser.execute(() => {
          const select = document.querySelector<HTMLButtonElement>(
            '[data-region="annotation-toolbar"] [data-annotation-tool="select"]',
          );
          const writingTools = Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              '[data-region="annotation-toolbar"] [data-annotation-tool]:not([data-annotation-tool="select"])',
            ),
          );
          return {
            selectEnabled: select?.disabled === false,
            writingToolsDisabled:
              writingTools.length > 0 && writingTools.every((button) => button.disabled),
          };
        }),
      ).toEqual({ selectEnabled: true, writingToolsDisabled: true });
      await $('[data-control="sidebar"]').click();
      await $('[data-tab="annotations"]').click();
      await expect($('[data-sidebar-panel="annotations"]')).toHaveText(
        expect.stringContaining(qualification.comment),
      );
      await assertCompactReadOnlyCard(qualification.comment);
      await browser.keys([process.platform === 'darwin' ? Key.Command : Key.Control, 's']);
      expect(await vaultFileSha256(qualification.path)).toBe(before);
    });
  }

  it('applies the custom annotation format to sidebar drags and resets to the default', async () => {
    await openPdf('Documents/annotation-qualification.pdf');
    await waitForFirstPage();
    await chooseMoreOption('Annotation format…');
    const template = $('.abyss-format-template');
    await template.waitForDisplayed();
    await expect(template).toHaveValue(expect.stringContaining('> > {{quote|unwrap}}'));
    const custom = '{{title}} / {{file}} / {{page}} / {{id}}';
    await template.setValue(custom);
    await $('.abyss-documents-settings [data-action="save"]').click();
    await template.waitForExist({ reverse: true });
    await $('[data-control="sidebar"]').click();
    await $('[data-tab="annotations"]').click();
    // A provisional card can be visible before the PDF identity is verified.
    const selector = activeReaderDescendant(
      '.abyss-annotation-card[data-annotation-id="7R"][draggable="true"]',
    );
    await $(selector).waitForDisplayed({ timeout: 10_000 });
    const content = await browser.execute((target) => {
      const card = document.querySelector(target);
      if (card === null) throw new Error('The saved annotation card disappeared before drag.');
      const drag = new DataTransfer();
      card.dispatchEvent(
        new DragEvent('dragstart', { dataTransfer: drag, bubbles: true, cancelable: true }),
      );
      return drag.getData('text/plain');
    }, selector);
    await chooseMoreOption('Annotation format…');
    await expect($('.abyss-format-template')).toHaveValue(custom);
    await $('.abyss-documents-settings [data-action="reset"]').click();
    await $('.abyss-documents-settings [data-action="save"]').click();
    await template.waitForExist({ reverse: true });
    expect(content).toBe('Underline / annotation-qualification / 1 / 7R');
  });

  it('uses the exact annotation color in a quote callout without opening a PDF', async () => {
    await browser.executeObsidian(async ({ app }) => {
      const note = await app.vault.create(
        'Documents/Annotation color.md',
        ['#5fb236', '#5fb236|wide', 'wide|#5fb236', '#5fb236 wide', '#idea', 'ordinary']
          .map((metadata) => `> [!quote|${metadata}]+ Key idea\n> > Text`)
          .join('\n\n'),
      );
      const leaf = app.workspace.getLeaf(true);
      await leaf.setViewState({
        type: 'markdown',
        state: { file: note.path, mode: 'preview' },
        active: true,
      });
      app.workspace.setActiveLeaf(leaf, { focus: true });
    });
    await browser.waitUntil(async () =>
      browser.execute(() => {
        const title = document.querySelector(
          '.workspace-leaf.mod-active .markdown-preview-view .callout[data-callout-metadata="#5fb236"] .callout-title',
        );
        if (title === null || getComputedStyle(title).color !== 'rgb(95, 178, 54)') return false;
        const root = title.closest('.markdown-preview-view');
        const colors = Array.from(
          root?.querySelectorAll('.callout-title') ?? [],
          (node) => getComputedStyle(node).color,
        );
        return (
          colors.length === 6 &&
          colors[0] !== colors[5] &&
          colors.slice(1).every((color) => color === colors[5])
        );
      }),
    );
  });

  it('opens a native annotation link with Cyrillic and spaces in Live Preview', async () => {
    await browser.executeObsidian(async ({ app }) => {
      const fixture = app.vault.getFileByPath('Documents/annotation-qualification.pdf');
      if (fixture === null) throw new Error('Missing PDF');
      await app.vault.copy(fixture, 'Documents/Книга с пробелами.pdf');
      const note = await app.vault.create(
        'Documents/Link test.md',
        'Native PDF\n\n[[Книга с пробелами.pdf#page=1&annotation=7R|Книга с пробелами, p. 1]] and [[Книга с пробелами.pdf#page=1&annotation=8R|Книга с пробелами, p. 1]]\n',
      );
      const leaf = app.workspace.getLeaf(true);
      await leaf.setViewState({
        type: 'markdown',
        state: { file: note.path, mode: 'source', source: false },
        active: true,
      });
      app.workspace.setActiveLeaf(leaf, { focus: true });
    });
    const target = $(
      '.workspace-leaf.mod-active .cm-hmd-internal-link.cm-link-alias ~ .cm-hmd-internal-link.cm-link-alias',
    );
    await target.waitForClickable({ timeout: 5000 });
    await target.click();
    await openSidebarAfterAnnotationLink();
    await expect($('.abyss-annotation-card[aria-current="true"]')).toHaveText(
      expect.stringContaining('Existing text note'),
      { wait: 7000 },
    );
  });

  it('exports verified native annotations to a real vault file', async () => {
    const exportPath = 'Documents/e2e-annotation-export.md';
    await browser.executeObsidian(async ({ app }, path) => {
      const existing = app.vault.getAbstractFileByPath(path);
      if (existing !== null) {
        await app.fileManager.trashFile(existing);
      }
    }, exportPath);
    await openPdf('Documents/annotation-qualification.pdf');
    await waitForFirstPage();

    await $('[data-control="overflow"]').click();
    await chooseReaderMenuItem('Export annotations…');
    const destination = $('input[aria-label="Vault destination"]');
    await destination.setValue(exportPath);
    await $('[data-action="export"]').click();
    await browser.waitUntil(
      async () =>
        browser.executeObsidian(
          ({ app }, path) => app.vault.getAbstractFileByPath(path) !== null,
          exportPath,
        ),
      { timeout: 10_000, timeoutMsg: 'Annotation export did not create its vault file.' },
    );
    const exported = await browser.executeObsidian(
      async ({ app }, path) => app.vault.adapter.read(path),
      exportPath,
    );
    expect(exported).toContain(
      '[[annotation-qualification.pdf#page=1&annotation=7R|annotation-qualification, p. 1]]',
    );
    expect(exported).toContain('> [!quote|#1a99e6]+ Underline');
    expect(exported).toContain('> Existing underline');
    expect(exported).toContain('Existing text note');
    await closeReaderLeaves();
    await browser.executeObsidian(
      async ({ app }, input) => {
        const leaf = app.workspace.getLeaf(true);
        await leaf.setViewState({
          type: 'markdown',
          state: { file: input.sourcePath, mode: 'preview' },
        });
        app.workspace.setActiveLeaf(leaf, { focus: true });
      },
      { sourcePath: exportPath },
    );
    const renderedLink = $(
      '.workspace-leaf.mod-active .markdown-preview-view a.internal-link[data-href$="#page=1&annotation=7R"]',
    );
    await renderedLink.waitForClickable({ timeout: 10_000 });
    await renderedLink.click();
    try {
      await openSidebarAfterAnnotationLink();
      await browser.waitUntil(
        async () =>
          browser.execute(
            () =>
              document.querySelector(
                '.abyss-annotation-card[data-annotation-id="7R"][aria-current="true"]',
              ) !== null,
          ),
        { timeout: 10_000, timeoutMsg: 'Exported annotation deep link did not select its target.' },
      );
    } catch (cause) {
      const diagnostics = await browser.executeObsidian(({ app }) => ({
        activeFile: app.workspace.getActiveFile()?.path ?? null,
        leaves: app.workspace
          .getLeavesOfType('abyss-document-view')
          .map((leaf) => leaf.getViewState()),
        panel: document.querySelector('[data-sidebar-panel="annotations"]')?.textContent ?? null,
        selected: Array.from(
          document.querySelectorAll<HTMLElement>('.abyss-annotation-card[aria-current="true"]'),
        ).map((card) => card.dataset['annotationId']),
      }));
      throw new Error(
        `The exported annotation link did not select its target. ` +
          `${JSON.stringify(diagnostics)}; ${String(cause)}`,
      );
    }
    await expect($('[data-control="page-field"]')).toHaveValue('1');
  });
});

it('projects annotates and searches a PDF from a long Unicode Cyrillic vault path', async () => {
  const unicodePath =
    'Documents/Юридические документы — очень длинный путь — Résumé Café — проверка.pdf';
  await resetWorkingPdf('Documents/unicode-annotations.pdf', unicodePath);
  await openPdf(unicodePath);
  await waitForFirstPage();

  await $('[data-control="sidebar"]').click();
  expect(
    await browser.execute((readerLeafSelector) => {
      const tab = document.querySelector<HTMLElement>(`${readerLeafSelector} [data-tab="search"]`);
      if (tab === null) throw new Error('Search sidebar tab unavailable for hit testing.');
      const bounds = tab.getBoundingClientRect();
      return tab.contains(
        document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2),
      );
    }, activeReaderLeafSelector),
  ).toBe(true);
  await $('[data-tab="annotations"]').click();
  await $('.abyss-annotation-card').waitForExist({ timeout: 10_000 });
  await $('[data-annotation-search]').setValue('Unicode annotation');
  await expect($$('.abyss-annotation-card')).toBeElementsArrayOfSize(1);
  expect(
    await browser.executeObsidian(
      async ({ app }, id) => app.vault.adapter.exists(`${app.vault.configDir}/plugins/${id}/cache`),
      pluginId,
    ),
  ).toBe(false);
  await $('.abyss-annotation-card').click();
  await expect($('[data-control="page-field"]')).toHaveValue('1');

  await $('[data-tab="search"]').click();
  const query = $('[data-document-search]');
  await query.setValue('café déjà');
  await expect($('[data-search-count]')).toHaveText('1 result');
  const exactMark = $('[data-search-result] mark[data-search-match]');
  await expect(exactMark).toHaveText('Café déjà');
  await $('[data-search-result]').click();
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => document.querySelectorAll('[data-page-number="1"] .textLayer .highlight').length > 0,
      ),
    { timeout: 5_000, timeoutMsg: 'Native PDF search highlight did not become visible.' },
  );

  await query.setValue('Résumé');
  await expect($('[data-search-result] mark[data-search-match]')).toHaveText('Résumé');
  await expect($('[data-search-result] mark[data-search-match]')).not.toHaveText('Café déjà');
  await query.click();
  await browser.keys([process.platform === 'darwin' ? Key.Command : Key.Control, 'a']);
  await browser.keys(Key.Backspace);
  try {
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            document.querySelectorAll('[data-search-result] mark[data-search-match]').length ===
              0 &&
            document.querySelectorAll('[data-page-number="1"] .textLayer .highlight').length === 0,
        ),
      { timeout: 5_000, timeoutMsg: 'Clearing search left stale sidebar or PDF highlights.' },
    );
  } catch (cause) {
    const diagnostic = await browser.execute(() => ({
      input: document.querySelector<HTMLInputElement>('[data-document-search]')?.value ?? null,
      nativeHighlights: Array.from(
        document.querySelectorAll<HTMLElement>('[data-page-number="1"] .textLayer .highlight'),
        (highlight) => ({ className: highlight.className, text: highlight.textContent }),
      ),
      resultMarks: Array.from(
        document.querySelectorAll<HTMLElement>('[data-search-result] mark[data-search-match]'),
        (mark) => mark.textContent,
      ),
    }));
    throw new Error(`${String(cause)}; diagnostic=${JSON.stringify(diagnostic)}`);
  }
});

it('falls back from cache failure delays the quiet spinner and recovers from terminal extraction failure', async () => {
  const fallbackPath = 'Documents/Сбой кэша — fallback annotations.pdf';
  const delayPath = 'Documents/Задержка извлечения — quiet spinner.pdf';
  const terminalPath = 'Documents/Сбой извлечения — terminal annotations.pdf';
  await resetWorkingPdf('Documents/unicode-annotations.pdf', fallbackPath);
  await resetWorkingPdf('Documents/text-12-pages.pdf', delayPath);
  await resetWorkingPdf('Documents/unicode-annotations.pdf', terminalPath);
  await openPdf(fallbackPath);
  await waitForFirstPage();
  let monitorInstalled = false;
  try {
    await setAnnotationLoadTestFault({ cacheRead: 'fail' });
    await $(activeReaderDescendant('[data-control="sidebar"]')).click();
    await $(activeReaderDescendant('[data-tab="annotations"]')).click();
    await $(activeReaderDescendant('.abyss-annotation-card')).waitForExist({ timeout: 10_000 });
    await expect($(activeReaderDescendant('[data-sidebar-panel="annotations"]'))).toHaveAttribute(
      'data-annotation-state',
      'content',
    );

    await openPdf(delayPath);
    await waitForFirstPage();
    await setAnnotationLoadTestFault({ cacheRead: 'fail', extractionDelayMs: 350 });
    await $(activeReaderDescendant('[data-control="sidebar"]')).click();
    await browser.execute(() => {
      const host = window as Window & {
        __abyssTask9AnnotationLoading?: {
          readonly cleanup: () => void;
          readonly samples: Array<{
            readonly at: number;
            readonly spinner: boolean;
            readonly state: string | null;
            readonly status: string;
          }>;
          activatedAt: number | null;
        };
      };
      const samples: Array<{
        at: number;
        spinner: boolean;
        state: string | null;
        status: string;
      }> = [];
      const record = (): void => {
        const panel = document.querySelector<HTMLElement>(
          '.workspace-leaf.mod-active [data-sidebar-panel="annotations"]',
        );
        samples.push({
          at: performance.now(),
          spinner: panel?.querySelector('[data-annotations-spinner]') != null,
          state: panel?.dataset['annotationState'] ?? null,
          status: panel?.querySelector<HTMLElement>('[role="status"]')?.innerText.trim() ?? '',
        });
      };
      const observer = new MutationObserver(record);
      observer.observe(document.body, {
        attributeFilter: ['data-annotation-state', 'hidden'],
        attributes: true,
        childList: true,
        subtree: true,
      });
      const onClick = (event: MouseEvent): void => {
        const target = event.target;
        if (!(target instanceof Element) || target.closest('[data-tab="annotations"]') === null)
          return;
        const monitor = host.__abyssTask9AnnotationLoading;
        if (monitor !== undefined) monitor.activatedAt = performance.now();
        record();
      };
      document.addEventListener('click', onClick, { capture: true });
      host.__abyssTask9AnnotationLoading = {
        activatedAt: null,
        cleanup: () => {
          observer.disconnect();
          document.removeEventListener('click', onClick, { capture: true });
        },
        samples,
      };
    });
    monitorInstalled = true;
    await $(activeReaderDescendant('[data-tab="annotations"]')).click();
    await browser.waitUntil(
      async () =>
        browser.execute((readerLeafSelector) => {
          const panel = document.querySelector<HTMLElement>(
            `${readerLeafSelector} [data-sidebar-panel="annotations"]`,
          );
          return (
            panel?.dataset['annotationState'] === 'empty' &&
            panel.querySelector<HTMLElement>('[role="status"]')?.innerText.trim() ===
              'No annotations'
          );
        }, activeReaderLeafSelector),
      {
        timeout: 10_000,
        timeoutMsg: 'Delayed extraction did not settle to the active reader empty state.',
      },
    );
    const timing = await browser.execute(() => {
      const monitor = (
        window as Window & {
          __abyssTask9AnnotationLoading?: {
            readonly samples: ReadonlyArray<{
              at: number;
              spinner: boolean;
              state: string | null;
              status: string;
            }>;
            readonly activatedAt: number | null;
          };
        }
      ).__abyssTask9AnnotationLoading;
      if (monitor?.activatedAt === null || monitor?.activatedAt === undefined)
        throw new Error('Annotation loading activation was not observed.');
      const activatedAt = monitor.activatedAt;
      return {
        finalSpinner:
          document.querySelector(
            '.workspace-leaf.mod-active [data-sidebar-panel="annotations"] [data-annotations-spinner]',
          ) !== null,
        finalState:
          document.querySelector<HTMLElement>(
            '.workspace-leaf.mod-active [data-sidebar-panel="annotations"]',
          )?.dataset['annotationState'] ?? null,
        spinnerOffsets: monitor.samples
          .filter((sample) => sample.spinner)
          .map((sample) => sample.at - activatedAt),
        timeline: monitor.samples.map((sample) => ({
          offset: sample.at - activatedAt,
          spinner: sample.spinner,
          state: sample.state,
          status: sample.status,
        })),
      };
    });
    if (timing.spinnerOffsets.length === 0)
      throw new Error(`Delayed extraction never exposed its spinner: ${JSON.stringify(timing)}`);
    expect(Math.min(...timing.spinnerOffsets)).toBeGreaterThanOrEqual(250);
    expect(timing).toMatchObject({ finalSpinner: false, finalState: 'empty' });
    await browser.execute(() => {
      const host = window as Window & {
        __abyssTask9AnnotationLoading?: { cleanup(): void };
      };
      host.__abyssTask9AnnotationLoading?.cleanup();
      delete host.__abyssTask9AnnotationLoading;
    });
    monitorInstalled = false;

    await openPdf(terminalPath);
    await waitForFirstPage();
    const terminalNative = $(
      activeReaderDescendant('.annotationLayer .highlightAnnotation[data-annotation-id]'),
    );
    await terminalNative.waitForExist({ timeout: 10_000 });
    const terminalNativeId = await browser.execute((readerLeafSelector) => {
      const native = document.querySelector<HTMLElement>(
        `${readerLeafSelector} .annotationLayer .highlightAnnotation[data-annotation-id]`,
      );
      const id = native?.dataset['annotationId']?.trim() ?? '';
      if (id.length === 0) throw new Error('Terminal native annotation ID is unavailable.');
      return id;
    }, activeReaderLeafSelector);
    await setAnnotationLoadTestFault({ cacheRead: 'fail', extractionFailure: true });
    await expect(terminalNative).toExist();
    await $(activeReaderDescendant('[data-control="sidebar"]')).click();
    await $(activeReaderDescendant('[data-tab="annotations"]')).click();
    try {
      await browser.waitUntil(
        async () => {
          const snapshot = await readAnnotationLoadTestSnapshot();
          return (
            snapshot.cacheReadFaults === 1 &&
            snapshot.extractionFaults === 1 &&
            snapshot.loadsFailed === 1 &&
            snapshot.loadsStarted === snapshot.loadsSettled
          );
        },
        { timeout: 10_000 },
      );
    } catch (cause) {
      const snapshot = await readAnnotationLoadTestSnapshot().catch(() => null);
      throw new Error(
        `Terminal extraction fault was not consumed and settled: ${JSON.stringify(snapshot)}; ${String(cause)}`,
      );
    }
    await browser.waitUntil(
      async () =>
        browser.execute((readerLeafSelector) => {
          const leaf = document.querySelector<HTMLElement>(readerLeafSelector);
          const panel = leaf?.querySelector<HTMLElement>('[data-sidebar-panel="annotations"]');
          return (
            panel?.dataset['annotationState'] === 'content' &&
            leaf?.querySelectorAll('.annotationLayer .highlightAnnotation').length === 1 &&
            panel.querySelector('[role="status"]') === null
          );
        }, activeReaderLeafSelector),
      {
        timeout: 10_000,
        timeoutMsg:
          'Terminal extraction failure did not preserve the active reader native annotation.',
      },
    );
    const preservedCard = $(
      `${activeReaderDescendant('.abyss-annotation-card')}[data-annotation-id="${terminalNativeId}"]`,
    );
    await preservedCard.waitForDisplayed({ timeout: 10_000 });
    await preservedCard.click();
    await expect(preservedCard).toHaveAttribute('aria-current', 'true');
    expect(
      await browser.execute(() => {
        const panel = document.querySelector<HTMLElement>(
          '.workspace-leaf.mod-active [data-sidebar-panel="annotations"]',
        );
        return {
          native: document.querySelectorAll(
            '.workspace-leaf.mod-active .annotationLayer .highlightAnnotation',
          ).length,
          retryButtons: panel?.querySelectorAll('[data-action*="retry"]').length ?? -1,
          technicalCopy: /cache|extract|retry/iu.test(panel?.innerText ?? ''),
        };
      }),
    ).toEqual({ native: 1, retryButtons: 0, technicalCopy: false });

    await setAnnotationLoadTestFault(null);
    await closeReaderLeaves();
    await openPdf(terminalPath);
    await waitForFirstPage();
    await $(activeReaderDescendant('[data-control="sidebar"]')).click();
    await $(activeReaderDescendant('[data-tab="annotations"]')).click();
    await $(activeReaderDescendant('.abyss-annotation-card')).waitForExist({ timeout: 10_000 });
    await expect($(activeReaderDescendant('[data-sidebar-panel="annotations"]'))).toHaveAttribute(
      'data-annotation-state',
      'content',
    );
  } finally {
    if (monitorInstalled)
      await browser.execute(() => {
        const host = window as Window & {
          __abyssTask9AnnotationLoading?: { cleanup(): void };
        };
        host.__abyssTask9AnnotationLoading?.cleanup();
        delete host.__abyssTask9AnnotationLoading;
      });
    await setAnnotationLoadTestFault(null).catch(() => undefined);
  }
});
