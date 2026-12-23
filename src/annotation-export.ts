import { Notice, TFile, normalizePath, type App, type TAbstractFile, type Vault } from 'obsidian';
import type {
  AnnotationAnchor,
  AnnotationExportRecord,
  AnnotationGeometry,
  AnnotationIdentity,
  DocumentAnnotation,
} from './document-core/annotations.js';
import { isMarkupTool } from './document-core/annotations.js';
import {
  annotationWithAttachment,
  buildAnnotationTransfer,
  renderAnnotationMarkdown,
  type AnnotationTransferContext,
  type AreaRenderer,
} from './reader/annotation-transfer.js';
import { ChoiceModal } from './reader/choice-modal.js';
import { ownerWindow } from './reader/owner-dom.js';
import type { AnnotationPaletteEntry } from './settings.js';

export type AnnotationExportFormat = 'markdown' | 'json-v1';

export interface AnnotationExportChoice {
  readonly format: AnnotationExportFormat;
  readonly destination: string;
  readonly overwrite: boolean;
}

export interface AnnotationExportRequest extends AnnotationExportChoice {
  readonly vault: Pick<Vault, 'getAbstractFileByPath' | 'create' | 'modify' | 'read'>;
  readonly fileManager: AnnotationTransferContext['fileManager'];
  readonly renderArea?: AreaRenderer | undefined;
  readonly source: TFile;
  readonly records: readonly AnnotationExportRecord[];
  readonly template: string;
  readonly palette?: readonly AnnotationPaletteEntry[] | undefined;
}

export type AnnotationExportErrorCode =
  | 'invalid-destination'
  | 'destination-exists'
  | 'destination-not-file'
  | 'lookup-failed'
  | 'format-failed'
  | 'write-failed'
  | 'verification-failed';

interface AnnotationExportErrorOptions {
  readonly code: AnnotationExportErrorCode;
  readonly destination: string;
  readonly format: AnnotationExportFormat;
  readonly message: string;
  readonly cause?: unknown;
}

export class AnnotationExportError extends Error {
  readonly code: AnnotationExportErrorCode;
  readonly destination: string;
  readonly format: AnnotationExportFormat;
  readonly cause?: unknown;

  constructor(options: AnnotationExportErrorOptions) {
    super(options.message);
    this.name = 'AnnotationExportError';
    this.code = options.code;
    this.destination = options.destination;
    this.format = options.format;
    this.cause = options.cause;
  }
}

export async function exportAnnotations(request: AnnotationExportRequest): Promise<TFile> {
  const destination = safeExportDestination(request.destination, request.format);
  const existing = lookupExportDestination(request.vault, destination, request.format);
  if (existing !== null && !(existing instanceof TFile))
    throw new AnnotationExportError({
      code: 'destination-not-file',
      destination,
      format: request.format,
      message: `The annotation export destination is not a file: ${destination}`,
    });
  if (existing !== null && !request.overwrite)
    throw new AnnotationExportError({
      code: 'destination-exists',
      destination,
      format: request.format,
      message: `The annotation export already exists: ${destination}`,
    });
  return saveExport(request, destination, existing);
}

async function saveExport(
  request: AnnotationExportRequest,
  destination: string,
  existing: TFile | null,
): Promise<TFile> {
  const paths: string[] = [];
  const target: ExportTarget = { file: existing };
  const render = request.renderArea;
  if (
    existing !== null &&
    request.format === 'markdown' &&
    render !== undefined &&
    request.records.some(({ annotation }) => annotation.type === 'area')
  )
    target.original = await request.vault.read(existing);
  // Obsidian resolves relative attachment folders only for notes that exist.
  const renderArea =
    render === undefined
      ? undefined
      : async (area: DocumentAnnotation) => {
          const png = await render(area);
          if (target.file === null) await reserveExport(request, destination, target);
          checkDestination(request, destination, target.file);
          return png;
        };
  try {
    const content = await renderExport({ ...request, renderArea }, destination, paths);
    return await writeExport(request, destination, target, content);
  } catch (cause) {
    if (existing === null && target.file !== null)
      await discardEmptyExport(target.file, destination, request.fileManager);
    if (paths.length > 0) {
      new Notice(`Export interrupted. Saved attachments in the vault: ${paths.join(', ')}`);
    }
    throw cause;
  }
}

interface ExportTarget {
  file: TFile | null;
  original?: string;
}

