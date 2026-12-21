import { MarkdownView, type FileManager, type TFile, type WorkspaceLeaf } from 'obsidian';
import { App, TFile as MockTFile } from 'obsidian-test-mocks/obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentAnnotation } from '../document-core/annotations.js';
import { asAnnotationId } from '../document-core/annotations.js';
import { DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE } from '../settings.js';
import {
  AnnotationTransferService,
  applyAnnotationTransfer,
  buildAnnotationHref,
  buildAnnotationTransfer,
  parseAnnotationHref,
  resolveAnnotationHref,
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
  it('builds and parses the canonical encoded id/page/geometry subpath', () => {
    const href = buildAnnotationHref(annotation('12 R'));
    expect(href).toBe(
      '#annotation=12%20R&page=2&fingerprint=highlight%3Arectangle%3A10%2C20%2C30%2C4',
    );
    expect(parseAnnotationHref(href)).toEqual({
      id: '12 R',
      page: 2,
      fingerprint: 'highlight:rectangle:10,20,30,4',
    });
    expect(parseAnnotationHref('#annotation=x&page=0&fingerprint=y')).toBeNull();
    expect(parseAnnotationHref('#annotation=&page=1&fingerprint=y')).toBeNull();
    expect(parseAnnotationHref('#annotation=%E0%A4%A&page=1&fingerprint=x')).toBeNull();
  });

  it('refuses deep links and transfer payloads until PDF.js has committed a stable id', () => {
    const pending = {
      ...annotation('pending'),
      identity: { kind: 'legacy', fingerprint: 'draft' },
    } satisfies DocumentAnnotation;
    expect(() => buildAnnotationHref(pending)).toThrow(/save.*annotation/iu);
    expect(() =>
      buildAnnotationTransfer(pending, file(), '{{link}}', {
        fileManager: { generateMarkdownLink: vi.fn() },
        sourcePath: 'Books/Book.pdf',
      }),
    ).toThrow(/save.*annotation/iu);
  });

  it('uses committed id first, then only a unique page and geometry fallback', () => {
    const original = annotation('12R');
    const renumbered = annotation('99R');
    const href = buildAnnotationHref(original);
    const reference = parseAnnotationHref(href);
    if (reference === null) throw new Error('Expected valid annotation href.');
    expect(resolveAnnotationHref(reference, [original, renumbered])).toMatchObject({
      status: 'resolved',
      annotation: original,
      matchedBy: 'id',
    });
    expect(resolveAnnotationHref(reference, [renumbered])).toMatchObject({
      status: 'resolved',
      annotation: renumbered,
      matchedBy: 'geometry',
    });
    expect(resolveAnnotationHref(reference, [renumbered, annotation('100R')])).toMatchObject({
      status: 'ambiguous',
    });
    expect(resolveAnnotationHref(reference, [annotation('x', 4, 80)])).toMatchObject({
      status: 'unresolved',
    });
  });

  it('generates user-style links, safely renders the template, and sets both drag MIME types', () => {
    const generateMarkdownLink = vi.fn(
      (_file: TFile, _source: string, _subpath?: string) =>
        '[[Book.pdf#annotation=12R&page=2&fingerprint=f]]',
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
    expect(subpath).toMatch(/^#annotation=/u);
    expect(transfer.markdown).toContain('![[Book.pdf#annotation=12R');
    expect(transfer.markdown).toContain('A ]\\]> useful quote');
    expect(transfer.markdown).toContain('Comment \\{{quote\\}}');
    expect(transfer.plain).toContain('A ]]> useful quote');

    const values = new Map<string, string>();
    applyAnnotationTransfer({ setData: (type, value) => values.set(type, value) }, transfer);
    expect(values.get('text/plain')).toBe(transfer.plain);
    expect(values.get('text/markdown')).toBe(transfer.markdown);
  });

  it.each([
    '[[Book.pdf#annotation=12R&page=2]]',
    '[Book.pdf](Books/Book.pdf#annotation=12R&page=2)',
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
    expect(transfer.markdown).toContain(generated.startsWith('!') ? generated : `!${generated}`);
    expect(transfer.markdown).not.toContain('[Open annotation](');
  });

  it('uses the focused reader window for quote and link writes', async () => {
    const main = vi.fn(async () => {
      throw new Error('Window is not focused');
    });
    const writeText = vi.fn(async () => undefined);
    const doc = { defaultView: { navigator: { clipboard: { writeText } } } } as unknown as Document;
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: vi.fn() },
      workspace: { activeEditor: null, getMostRecentLeaf: () => null },
      clipboard: { writeText: main },
      template: () => '',
      onFailure: vi.fn(),
    });
    await service.copyAnnotationQuote(annotation('12R'), file(), doc);
    await service.copyAnnotationLink(annotation('12R'), file(), doc);
    expect(main).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it('copies and inserts through public clipboard/workspace editor APIs with one failure boundary', async () => {
    const replaceRange = vi.fn();
    const focus = vi.fn();
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    const failures: string[] = [];
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink: () => '[[Book.pdf#annotation=12R]]' },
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
    await service.copyAnnotationQuote(annotation('12R'), file());
    expect(writeText).toHaveBeenLastCalledWith('A ]]> useful quote');
    await service.copyAnnotationQuote({ ...annotation('12R'), selectedText: null }, file());
    expect(writeText).toHaveBeenCalledOnce();
    await service.copyAnnotationLink(annotation('12R'), file());
    service.insertAnnotationIntoActiveMarkdown(annotation('12R'), file());
    const copied = writeText.mock.calls[writeText.mock.calls.length - 1]?.[0] ?? '';
    expect(copied).toMatch(
      /^\[\[Books\/Book\.pdf#annotation=12R&page=2&fingerprint=~[a-z0-9]+\|Book · p\. 2\]\]$/u,
    );
    const ref = parseAnnotationHref(copied.slice(copied.indexOf('#'), copied.indexOf('|')));
    if (ref === null) throw new Error('Expected compact link.');
    expect(resolveAnnotationHref(ref, [annotation('renumbered')])).toMatchObject({
      matchedBy: 'geometry',
    });
    expect(resolveAnnotationHref(ref, [annotation('other', 1, 14)])).toMatchObject({
      status: 'unresolved',
    });
    expect(replaceRange).toHaveBeenCalledWith(expect.stringContaining('![[Book.pdf'), {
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

  it('uses a target-independent vault-absolute wiki link for clipboard and drag payloads', async () => {
    const writeText = vi.fn(async () => undefined);
    const generateMarkdownLink = vi.fn(() => '[Book](../Books/Book.pdf)');
    const service = new AnnotationTransferService({
      fileManager: { generateMarkdownLink },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf: () => null,
      },
      clipboard: { writeText },
      template: () => '{{link}}',
      onFailure: vi.fn(),
    });
    const pdf = file();
    expect(service.build(annotation('12R'), pdf).markdown).toContain(
      '![[Books/Book.pdf#annotation=',
    );
    await service.copyAnnotationLink(annotation('12R'), pdf);
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('[[Books/Book.pdf#annotation='));
    expect(generateMarkdownLink).not.toHaveBeenCalled();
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
      expect.stringMatching(/^#annotation=/u),
    );
    expect(replaceRange).toHaveBeenCalledWith(
      expect.stringContaining('![Book PDF](../Books/Book.pdf)'),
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
      fileManager: { generateMarkdownLink: () => '[[Book.pdf#annotation=12R]]' },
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

  it('covers every geometry fingerprint and legacy/reflowable identity branch', () => {
    const point = {
      ...annotation('point', 0, 0),
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: { kind: 'point', point: { x: 1.23456, y: 2 } },
      },
    } satisfies DocumentAnnotation;
    const quadrilaterals = {
      ...annotation('quad', 0, 0),
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: {
          kind: 'quadrilaterals',
          quadrilaterals: [
            {
              topLeft: { x: 1, y: 2 },
              topRight: { x: 3, y: 4 },
              bottomLeft: { x: 5, y: 6 },
              bottomRight: { x: 7, y: 8 },
            },
          ],
        },
      },
    } satisfies DocumentAnnotation;
    const ink = {
      ...annotation('ink', 0, 0),
      anchor: {
        kind: 'fixed-page',
        pageIndex: 0,
        coordinateSpace: 'page-points-top-left',
        geometry: {
          kind: 'ink',
          paths: [
            [
              { x: 1, y: 2 },
              { x: 3, y: 4 },
            ],
          ],
        },
      },
    } satisfies DocumentAnnotation;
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
    expect([point, quadrilaterals, ink].map(buildAnnotationHref)).toEqual([
      '#annotation=point&page=1&fingerprint=highlight%3Apoint%3A1.2346%2C2',
      '#annotation=quad&page=1&fingerprint=highlight%3Aquadrilaterals%3A1%2C2%2C3%2C4%2C5%2C6%2C7%2C8',
      '#annotation=ink&page=1&fingerprint=highlight%3Aink%3A1%2C2%3B3%2C4',
    ]);
    expect(() => buildAnnotationHref(legacy)).toThrow(/save.*annotation/iu);
    expect(() => buildAnnotationHref(stableReflowable)).toThrow(/fixed-page.*annotation/iu);
  });

  it('rejects incomplete hrefs and reports duplicate ids without reaching fallback', () => {
    expect(parseAnnotationHref('annotation=x&page=1')).toBeNull();
    expect(parseAnnotationHref('annotation=x&fingerprint=f')).toBeNull();
    expect(parseAnnotationHref('page=1&fingerprint=f')).toBeNull();
    expect(parseAnnotationHref('annotation=x&page=no&fingerprint=f')).toBeNull();
    const reference = { id: 'same', page: 1, fingerprint: 'point:0,0' };
    expect(
      resolveAnnotationHref(reference, [annotation('same'), annotation('same')]),
    ).toMatchObject({ status: 'ambiguous' });
  });

  it('uses build without an active editor, preserves an already embedded link, and deduplicates failures', async () => {
    const failures: string[] = [];
    const generateMarkdownLink = vi.fn(() => '![[Book.pdf#annotation=x]]');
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
      '![[Books/Book.pdf#annotation=x&page=1&fingerprint=highlight%3Arectangle%3A10%2C20%2C30%2C4]]',
    );
    await service.copyAnnotationLink(annotation('x'), file());
    await service.copyAnnotationLink(annotation('x'), file());
    expect(failures).toEqual(['copy']);
  });
});

describe('area image transfers', () => {
  const item: DocumentAnnotation = { ...annotation('12R'), type: 'area', selectedText: null };

  function imageFixture() {
    const source = file();
    const replaceRange = vi.fn();
    const note = { path: 'Books/Study.md' };
    const editor = { getCursor: () => ({ line: 1, ch: 2 }), replaceRange };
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
        generateMarkdownLink: (target, _source, href) => `![[${target.name}${href ?? ''}]]`,
      },
      workspace: {
        activeEditor: null,
        getMostRecentLeaf,
        getLeavesOfType: () => leaves as unknown as WorkspaceLeaf[],
      },
      clipboard: { writeText: vi.fn() },
      template: () => '',
      onFailure: vi.fn(),
    });
    const render = vi.fn(
      async () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
    );
    return {
      source,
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
      expect.stringMatching(
        /^!\[\[Clip 2\.png\]\]\n+\[\[Book\.pdf#annotation=12R&page=2&fingerprint=~[a-z0-9]+\]\]/u,
      ),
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
