import { EditorView } from '@codemirror/view';
import { MarkdownView, type FileManager, type TFile, type WorkspaceLeaf } from 'obsidian';
import { App, TFile as MockTFile } from 'obsidian-test-mocks/obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { asAnnotationId, asUtcTimestamp } from '../document-core/annotations.js';
import { DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE } from '../settings.js';
import { annotationTemplateError } from './annotation-template.js';
import {
  annotationLinkTarget,
  AnnotationTransferService,
  applyAnnotationTransfer,
  buildAnnotationTransfer,
  parseAnnotationHref,
  resolveAnnotationHref,
  type AnnotationTransferFailure,
} from './annotation-transfer.js';

function annotation(id: string, pageIndex = 1, x = 10): DocumentAnnotation {
  return {
    identity: { kind: 'stable', id: asAnnotationId(id) },
    type: 'highlight',
    anchor: {
      kind: 'fixed-page',
      pageIndex,
      coordinateSpace: 'page-points-top-left',
      geometry: { kind: 'rectangle', rectangle: { x, y: 20, width: 30, height: 4 } },
    },
    color: '#ffd400',
    selectedText: 'A ]]> useful quote',
    author: '',
    createdAt: null,
    modifiedAt: null,
    comment: 'Comment {{quote}} #Tag [[Concept|alias]]',
    tags: ['Tag'],
    links: ['Concept'],
    capabilities: {} as DocumentAnnotation['capabilities'],
  };
}

function file(): TFile {
  const app = App.createConfigured__({ files: { 'Books/Book.pdf': '' } });
  const source = app.vault.getAbstractFileByPath('Books/Book.pdf');
  if (!(source instanceof MockTFile)) throw new Error('Expected PDF fixture.');
  return source.asOriginalType2__();
}