async function reserveExport(
  request: AnnotationExportRequest,
  destination: string,
  target: ExportTarget,
): Promise<void> {
  target.file = await request.vault.create(destination, '');
  target.original = '';
}

function checkDestination(
  request: AnnotationExportRequest,
  destination: string,
  file: TFile | null,
): void {
  if (file?.path !== destination || request.vault.getAbstractFileByPath(destination) !== file)
    throw new Error('The destination note changed.');
}

async function discardEmptyExport(
  file: TFile,
  destination: string,
  manager: AnnotationExportRequest['fileManager'],
): Promise<void> {
  try {
    if (
      file.vault.getFileByPath(destination) === file &&
      file.stat.size === 0 &&
      (await file.vault.read(file)) === ''
    )
      await manager.trashFile?.(file);
  } catch (cause) {
    console.error('[abyss-documents] Could not remove empty annotation export', {
      destination,
      cause,
    });
  }
}

async function writeExport(
  request: AnnotationExportRequest,
  destination: string,
  { file: existing, original }: ExportTarget,
  content: string,
): Promise<TFile> {
  let artifact: TFile;
  try {
    if (existing === null) artifact = await request.vault.create(destination, content);
    else {
      checkDestination(request, destination, existing);
      if (original === undefined) await request.vault.modify(existing, content);
      else
        await existing.vault.process(existing, (current) => {
          checkDestination(request, destination, existing);
          if (current !== original) throw new Error('The destination note changed.');
          return content;
        });
      artifact = existing;
    }
  } catch (cause) {
    throw new AnnotationExportError({
      code: 'write-failed',
      destination,
      format: request.format,
      message: `Could not write the ${request.format} annotation export to ${destination}.`,
      cause,
    });
  }
  try {
    if ((await request.vault.read(artifact)) !== content)
      throw new Error('The exported content did not match the committed vault file.');
  } catch (cause) {
    throw new AnnotationExportError({
      code: 'verification-failed',
      destination,
      format: request.format,
      message: `Could not verify the ${request.format} annotation export at ${destination}.`,
      cause,
    });
  }
  return artifact;
}

export function proposedAnnotationExportPath(
  source: TFile,
  format: AnnotationExportFormat,
): string {
  const slash = source.path.lastIndexOf('/');
  const folder = slash < 0 ? '' : source.path.slice(0, slash + 1);
  const extension = format === 'markdown' ? 'md' : 'json';
  return `${folder}${source.basename}.annotations.${extension}`;
}

export class AnnotationExportModal extends ChoiceModal<AnnotationExportChoice | null> {
  private format: AnnotationExportFormat = 'markdown';

  constructor(
    app: App,
    private readonly vault: Pick<Vault, 'getAbstractFileByPath'>,
    private readonly source: TFile,
  ) {
    super(app, null);
  }

  override onOpen(): void {
    this.setTitle('Export annotations');
    this.contentEl.empty();
    const owner = ownerWindow(this.contentEl);
    const formatLabel = owner.createEl('label');
    formatLabel.className = 'abyss-reader-dialog-field';
    formatLabel.textContent = 'Format';
    const format = owner.createEl('select');
    format.setAttribute('aria-label', 'Export format');
    const markdownOption = owner.createEl('option');
    markdownOption.textContent = 'Markdown';
    markdownOption.value = 'markdown';
    const jsonOption = owner.createEl('option');
    jsonOption.textContent = 'JSON (version 1)';
    jsonOption.value = 'json-v1';
    format.append(markdownOption, jsonOption);
    format.value = this.format;
    const pathLabel = owner.createEl('label');
    pathLabel.className = 'abyss-reader-dialog-field';
    pathLabel.textContent = 'Vault destination';
    const path = owner.createEl('input');
    path.type = 'text';
    path.setAttribute('aria-label', 'Vault destination');
    path.value = proposedAnnotationExportPath(this.source, this.format);
    format.addEventListener('change', () => {
      this.format = format.value === 'json-v1' ? 'json-v1' : 'markdown';
      path.value = proposedAnnotationExportPath(this.source, this.format);
    });
    const actions = this.actions(
      this.button('Export', 'export', () => {
        this.confirm(path.value);
      }),
    );
    formatLabel.append(format);
    pathLabel.append(path);
    this.contentEl.append(formatLabel, pathLabel, actions);
    path.focus();
  }