describe('annotation transfer and deep links', () => {
  it('renders the folded quote reference and comment with separate nesting for each paragraph', () => {
    const item = {
      ...annotation('127R'),
      selectedText: 'First\r\nnext\r\n\r\nlast',
      comment: 'My\rnote\n\n- [[Idea]]\n- other',
      createdAt: asUtcTimestamp(new Date(2026, 11, 23, 16, 5).toISOString()),
    };
    const transfer = buildAnnotationTransfer(item, file(), DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE, {
      fileManager: { generateMarkdownLink: () => '[[Book.pdf#page=2&annotation=127R|Book, p. 2]]' },
      sourcePath: '',
      palette: [{ color: '#FFD400', meaning: 'Key idea', name: 'Lemon' }],
    });
    expect(transfer.markdown).toBe(
      [
        '> [!quote|#ffd400]+ Key idea · Dec 23, 2026, 16:05',
        '> > First next',
        '> >',
        '> > last',
        '> > - [[Book.pdf#page=2&annotation=127R|Book, p. 2]]',
        '>',
        '> My note',
        '>',
        '> - [[Idea]]',
        '> - other',
        '',
      ].join('\n'),
    );
    expect(transfer.plain).toBe(transfer.markdown);
  });

  it.each([
    ['Дальше — почему и\nкартина мира', 'Дальше — почему и картина мира'],
    ['а когда \r\n всё важно,\rничего', 'а когда всё важно, ничего'],
    ['интернет-\nжурналистика и пере\u00ad\nнос', 'интернет-журналистика и перенос'],
    ['— Чья мысль?\n— Моя.', '— Чья мысль?\n— Моя.'],
    ['глава\n[^1]: заметка\n[^2]: вторая', 'глава\n[^1]: заметка\n[^2]: вторая'],
    ['a | b\n---|---\n1 | 2', 'a | b\n---|---\n1 | 2'],
    ['Мнение [[Автор|автора]]\nздесь', 'Мнение [[Автор|автора]] здесь'],
    ['原文\n続き', '原文続き'],
    ['Фраза\n, затем (\nпример)', 'Фраза, затем (пример)'],
    ['note  \nnext\\\nlast\n \na\nb', 'note  \nnext\\\nlast\n\na b'],
    [
      'a\n# Title\n1. one\n2. two\n> quote\n    code',
      'a\n# Title\n1. one\n2. two\n> quote\n    code',
    ],
    ['a\n```ts\nx\ny\n```\nb\nc', 'a\n```ts\nx\ny\n```\nb c'],
    ['~~~\nx\ny\n~~~\n| a |\n| - |', '~~~\nx\ny\n~~~\n| a |\n| - |'],
  ])('unwraps prose on request without rewriting the original value %j', (text, expected) => {
    const transfer = buildAnnotationTransfer(
      { ...annotation('12R'), selectedText: text, comment: text },
      file(),
      '{{quote|unwrap}}\n{{comment|unwrap}}\n{{quote}}',
      { fileManager: { generateMarkdownLink: () => '[[Book.pdf]]' }, sourcePath: '' },
    );
    expect(transfer.markdown).toBe([expected, expected, text.replace(/\r\n?/gu, '\n')].join('\n'));
  });

  it('omits empty sections, retains a source without a quote, and skips absent colors', () => {
    const transfer = buildAnnotationTransfer(
      { ...annotation('12R'), selectedText: null, color: null, comment: ' \n ' },
      file(),
      DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
      {
        fileManager: { generateMarkdownLink: () => '[[Book.pdf]]' },
        sourcePath: '',
      },
    );
    expect(transfer.markdown).toBe('> [!quote]+ Highlight\n> > - [[Book.pdf]]\n');
  });

  it('supports date, blockquote, fallback and if/else without evaluating pasted content', () => {
    const item = {
      ...annotation('14R'),
      selectedText: 'one\ntwo',
      comment: '{% endif %}',
      modifiedAt: asUtcTimestamp(new Date(2026, 11, 23, 19, 7).toISOString()),
    };
    const transfer = buildAnnotationTransfer(
      item,
      file(),
      [
        '{{file}} {{path}} {{page}} {{id}} {{type}} {{colorName}}',
        '{% if author %}by {{author}}{% else %}{{meaning ?? "Note"}}{% endif %}',
        '{% if updated %}{{updated|date:"DD.MM.YYYY HH:mm"}}{% endif %}',
        '{{quote|blockquote}}',
        '> 💎 {{comment}}',
      ].join('\n'),
      { fileManager: { generateMarkdownLink: () => '' }, sourcePath: '' },
    );
    expect(transfer.markdown).toBe(
      'Book Books/Book.pdf 2 14R Highlight Yellow\nNote\n23.12.2026 19:07\n> one\n> two\n> 💎 {% endif %}',
    );
  });

  it.each([
    '',
    '{{quote',
    '{% if author %}x{% endif %',
    '{% else %}',
    '{% if file %}{% else %}{% else %}{% endif %}',
    '{{comment|date}}',
    '{{created|date:HH}}',
    '{{constructor}}',
  ])('reports malformed templates before use: %s', (template) => {
    expect(annotationTemplateError(template)).toBeTruthy();
  });

  it('gets nesting only from the template and respects delimiters inside quotes', () => {
    const data = {
      ...annotation('12R'),
      selectedText: '> Example',
      comment: 'note\n\nnext',
      createdAt: asUtcTimestamp(new Date(2026, 11, 23, 19, 7).toISOString()),
    };
    const transfer = buildAnnotationTransfer(
      data,
      file(),
      '> {{quote}} {{comment}}\n{{created|date:"YYYY-MM-DD | HH:mm"}} {{meaning ?? "??"}}\n{% if comment %}> > {{comment}}{% endif %}',
      { fileManager: { generateMarkdownLink: () => '' }, sourcePath: '' },
    );
    expect(transfer.markdown).toBe(
      '> > Example note\n>\n> next\n2026-12-23 | 19:07 ??\n> > note\n> >\n> > next',
    );
  });

  it('uses the native page and PDF object reference, never the editor id', () => {
    const item = {
      ...annotation('a'),
      identity: { kind: 'stable', id: asAnnotationId('abc@1'), linkId: '127R' },
    } as const;
    expect(annotationLinkTarget(item).href).toBe('#page=2&annotation=127R');
    expect(parseAnnotationHref('#page=2&annotation=127R')).toEqual({ id: '127R', page: 2 });
    expect(parseAnnotationHref('page=2')).toEqual({ page: 2 });
    expect(() =>
      annotationLinkTarget({ ...item, identity: { ...item.identity, linkId: null } }),
    ).toThrow(/save.*annotation/iu);
  });

  it('refuses deep links and transfer payloads until PDF.js has committed a stable id', () => {
    const pending = {
      ...annotation('pending'),
      identity: { kind: 'legacy', fingerprint: 'draft' },
    } satisfies DocumentAnnotation;
    expect(() => annotationLinkTarget(pending)).toThrow(/save.*annotation/iu);
    expect(() =>
      buildAnnotationTransfer(pending, file(), '{{link}}', {
        fileManager: { generateMarkdownLink: vi.fn() },
        sourcePath: 'Books/Book.pdf',
      }),
    ).toThrow(/save.*annotation/iu);
  });

  it('requires both the native id and page, even for coincident marks', () => {
    const original = annotation('12R');
    const otherPage = annotation('12R', 2);
    const renumbered = annotation('99R');
    const reference = { id: '12R', page: 2 };
    expect(resolveAnnotationHref(reference, [otherPage, original, renumbered])).toMatchObject({
      status: 'resolved',
      annotation: original,
    });
    expect(resolveAnnotationHref(reference, [otherPage, renumbered])).toEqual({
      status: 'unresolved',
    });
  });

  it('generates user-style links, safely renders the template, and sets both drag MIME types', () => {
    const generateMarkdownLink = vi.fn(
      (_file: TFile, _source: string, _subpath?: string) =>
        '[[Book.pdf#page=2&annotation=12R|Book, p. 2]]',
    );
    const pdf = file();
    const transfer = buildAnnotationTransfer(
      annotation('12R'),
      pdf,
      '> {{quote}}\n\n{{comment}}\n\n{{link}}',
      { fileManager: { generateMarkdownLink }, sourcePath: 'Notes/Study.md' },
    );
    const [target, sourcePath, subpath] = generateMarkdownLink.mock.calls[0] ?? [];
    expect(target).toBe(pdf);
    expect(sourcePath).toBe('Notes/Study.md');
    expect(subpath).toBe('#page=2&annotation=12R');
    expect(transfer.markdown).toContain('[[Book.pdf#page=2&annotation=12R');
    expect(transfer.markdown).toContain('A ]\\]> useful quote');
    expect(transfer.markdown).toContain('Comment \\{{quote\\}}');
    expect(transfer.plain).toBe(transfer.markdown);

    const values = new Map<string, string>();
    applyAnnotationTransfer({ setData: (type, value) => values.set(type, value) }, transfer);
    expect(values.get('text/plain')).toBe(transfer.plain);
    expect(values.get('text/markdown')).toBe(transfer.markdown);
  });

  it.each([
    '[[Book.pdf#page=2&annotation=12R]]',
    '[Book.pdf](Books/Book.pdf#page=2&annotation=12R)',
  ])('renders the actual default as one complete Obsidian link for %s style', (generated) => {
    const transfer = buildAnnotationTransfer(
      annotation('12R'),
      file(),
      DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
      {
        fileManager: { generateMarkdownLink: () => generated },
        sourcePath: 'Books/Book.pdf',
      },
    );
    expect(transfer.markdown).toContain(generated);
    expect(transfer.markdown).not.toContain(`!${generated}`);
    expect(transfer.markdown).not.toContain('[Open annotation](');
  });

  it('uses the focused reader window for quote and link writes', async () => {
    const main = vi.fn(async () => {
      throw new Error('Window is not focused');
    });
    const writeText = vi.fn(async () => undefined);
    const doc = { defaultView: { navigator: { clipboard: { writeText } } } } as unknown as Document;
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: () => '[[Book.pdf#page=2&annotation=12R|Book, p. 2]]' },
      workspace: { activeEditor: null, getMostRecentLeaf: () => null },
      clipboard: { writeText: main },
      template: () => '',
      onFailure: vi.fn(),
    });
    await service.copyAnnotationQuote(annotation('12R'), file(), doc);
    await service.copyAnnotationLink(annotation('12R'), file(), doc);
    await service.copyAnnotation(annotation('12R'), file(), doc);
    expect(main).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledTimes(3);
  });

  it('copies and inserts through public clipboard/workspace editor APIs with one failure boundary', async () => {
    const replaceRange = vi.fn();
    const focus = vi.fn();
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    const failures: string[] = [];
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: () => '[[Book.pdf#page=2&annotation=12R|Book, p. 2]]' },
      workspace: {
        activeEditor: {
          editor: { getCursor: () => ({ line: 2, ch: 4 }), replaceRange, focus },
          file: { path: 'Notes/Study.md' },
        },
      } as never,
      clipboard: { writeText },
      template: () => '{{quote}} {{link}}',
      onFailure: ({ action }) => failures.push(action),
    });
    await service.copyAnnotationQuote(
      { ...annotation('12R'), selectedText: 'A ]]>\nuseful quote' },
      file(),
    );
    expect(writeText).toHaveBeenLastCalledWith('A ]]> useful quote');
    await service.copyAnnotationQuote({ ...annotation('12R'), selectedText: null }, file());
    expect(writeText).toHaveBeenCalledOnce();
    await service.copyAnnotationQuote(
      { ...annotation('12R'), type: 'free-text', selectedText: 'Handwritten\nlabel' },
      file(),
    );
    expect(writeText).toHaveBeenLastCalledWith('Handwritten\nlabel');
    await service.copyAnnotationLink(annotation('12R'), file());
    service.insertAnnotationIntoActiveMarkdown(annotation('12R'), file());
    const copied = writeText.mock.calls[writeText.mock.calls.length - 1]?.[0] ?? '';
    expect(copied).toBe('[[Book.pdf#page=2&annotation=12R|Book, p. 2]]');
    expect(replaceRange).toHaveBeenCalledWith(expect.stringContaining(copied), {
      line: 2,
      ch: 4,
    });
    expect(focus).toHaveBeenCalledOnce();
    expect(failures).toEqual([]);

    const failed = new AnnotationTransferService({
      fileManager: {
        generateMarkdownLink: () => {
          throw new Error('format failed');
        },
      },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf: () => null,
      },
      clipboard: {
        writeText: async () => {
          throw new Error('clipboard denied');
        },
      },
      template: () => '',
      onFailure: ({ action }) => failures.push(action),
    });
    await expect(failed.copyAnnotationLink(annotation('12R'), file())).resolves.toBeUndefined();
    failed.insertAnnotationIntoActiveMarkdown(annotation('12R'), file());
    expect(failures).toEqual(['copy', 'insert']);
  });

  it('uses native link preferences and the same readable alias for clipboard and drag', async () => {
    const writeText = vi.fn(async () => undefined);
    const generateMarkdownLink = vi.fn(
      (target: TFile, _source: string, fragment?: string, alias?: string) =>
        `[[${target.name}${fragment}|${alias}]]`,
    );
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink },
      workspace: { activeEditor: null, getMostRecentLeaf: () => null },
      clipboard: { writeText },
      template: () => '{{link}}',
      onFailure: vi.fn(),
    });
    const pdf = Object.assign(file(), {
      path: 'Books/Моя книга.pdf',
      name: 'Моя книга.pdf',
      basename: 'Моя книга',
    });
    const expected = '[[Моя книга.pdf#page=2&annotation=12R|Моя книга, p. 2]]';
    expect(service.build(annotation('12R'), pdf).markdown).toBe(expected);
    await service.copyAnnotationLink(annotation('12R'), pdf);
    expect(writeText).toHaveBeenCalledWith(expected);
    expect(generateMarkdownLink).toHaveBeenCalledWith(
      pdf,
      '',
      '#page=2&annotation=12R',
      'Моя книга, p. 2',
    );
  });

  it('uses the exact Markdown insertion target for same-basename cross-folder links', () => {
    const replaceRange = vi.fn();
    const generateMarkdownLink = vi.fn((_file, sourcePath) =>
      sourcePath === 'Research/Book.md' ? '[Book PDF](../Books/Book.pdf)' : '[wrong](Book.pdf)',
    );
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink },
      workspace: {
        activeEditor: {
          editor: { getCursor: () => ({ line: 0, ch: 0 }), replaceRange, focus: vi.fn() },
          file: { path: 'Research/Book.md' },
        },
        getMostRecentLeaf: () => null,
        iterateAllLeaves: () => undefined,
      } as never,
      clipboard: { writeText: vi.fn(async () => undefined) },
      template: () => '{{link}}',
      onFailure: vi.fn(),
    });
    const pdf = file();
    service.insertAnnotationIntoActiveMarkdown(annotation('12R'), pdf);
    expect(generateMarkdownLink).toHaveBeenCalledWith(
      pdf,
      'Research/Book.md',
      '#page=2&annotation=12R',
      'Book, p. 2',
    );
    expect(replaceRange).toHaveBeenCalledWith(
      expect.stringContaining('[Book PDF](../Books/Book.pdf)'),
      { line: 0, ch: 0 },
    );
  });

  it('regenerates links from the current Obsidian-managed path after rename', () => {
    const mutable = file() as TFile & { path: string; name: string; basename: string };
    const generateMarkdownLink = vi.fn((target: TFile) => `[[${target.path}]]`);
    const context = {
      fileManager: { generateMarkdownLink } as Pick<FileManager, 'generateMarkdownLink'>,
      sourcePath: 'Notes/Study.md',
    };
    expect(
      buildAnnotationTransfer(annotation('12R'), mutable, '{{link}}', context).markdown,
    ).toContain('Books/Book.pdf');
    mutable.path = 'Archive/Renamed.pdf';
    mutable.name = 'Renamed.pdf';
    mutable.basename = 'Renamed';
    expect(
      buildAnnotationTransfer(annotation('12R'), mutable, '{{link}}', context).markdown,
    ).toContain('Archive/Renamed.pdf');
    expect(generateMarkdownLink).toHaveBeenCalledTimes(2);
  });

  it('inserts into the most recent MarkdownView without activating or focusing its leaf', () => {
    const replaceRange = vi.fn();
    const focus = vi.fn();
    const markdownView = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
      editMode: { editor: { getCursor: () => ({ line: 1, ch: 2 }), replaceRange, focus } },
      file: { path: 'Notes/Recent.md' },
    });
    const setActiveLeaf = vi.fn();
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: () => '[[Book.pdf#page=2&annotation=12R|Book, p. 2]]' },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf: () => ({ view: markdownView }),
        iterateAllLeaves: () => undefined,
        setActiveLeaf,
      } as never,
      clipboard: { writeText: vi.fn(async () => undefined) },
      template: () => '{{link}}',
      onFailure: vi.fn(),
    });
    service.insertAnnotationIntoActiveMarkdown(annotation('12R'), file());
    expect(replaceRange).toHaveBeenCalledOnce();
    expect(setActiveLeaf).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it('inserts a whole block between words in the only note in the reader window', () => {
    const replaceRange = vi.fn();
    const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
      file: { path: 'Note.md' },
      containerEl: createDiv(),
      editMode: {
        editor: {
          getLine: () => 'beforeafter',
          setCursor: vi.fn(),
          focus: vi.fn(),
          getCursor: () => ({ line: 1, ch: 6 }),
          replaceRange,
        },
      },
    });
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: () => '[[Book.pdf]]' },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf: () => null,
        getLeavesOfType: () => [{ view }],
      } as never,
      clipboard: { writeText: vi.fn() },
      template: () => DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE,
      onFailure: vi.fn(),
    });
    service.insertAnnotationIntoActiveMarkdown(annotation('1R'), file(), document);
    expect(replaceRange).toHaveBeenCalledWith(
      expect.stringMatching(/^\n\n> \[!quote[\s\S]+\n\n$/u),
      {
        line: 1,
        ch: 6,
      },
    );
  });

  it('does not insert into an arbitrary Markdown leaf when the most recent leaf is not Markdown', () => {
    const replaceRange = vi.fn();
    const markdownView = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
      editMode: { editor: { getCursor: () => ({ line: 0, ch: 0 }), replaceRange, focus: vi.fn() } },
      file: { path: 'Notes/Fallback.md' },
    });
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: () => '[[Book.pdf]]' },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf: () => ({ view: {} }),
        iterateAllLeaves: (visit: (leaf: WorkspaceLeaf) => unknown) => {
          visit({ view: markdownView } as unknown as WorkspaceLeaf);
        },
      } as never,
      clipboard: { writeText: vi.fn(async () => undefined) },
      template: () => '{{link}}',
      onFailure: vi.fn(),
    });
    service.insertAnnotationIntoActiveMarkdown(annotation('12R'), file());
    expect(replaceRange).not.toHaveBeenCalled();
  });

  it('rejects reflowable anchors without a PDF page', () => {
    const legacy = {
      ...annotation('legacy', 0, 0),
      identity: { kind: 'legacy', fingerprint: 'old' },
      anchor: {
        kind: 'reflowable-text',
        selector: { exact: 'a', prefix: '', suffix: '' },
        progression: 0.2,
      },
    } satisfies DocumentAnnotation;
    const stableReflowable = {
      ...legacy,
      identity: { kind: 'stable' as const, id: asAnnotationId('flow') },
    } satisfies DocumentAnnotation;
    expect(() => annotationLinkTarget(legacy)).toThrow(/save.*annotation/iu);
    expect(() => annotationLinkTarget(stableReflowable)).toThrow(/fixed-page.*annotation/iu);
  });

  it('rejects malformed or non-native targets and never guesses between duplicates', () => {
    for (const bad of [
      '#page=0',
      '#page=NaN',
      '#page=1.5',
      '#page=1&annotation=',
      '#page=1&annotation=%E0%A4%A',
      '#page=999999999999999999',
      '#annotation=12R&page=2&fingerprint=x',
      '#page=1&annotation=1R&annotation=2R',
    ])
      expect(parseAnnotationHref(bad)).toBeNull();
    const reference = { id: 'same', page: 2 };
    expect(
      resolveAnnotationHref(reference, [annotation('same'), annotation('same')]),
    ).toMatchObject({ status: 'ambiguous' });
  });

  it('uses build without an active editor, strips an embed prefix from a PDF link, and deduplicates failures', async () => {
    const failures: string[] = [];
    const generateMarkdownLink = vi.fn(() => '![[Book.pdf#page=1&annotation=x|Book, p. 1]]');
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf: () => null,
      },
      clipboard: {
        writeText: async () => {
          throw new Error('denied');
        },
      },
      template: () => '{{link}}',
      onFailure: ({ action }) => failures.push(action),
    });
    expect(service.build(annotation('x', 0), file()).markdown).toBe(
      '[[Book.pdf#page=1&annotation=x|Book, p. 1]]',
    );
    await service.copyAnnotationLink(annotation('x'), file());
    await service.copyAnnotationLink(annotation('x'), file());
    expect(failures).toEqual(['copy']);
  });
});

describe('area image transfers', () => {
  const item: DocumentAnnotation = { ...annotation('12R'), type: 'area', selectedText: null };

  function imageFixture(template = DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE) {
    const source = file();
    const replaceRange = vi.fn();
    const note = { path: 'Books/Study.md' };
    const editor = {
      getCursor: () => ({ line: 1, ch: 2 }),
      replaceRange,
      getValue: () => 'Hi',
      getLine: () => 'Hi',
      lineCount: () => 2,
      setCursor: vi.fn(),
      focus: vi.fn(),
      offsetToPos: () => ({ line: 1, ch: 2 }),
    };
    const onFailure = vi.fn<(failure: AnnotationTransferFailure) => void>();
    const writeText = vi.fn(async () => undefined);
    const view: MarkdownView = Object.assign(
      Object.create(MarkdownView.prototype) as MarkdownView,
      {
        file: note,
        editMode: { editor },
        containerEl: createDiv(),
      },
    );
    const leaves = [{ view }];
    const getAvailablePathForAttachment = vi.fn(async () => 'Books/Clip 2.png');
    const getMostRecentLeaf = vi.fn<() => WorkspaceLeaf | null>(() => null);
    const service = new AnnotationTransferService({
      fileManager: {
        getAvailablePathForAttachment,
        generateMarkdownLink: (target, _source, href, alias) => {
          const label = alias === undefined ? '' : `|${alias}`;
          return `![[${target.name}${href ?? ''}${label}]]`;
        },
      },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf,
        getLeavesOfType: () => leaves as unknown as WorkspaceLeaf[],
      },
      clipboard: { writeText },
      template: () => template,
      onFailure,
    });
    const render = vi.fn(
      async () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
    );
    return {
      source,
      editor,
      writeText,
      onFailure,
      service,
      getMostRecentLeaf,
      view,
      note,
      leaves,
      replaceRange,
      getAvailablePathForAttachment,
      render,
    };
  }

  it('saves an Area for a formatted insert and leaves the cursor outside the callout', async () => {
    const { service, source, render, editor, replaceRange } = imageFixture();
    service.insertAnnotationIntoActiveMarkdown(item, source, document, render);
    await vi.waitFor(() => {
      expect(replaceRange).toHaveBeenCalledOnce();
    });
    expect(replaceRange.mock.calls[0]?.[0]).toContain(
      '> > ![[Clip 2.png]]\n> > - [[Book.pdf#page=2&annotation=12R|Book, p. 2]]',
    );
    expect(editor.setCursor).toHaveBeenCalledWith({ line: 8, ch: 0 });
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it('uses the requested image variable on copy and skips PNG creation for a link-only template', async () => {
    const { service, source, render, writeText } = imageFixture('{{image}}');
    await service.copyAnnotation(item, source, undefined, render);
    expect(writeText).toHaveBeenCalledWith('![[Clip 2.png]]');
    const link = imageFixture('{{link}}');
    await link.service.copyAnnotation(item, link.source, undefined, link.render);
    expect(link.writeText).toHaveBeenCalledWith(expect.stringContaining('#page=2&annotation=12R'));
    expect(link.render).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'insert', 'stale', 'slow'] as const)(
    'handles a deferred annotation drop (%s)',
    async (mode) => {
      const { service, source, render, view, replaceRange, onFailure } = imageFixture();
      const cm = new EditorView({ parent: document.body, doc: 'Hi' });
      vi.spyOn(cm, 'posAtCoords').mockReturnValue(2);
      const data = new Map<string, string>();
      const dataTransfer = {
        setData: (k: string, v: string) => data.set(k, v),
        getData: (k: string) => data.get(k) ?? '',
      } as unknown as DataTransfer;
      const preventDefault = vi.fn();
      const event = {
        dataTransfer,
        preventDefault,
        target: cm.contentDOM,
        clientX: 12,
        clientY: 9,
      } as unknown as DragEvent;
      try {
        service.deferDrop(dataTransfer, document, {
          file: source,
          resolve: async () => (mode === 'slow' ? annotation('12R') : item),
          renderArea: render,
        });
        expect(render).not.toHaveBeenCalled();
        if (mode === 'cancel') document.dispatchEvent(new Event('dragend'));
        service.drop(event, view.editor, view);
        if (mode === 'cancel') {
          expect(preventDefault).not.toHaveBeenCalled();
          expect(render).not.toHaveBeenCalled();
          return;
        }
        if (mode === 'stale') {
          cm.dispatch({ changes: { from: 0, insert: 'new text' } });
          await vi.waitFor(() => {
            expect(onFailure).toHaveBeenCalledOnce();
          });
          expect(render).not.toHaveBeenCalled();
          expect(replaceRange).not.toHaveBeenCalled();
          return;
        }
        await vi.waitFor(() => {
          expect(replaceRange).toHaveBeenCalledOnce();
        });
        expect(replaceRange.mock.calls[0]?.[0]).toContain(
          mode === 'slow' ? 'useful quote' : '![[Clip 2.png]]',
        );
        expect(render).toHaveBeenCalledTimes(mode === 'slow' ? 0 : 1);
      } finally {
        service.clearDrop();
        cm.destroy();
      }
    },
  );

  it('reports the saved PNG path if the clipboard is unavailable', async () => {
    const { service, source, render, writeText, onFailure } = imageFixture('{{image}}');
    writeText.mockRejectedValueOnce(new Error('Clipboard busy'));
    await service.copyAnnotation(item, source, undefined, render);
    expect(onFailure.mock.calls[0]?.[0].cause).toHaveProperty(
      'message',
      expect.stringContaining('Books/Clip 2.png'),
    );
  });

  it('cancels the insert if the note changes before PNG creation', async () => {
    const { service, source, render, note, replaceRange, onFailure } = imageFixture();
    service.insertAnnotationIntoActiveMarkdown(item, source, document, render);
    note.path = 'Other/Note.md';
    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledOnce();
    });
    expect(source.vault.getFileByPath('Books/Clip 2.png')).toBeNull();
    expect(replaceRange).not.toHaveBeenCalled();
  });

  it('writes the original PNG to a unique attachment path relative to the PDF', async () => {
    const { service, source, render, getAvailablePathForAttachment } = imageFixture();
    const saved = await service.transferAreaImage(item, source, 'save', { doc: document, render });
    expect(getAvailablePathForAttachment).toHaveBeenCalledWith(
      expect.stringMatching(/Book.*2\.png$/u),
      source.path,
    );
    if (saved === null) throw new Error('Missing PNG');
    expect(saved.path).toBe('Books/Clip 2.png');
    expect([...new Uint8Array(await source.vault.readBinary(saved))]).toEqual([
      0x89, 0x50, 0x4e, 0x47,
    ]);
    await expect(
      service.transferAreaImage(item, source, 'save', { doc: document, render }),
    ).rejects.toThrow(/exists/u);
  });

  it('embeds a PNG with a non-embedded source backlink in the sole open note', async () => {
    const { service, source, render, note, replaceRange, getAvailablePathForAttachment } =
      imageFixture();
    const destination = await service.transferAreaImage(item, source, 'insert', {
      doc: document,
      render,
    });
    expect(destination).toBe(note);
    expect(getAvailablePathForAttachment).toHaveBeenCalledWith(expect.any(String), note.path);
    expect(replaceRange).toHaveBeenCalledWith(
      '![[Clip 2.png]]\n[[Book.pdf#page=2&annotation=12R|Book, p. 2]]',
      { line: 1, ch: 2 },
    );
  });

  it('skips rendering when no single note is available or the area has no stable ID', async () => {
    const { service, source, render, leaves, view } = imageFixture();
    const legacy = { ...item, identity: { kind: 'legacy', fingerprint: 'runtime' } } as const;
    await expect(
      service.transferAreaImage(legacy, source, 'insert', { doc: document, render }),
    ).rejects.toThrow(/save/iu);
    leaves.push({ view });
    await expect(
      service.transferAreaImage(item, source, 'insert', { doc: document, render }),
    ).rejects.toThrow(/note/iu);
    leaves.length = 0;
    await expect(
      service.transferAreaImage(item, source, 'insert', { doc: document, render }),
    ).rejects.toThrow(/note/iu);
    expect(render).not.toHaveBeenCalled();
  });

  it('never inserts into a replacement note during rendering', async () => {
    const { service, source, render, view, replaceRange } = imageFixture();
    const result = service.transferAreaImage(item, source, 'insert', { doc: document, render });
    view.file = source;
    await expect(result).rejects.toThrow(/note/iu);
    expect(replaceRange).not.toHaveBeenCalled();
    expect(source.vault.getFileByPath('Books/Clip 2.png')).toBeNull();
  });

  it('reports the saved attachment path if the destination changes during the vault write', async () => {
    const { service, source, render, view, replaceRange } = imageFixture();
    const ref = source.vault.on('create', () => {
      view.file = null;
    });
    try {
      await expect(
        service.transferAreaImage(item, source, 'insert', { doc: document, render }),
      ).rejects.toThrow(/Books\/Clip 2\.png/u);
      expect(replaceRange).not.toHaveBeenCalled();
      expect(source.vault.getFileByPath('Books/Clip 2.png')).not.toBeNull();
    } finally {
      source.vault.offref(ref);
    }
  });

  it('does not silently insert into the most recent note of another window', async () => {
    const { service, source, render, view, getMostRecentLeaf } = imageFixture();
    getMostRecentLeaf.mockReturnValue({ view } as unknown as WorkspaceLeaf);
    const doc = document.implementation.createHTMLDocument();
    await expect(
      service.transferAreaImage(item, source, 'insert', { doc, render }),
    ).rejects.toThrow(/note/iu);
    expect(render).not.toHaveBeenCalled();
  });

  it('initiates a clipboard write within the gesture in the reader window, without creating an attachment', async () => {
    const { service, source, render, getAvailablePathForAttachment } = imageFixture();
    let data: Promise<Blob> | undefined;
    const write = vi.fn(async () => undefined);
    const doc = {
      defaultView: {
        ClipboardItem: class {
          constructor(payload: Record<string, Promise<Blob>>) {
            data = payload['image/png'];
          }
        },
        navigator: { clipboard: { write } },
      },
    } as unknown as Document;
    const copied = service.transferAreaImage(item, source, 'copy', { doc, render });
    expect(write).toHaveBeenCalledOnce();
    await expect(copied).resolves.toBeNull();
    expect((await data)?.type).toBe('image/png');
    expect(getAvailablePathForAttachment).not.toHaveBeenCalled();
    await expect(
      service.transferAreaImage(item, source, 'copy', {
        doc: document.implementation.createHTMLDocument(),
        render,
      }),
    ).rejects.toThrow(/clipboard/iu);
  });
});
it('links a book highlight by UUID with no invented page', () => {
  const id = 'a5ee4561-0631-4056-81b2-0fc5bd854666';
  const mark: DocumentAnnotation = {
    ...annotation(id),
    anchor: {
      kind: 'reflowable-text',
      location: { coordinateSpace: 'text', section: 3, address: `mark:${id}` },
      selector: { exact: 'words', prefix: '', suffix: '' },
      progression: null,
    },
  };
  const reference = parseAnnotationHref(`#annotation=${id}`);
  expect(reference).toEqual({ id });
  expect(annotationLinkTarget(mark)).toEqual({ href: `#annotation=${id}` });
  expect(resolveAnnotationHref({ id }, [mark])).toEqual({ status: 'resolved', annotation: mark });
});