  private confirm(destinationValue: string): void {
    let destination: string;
    try {
      destination = safeExportDestination(destinationValue, this.format);
    } catch (cause) {
      this.renderInlineError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    let existing: TAbstractFile | null;
    try {
      existing = lookupExportDestination(this.vault, destination, this.format);
    } catch (cause) {
      this.renderInlineError('Could not check the export destination. Try again.');
      console.error('[abyss-documents] Failed to inspect annotation export destination', {
        destination,
        format: this.format,
        cause,
      });
      return;
    }
    if (existing !== null && !(existing instanceof TFile)) {
      this.renderInlineError(`The export destination is not a file: ${destination}`);
      return;
    }
    if (existing !== null) {
      this.renderOverwriteConfirmation(destination);
      return;
    }
    this.complete({ format: this.format, destination, overwrite: false });
  }

  private renderOverwriteConfirmation(destination: string): void {
    this.warning(`${destination} already exists. Replace it?`, [
      {
        label: 'Overwrite',
        action: 'confirm-overwrite',
        value: { format: this.format, destination, overwrite: true },
      },
    ]);
  }

  private renderInlineError(message: string): void {
    let alert = this.contentEl.querySelector<HTMLElement>('[role="alert"]');
    alert ??= ownerWindow(this.contentEl).createEl('p');
    alert.setAttribute('role', 'alert');
    alert.textContent = message;
    this.contentEl.prepend(alert);
  }
}

export interface AnnotationExportFlowOptions {
  readonly app: App;
  readonly vault: AnnotationExportRequest['vault'];
  readonly fileManager: AnnotationExportRequest['fileManager'];
  readonly template: () => string;
  readonly palette?: () => readonly AnnotationPaletteEntry[];
  readonly choose?: (
    source: TFile,
    proposed: AnnotationExportChoice,
  ) => Promise<AnnotationExportChoice | null>;
}

export class AnnotationExportFlow {
  private lastFailureKey: string | null = null;

  constructor(private readonly options: AnnotationExportFlowOptions) {}

  async run(
    source: TFile,
    records: readonly AnnotationExportRecord[],
    renderArea?: AreaRenderer,
  ): Promise<TFile | null> {
    const proposed: AnnotationExportChoice = {
      format: 'markdown',
      destination: proposedAnnotationExportPath(source, 'markdown'),
      overwrite: false,
    };
    const choice = await (this.options.choose?.(source, proposed) ?? this.choose(source));
    if (choice === null) return null;
    try {
      const artifact = await exportAnnotations({
        ...choice,
        vault: this.options.vault,
        fileManager: this.options.fileManager,
        source,
        records,
        renderArea,
        template: this.options.template(),
        palette: this.options.palette?.(),
      });
      this.lastFailureKey = null;
      return artifact;
    } catch (cause) {
      const failure = asExportError(cause, choice);
      const key = `${failure.code}\u0000${failure.format}\u0000${failure.destination}\u0000${failure.message}`;
      if (key !== this.lastFailureKey) {
        this.lastFailureKey = key;
        new Notice(`Could not export annotations to ${failure.destination}.`);
        console.error('[abyss-documents] Failed to export PDF annotations', failure);
      }
      return null;
    }
  }

  private choose(source: TFile): Promise<AnnotationExportChoice | null> {
    const modal = new AnnotationExportModal(this.options.app, this.options.vault, source);
    const choice = modal.waitForChoice();
    modal.open();
    return choice;
  }
}

function safeExportDestination(value: string, format: AnnotationExportFormat): string {
  const raw = value.trim();
  if (
    raw.length === 0 ||
    raw.startsWith('/') ||
    raw.includes('\\') ||
    raw.includes('\u0000') ||
    raw.split('/').includes('..')
  )
    throw new AnnotationExportError({
      code: 'invalid-destination',
      destination: raw,
      format,
      message: 'Choose a safe vault-relative export destination.',
    });
  const destination = normalizePath(raw);
  const extension = format === 'markdown' ? '.md' : '.json';
  if (!destination.toLowerCase().endsWith(extension))
    throw new AnnotationExportError({
      code: 'invalid-destination',
      destination,
      format,
      message: `The ${format} export destination must end in ${extension}.`,
    });
  return destination;
}

function lookupExportDestination(
  vault: Pick<Vault, 'getAbstractFileByPath'>,
  destination: string,
  format: AnnotationExportFormat,
): TAbstractFile | null {
  try {
    return vault.getAbstractFileByPath(destination);
  } catch (cause) {
    throw new AnnotationExportError({
      code: 'lookup-failed',
      destination,
      format,
      message: `Could not inspect the ${format} annotation export destination at ${destination}.`,
      cause,
    });
  }
}

async function renderExport(
  request: AnnotationExportRequest,
  destination: string,
  paths: string[],
): Promise<string> {
  try {
    if (request.format === 'json-v1') return renderJson(request.source, request.records);
    return await renderMarkdown(request, destination, paths);
  } catch (cause) {
    if (cause instanceof AnnotationExportError) throw cause;
    throw new AnnotationExportError({
      code: 'format-failed',
      destination,
      format: request.format,
      message: `Could not format the ${request.format} annotation export for ${destination}.`,
      cause,
    });
  }
}

export type AnnotationTypeJsonV1 =
  | 'area'
  | 'strikeout'
  | 'rectangle'
  | 'ellipse'
  | 'arrow'
  | 'highlight'
  | 'underline'
  | 'ink'
  | 'text-note'
  | 'free-text'
  | 'unsupported';

interface AnnotationJsonV1 {
  readonly identity: AnnotationIdentityJsonV1;
  readonly type: AnnotationTypeJsonV1;
  readonly externalType: string | null;
  readonly anchor: AnnotationAnchorJsonV1;
  readonly color: string | null;
  readonly selectedText: string | null;
  readonly author: string;
  readonly createdAt: string | null;
  readonly modifiedAt: string | null;
  readonly comment: string;
  readonly tags: readonly string[];
  readonly links: readonly string[];
}

type AnnotationIdentityJsonV1 =
  | { readonly kind: 'stable'; readonly id: string }
  | { readonly kind: 'legacy'; readonly fingerprint: string };

type AnnotationAnchorJsonV1 =
  | {
      readonly kind: 'fixed-page';
      readonly pageIndex: number;
      readonly coordinateSpace: 'page-points-top-left';
      readonly geometry: AnnotationGeometryJsonV1;
    }
  | {
      readonly kind: 'reflowable-text';
      readonly selector: {
        readonly exact: string;
        readonly prefix: string;
        readonly suffix: string;
      };
      readonly progression: number | null;
    };

type AnnotationGeometryJsonV1 =
  | { readonly kind: 'point'; readonly point: PointJsonV1 }
  | {
      readonly kind: 'rectangle';
      readonly rectangle: PointJsonV1 & { readonly width: number; readonly height: number };
    }
  | {
      readonly kind: 'quadrilaterals';
      readonly quadrilaterals: ReadonlyArray<{
        readonly bottomLeft: PointJsonV1;
        readonly bottomRight: PointJsonV1;
        readonly topLeft: PointJsonV1;
        readonly topRight: PointJsonV1;
      }>;
    }
  | { readonly kind: 'ink'; readonly paths: ReadonlyArray<readonly PointJsonV1[]> };

interface PointJsonV1 {
  readonly x: number;
  readonly y: number;
}

function renderJson(source: TFile, records: readonly AnnotationExportRecord[]): string {
  const first = records[0];
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      document: {
        path: source.path,
        fingerprint: first?.documentFingerprint ?? '',
      },
      annotations: records.map(({ annotation }) => annotationJsonV1(annotation)),
    },
    null,
    2,
  )}\n`;
}

async function renderMarkdown(
  request: AnnotationExportRequest,
  destination: string,
  paths: string[],
): Promise<string> {
  const blocks: string[] = [];
  for (const { annotation } of request.records) {
    const block = await renderMarkdownAnnotation(annotation, request, destination, paths);
    if (block.trim().length > 0) blocks.push(block);
  }
  if (blocks.length === 0)
    throw new AnnotationExportError({
      code: 'format-failed',
      destination,
      format: request.format,
      message: 'The annotation template produced no content. Check the template and try again.',
    });
  return blocks
    .map((block, index) => (index === blocks.length - 1 ? block : block.trimEnd()))
    .join('\n\n---\n\n');
}

async function renderMarkdownAnnotation(
  annotation: DocumentAnnotation,
  request: AnnotationExportRequest,
  destination: string,
  paths: string[],
): Promise<string> {
  if (
    annotation.identity.kind !== 'stable' ||
    annotation.identity.linkId === null ||
    annotation.anchor.kind !== 'fixed-page'
  ) {
    const page =
      annotation.anchor.kind === 'fixed-page' ? `, page ${annotation.anchor.pageIndex + 1}` : '';
    return renderAnnotationMarkdown(
      annotation,
      request.template,
      `Source: ${request.source.name}${page}`,
      { file: request.source, palette: request.palette },
    );
  }
  const context = {
    fileManager: request.fileManager,
    sourcePath: destination,
    palette: request.palette,
  };
  if (annotation.type === 'area' && request.renderArea !== undefined)
    return annotationWithAttachment(annotation, request.source, request.template, {
      ...context,
      renderArea: request.renderArea,
      saved: (path) => paths.push(path),
    });
  return buildAnnotationTransfer(annotation, request.source, request.template, context).markdown;
}

function annotationJsonV1(annotation: DocumentAnnotation): AnnotationJsonV1 {
  return Object.freeze({
    identity: identityJsonV1(annotation.identity),
    type: annotationTypeJsonV1(annotation.type),
    externalType: annotation.externalType ?? null,
    anchor: anchorJsonV1(annotation.anchor),
    color: annotation.color,
    selectedText: annotation.selectedText,
    author: annotation.author,
    createdAt: annotation.createdAt,
    modifiedAt: annotation.modifiedAt,
    comment: annotation.comment,
    tags: Object.freeze([...annotation.tags]),
    links: Object.freeze([...annotation.links]),
  });
}

function annotationTypeJsonV1(type: DocumentAnnotation['type']): AnnotationTypeJsonV1 {
  if (isMarkupTool(type)) return type;
  switch (type) {
    case 'highlight':
    case 'ink':
    case 'free-text':
    case 'unsupported':
      return type;
    default:
      return rejectFutureAnnotationType(type);
  }
}

function rejectFutureAnnotationType(type: never): never {
  throw new TypeError(`Annotation type is not supported by JSON-v1: ${String(type)}`);
}

function identityJsonV1(identity: AnnotationIdentity): AnnotationIdentityJsonV1 {
  return identity.kind === 'stable'
    ? Object.freeze({ kind: identity.kind, id: identity.id })
    : Object.freeze({ kind: identity.kind, fingerprint: identity.fingerprint });
}

function anchorJsonV1(anchor: AnnotationAnchor): AnnotationAnchorJsonV1 {
  if (anchor.kind === 'fixed-page')
    return Object.freeze({
      kind: anchor.kind,
      pageIndex: anchor.pageIndex,
      coordinateSpace: anchor.coordinateSpace,
      geometry: geometryJsonV1(anchor.geometry),
    });
  return Object.freeze({
    kind: anchor.kind,
    selector: Object.freeze({ ...anchor.selector }),
    progression: anchor.progression,
  });
}

function geometryJsonV1(geometry: AnnotationGeometry): AnnotationGeometryJsonV1 {
  switch (geometry.kind) {
    case 'point':
      return Object.freeze({ kind: geometry.kind, point: pointJsonV1(geometry.point) });
    case 'rectangle':
      return Object.freeze({
        kind: geometry.kind,
        rectangle: Object.freeze({ ...geometry.rectangle }),
      });
    case 'quadrilaterals':
      return Object.freeze({
        kind: geometry.kind,
        quadrilaterals: Object.freeze(
          geometry.quadrilaterals.map((quadrilateral) =>
            Object.freeze({
              bottomLeft: pointJsonV1(quadrilateral.bottomLeft),
              bottomRight: pointJsonV1(quadrilateral.bottomRight),
              topLeft: pointJsonV1(quadrilateral.topLeft),
              topRight: pointJsonV1(quadrilateral.topRight),
            }),
          ),
        ),
      });
    case 'ink':
      return Object.freeze({
        kind: geometry.kind,
        paths: Object.freeze(
          geometry.paths.map((path) => Object.freeze(path.map((point) => pointJsonV1(point)))),
        ),
      });
  }
}

function pointJsonV1(point: PointJsonV1): PointJsonV1 {
  return Object.freeze({ x: point.x, y: point.y });
}

function asExportError(cause: unknown, choice: AnnotationExportChoice): AnnotationExportError {
  if (cause instanceof AnnotationExportError) return cause;
  return new AnnotationExportError({
    code: 'write-failed',
    destination: choice.destination,
    format: choice.format,
    message: `Could not export annotations to ${choice.destination}.`,
    cause,
  });
}
