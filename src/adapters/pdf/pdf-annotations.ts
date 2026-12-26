import type { PDFPageProxy } from 'pdfjs-dist/build/pdf.mjs';
import { parseAnnotationTokens } from '../../annotation-tokens.js';
import type {
  AnnotationCapabilities,
  AnnotationGeometry,
  AnnotationPoint,
  AnnotationType,
  DocumentAnnotation,
  MarkupTool,
  UtcTimestamp,
} from '../../document-core/annotations.js';
import {
  asAnnotationId,
  asUtcTimestamp,
  isConvertibleAnnotationType,
  isMarkupTool,
} from '../../document-core/annotations.js';
import { recordReaderPerformanceSample } from '../../reader-performance.js';

import { completeSpan, readSpan, type Span } from './pdf-markup-span.js';

interface SpanRow {
  readonly pageIndex: number;
  readonly abyssSpan: Span;
  readonly abyssKind: string;
  readonly color: string | null;
  readonly comment: string;
  readonly row: DocumentAnnotation;
}

type AnnotationBatch = (batch: readonly DocumentAnnotation[]) => void;

interface PdfAnnotationData {
  readonly abyssId?: unknown;
  readonly abyssKind?: unknown;
  readonly abyssQuote?: unknown;
  readonly abyssSpan?: unknown;
  readonly annotationType?: unknown;
  readonly color?: unknown;
  readonly contentsObj?: unknown;
  readonly creationDate?: unknown;
  readonly defaultAppearanceData?: { readonly fontColor?: unknown };
  readonly id?: unknown;
  readonly inkLists?: unknown;
  readonly isEditable?: unknown;
  readonly modificationDate?: unknown;
  readonly overlaidText?: unknown;
  readonly popupRef?: unknown;
  readonly quadPoints?: unknown;
  readonly rect?: unknown;
  readonly textContent?: unknown;
  readonly titleObj?: unknown;
}

const READ_ONLY = Object.freeze({
  available: false as const,
  reason: Object.freeze({
    code: 'document-read-only' as const,
    message: 'Browse annotations are a read-only projection of PDF bytes.',
  }),
});

const NO_CONVERSION = Object.freeze({
  available: false as const,
  reason: Object.freeze({
    code: 'lossy-conversion' as const,
    message: 'Annotation browsing never converts PDF annotations.',
  }),
});

const READ_ONLY_CAPABILITIES: AnnotationCapabilities = Object.freeze({
  geometry: READ_ONLY,
  comment: READ_ONLY,
  color: READ_ONLY,
  deletion: READ_ONLY,
  metadata: READ_ONLY,
  conversions: Object.freeze({ highlight: NO_CONVERSION, underline: NO_CONVERSION }),
});

const AVAILABLE = Object.freeze({ available: true as const });

const EDITABLE_CAPABILITIES: AnnotationCapabilities = Object.freeze({
  geometry: AVAILABLE,
  comment: AVAILABLE,
  color: AVAILABLE,
  deletion: AVAILABLE,
  metadata: AVAILABLE,
  conversions: Object.freeze({ highlight: NO_CONVERSION, underline: NO_CONVERSION }),
});

const TEXT_CAPABILITIES: AnnotationCapabilities = Object.freeze({
  ...EDITABLE_CAPABILITIES,
  conversions: Object.freeze({ highlight: AVAILABLE, underline: AVAILABLE, strikeout: AVAILABLE }),
});

// PDF.js writes both popup comments and FreeText captions to /Contents.
export const NO_FREE_TEXT_COMMENT = Object.freeze({
  available: false as const,
  reason: Object.freeze({
    code: 'unsupported-annotation' as const,
    message: 'A separate comment would replace the text of this annotation.',
  }),
});

const FREE_TEXT_CAPABILITIES = Object.freeze({
  ...EDITABLE_CAPABILITIES,
  comment: NO_FREE_TEXT_COMMENT,
  metadata: NO_FREE_TEXT_COMMENT,
});

type AnnotationPageError = (pageNumber: number, cause: unknown) => void;

const STRUCTURAL_ANNOTATION_TYPES = new Set([2, 16, 20, 21, 22, 24]);

const EXTERNAL_ANNOTATION_TYPES = new Map<number, string>([
  [4, 'Line'],
  [5, 'Square'],
  [6, 'Circle'],
  [7, 'Polygon'],
  [8, 'PolyLine'],
  [11, 'Squiggly'],
  [13, 'Stamp'],
  [14, 'Caret'],
  [17, 'File Attachment'],
  [18, 'Sound'],
  [19, 'Movie'],
  [23, 'TrapNet'],
  [25, '3D'],
  [26, 'Redaction'],
  [27, 'Rich Media'],
]);

export async function extractAnnotations(
  pdf: {
    readonly numPages: number;
    getPage(pageNumber: number): Promise<Pick<PDFPageProxy, 'getAnnotations' | 'view'>>;
  },
  signal: AbortSignal,
  onBatch: AnnotationBatch,
  onPageError: AnnotationPageError = () => undefined,
): Promise<void> {
  const spans = new Map<string, SpanRow[]>();
  let deadline = performance.now() + 50;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    let source: Awaited<ReturnType<typeof readPageAnnotations>>;
    try {
      source = await readPageAnnotations(pdf, pageNumber, signal);
    } catch (cause) {
      if (signal.aborted || isAbortFailure(cause)) throw cause;
      onPageError(pageNumber, cause);
      continue;
    }
    deadline = await extractPageAnnotations(source, pageNumber, {
      deadline,
      onBatch,
      signal,
      spans,
    });
  }
  flushSpans(spans, signal, onBatch);
}

function flushSpans(
  spans: Map<string, SpanRow[]>,
  signal: AbortSignal,
  onBatch: AnnotationBatch,
): void {
  for (const parts of spans.values()) {
    throwIfAborted(signal);
    const first = parts[0];
    if (first !== undefined && completeSpan(parts)) {
      onBatch([
        Object.freeze({
          ...first.row,
          selectedText: parts.map((p) => p.row.selectedText).join('\n'),
        }),
      ]);
    } else
      onBatch(
        parts.map(({ row }) => Object.freeze({ ...row, capabilities: READ_ONLY_CAPABILITIES })),
      );
  }
}

async function readPageAnnotations(
  pdf: Parameters<typeof extractAnnotations>[0],
  pageNumber: number,
  signal: AbortSignal,
): Promise<{
  readonly page: Pick<PDFPageProxy, 'getAnnotations' | 'view'>;
  readonly raw: PdfAnnotationData[];
}> {
  throwIfAborted(signal);
  const page = await pdf.getPage(pageNumber);
  throwIfAborted(signal);
  const raw = (await page.getAnnotations({ intent: 'display' })) as PdfAnnotationData[];
  return { page, raw };
}

async function extractPageAnnotations(
  source: Awaited<ReturnType<typeof readPageAnnotations>>,
  pageNumber: number,
  context: {
    readonly deadline: number;
    readonly spans: Map<string, SpanRow[]>;
    readonly onBatch: AnnotationBatch;
    readonly signal: AbortSignal;
  },
): Promise<number> {
  const { onBatch, signal } = context;
  let nextDeadline = context.deadline;
  let batch: DocumentAnnotation[] = [];
  let batchStartedAt = performance.now();
  for (const [index, annotation] of source.raw.entries()) {
    throwIfAborted(signal);
    if (!isStructuralAnnotation(annotation.annotationType)) {
      const pageIndex = pageNumber - 1;
      const row = mapPdfAnnotation(annotation, source.page, pageIndex, index);
      collectRow(context.spans, batch, { annotation, pageIndex, row });
    }
    if (performance.now() < nextDeadline) continue;
    if (batch.length > 0) flushBatch(batch, onBatch, batchStartedAt);
    batch = [];
    await yieldToMainThread(signal);
    batchStartedAt = performance.now();
    nextDeadline = batchStartedAt + 50;
  }
  if (batch.length > 0) flushBatch(batch, onBatch, batchStartedAt);
  throwIfAborted(signal);
  if (performance.now() < nextDeadline) return nextDeadline;
  await yieldToMainThread(signal);
  return performance.now() + 50;
}

function flushBatch(
  batch: readonly DocumentAnnotation[],
  onBatch: AnnotationBatch,
  startedAt: number,
): void {
  onBatch(batch);
  recordReaderPerformanceSample('extractionBatchMs', performance.now() - startedAt);
}

// PDF names (/NM) are unique within a page. Copying a page can preserve every name.
export function markupIdentity(name: string, pageIndex: number): string {
  return `${name}@${pageIndex}`;
}

function objectReference(id: unknown): string | null {
  // PDF.js also returns generated IDs for direct dictionaries without object references.
  return typeof id === 'string' && /^[1-9]\d*R(?:[1-9]\d*)?$/u.test(id) ? id : null;
}

function importedIdentity(
  source: PdfAnnotationData,
  pageIndex: number,
  annotationIndex: number,
): DocumentAnnotation['identity'] {
  const { id } = source;
  return typeof id === 'string' && id.length > 0
    ? Object.freeze({
        kind: 'stable' as const,
        id: asAnnotationId(id),
        ...(objectReference(id) === null ? { linkId: null } : {}),
      })
    : Object.freeze({
        kind: 'legacy' as const,
        fingerprint: `${pageIndex}:${annotationIndex}:${JSON.stringify(source.rect ?? null)}`,
      });
}

export function mapPdfAnnotation(
  source: PdfAnnotationData,
  page: Pick<PDFPageProxy, 'view'>,
  pageIndex: number,
  annotationIndex: number,
): DocumentAnnotation {
  const managed = managedIdentity(source, pageIndex);
  const type = managed?.tool ?? annotationType(source.annotationType);
  const { comment, text, displayColor } = annotationContent(source, type);
  const tokens = parseAnnotationTokens(comment);
  return Object.freeze({
    identity: managed?.identity ?? importedIdentity(source, pageIndex, annotationIndex),
    type,
    ...(type === 'unsupported' ? { externalType: externalType(source.annotationType) } : {}),
    anchor: Object.freeze({
      kind: 'fixed-page' as const,
      pageIndex,
      coordinateSpace: 'page-points-top-left' as const,
      geometry: geometry(source, page.view),
    }),
    color: color(displayColor),
    selectedText: text,
    author: objectString(source.titleObj),
    createdAt: pdfDate(source.creationDate),
    modifiedAt: pdfDate(source.modificationDate),
    comment,
    tags: Object.freeze(tokens.tags.map(({ display }) => display)),
    links: Object.freeze(tokens.links),
    capabilities:
      managed !== null
        ? managedCapabilities(type)
        : annotationCapabilities(type, source.isEditable, comment),
  });
}

export function commentedAnnotationIds(raw: readonly unknown[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const item of raw) {
    const source = item as PdfAnnotationData | null;
    if (typeof source?.id !== 'string' || source.abyssKind !== undefined) continue;
    const comment = annotationContent(source, annotationType(source.annotationType)).comment;
    if (comment.trim().length > 0) ids.add(source.id);
  }
  return ids;
}

function annotationContent(
  source: PdfAnnotationData,
  type: AnnotationType,
): {
  comment: string;
  text: string | null;
  displayColor: unknown;
} {
  const contents = objectString(source.contentsObj);
  if (type !== 'free-text')
    return {
      comment: contents,
      text: selectedText(source.abyssQuote ?? source.overlaidText ?? source.textContent),
      displayColor: source.color,
    };
  const label = freeTextLabel(source, contents);
  return {
    comment: source.popupRef != null && contents !== label ? contents : '',
    text: label,
    displayColor: source.defaultAppearanceData?.fontColor ?? source.color,
  };
}

function freeTextLabel(source: PdfAnnotationData, contents: string): string | null {
  if (source.popupRef == null && contents.length > 0) return contents;
  const text = source.textContent;
  const rendered = Array.isArray(text)
    ? text.filter((line): line is string => typeof line === 'string').join('\n')
    : selectedText(text);
  if (rendered !== null && rendered.length > 0) return rendered;
  return contents.length > 0 ? contents : null;
}

function isStructuralAnnotation(value: unknown): boolean {
  return typeof value === 'number' && STRUCTURAL_ANNOTATION_TYPES.has(value);
}

function managedCapabilities(type: AnnotationType): AnnotationCapabilities {
  return isConvertibleAnnotationType(type) ? TEXT_CAPABILITIES : EDITABLE_CAPABILITIES;
}

function annotationCapabilities(
  type: AnnotationType,
  editable: unknown,
  comment: string,
): AnnotationCapabilities {
  if (editable !== true) return READ_ONLY_CAPABILITIES;
  // Even recoloring a FreeText appearance rewrites a distinct popup's /Contents.
  if (type === 'free-text')
    return comment.length > 0 ? READ_ONLY_CAPABILITIES : FREE_TEXT_CAPABILITIES;
  if (isConvertibleAnnotationType(type)) return TEXT_CAPABILITIES;
  return type === 'ink' ? EDITABLE_CAPABILITIES : READ_ONLY_CAPABILITIES;
}

function annotationType(value: unknown): AnnotationType {
  switch (value) {
    case 1:
      return 'text-note';
    case 3:
      return 'free-text';
    case 9:
      return 'highlight';
    case 10:
      return 'underline';
    case 12:
      return 'strikeout';
    case 15:
      return 'ink';
    default:
      return 'unsupported';
  }
}

function geometry(source: PdfAnnotationData, view: readonly number[]): AnnotationGeometry {
  const top = finite(view[3]) ?? 0;
  const quadPoints = numericArray(source.quadPoints);
  if (quadPoints.length >= 8 && quadPoints.length % 8 === 0) {
    return {
      kind: 'quadrilaterals',
      quadrilaterals: Array.from({ length: quadPoints.length / 8 }, (_, index) => {
        const offset = index * 8;
        return {
          topLeft: point(quadPoints[offset], top - (quadPoints[offset + 1] ?? 0)),
          topRight: point(quadPoints[offset + 2], top - (quadPoints[offset + 3] ?? 0)),
          bottomLeft: point(quadPoints[offset + 4], top - (quadPoints[offset + 5] ?? 0)),
          bottomRight: point(quadPoints[offset + 6], top - (quadPoints[offset + 7] ?? 0)),
        };
      }),
    };
  }
  const ink = inkGeometry(source.inkLists, top);
  if (ink !== undefined) return ink;
  const rect = numericArray(source.rect);
  const left = rect[0] ?? 0;
  const bottom = rect[1] ?? 0;
  const right = rect[2] ?? left;
  const rectTop = rect[3] ?? bottom;
  if (source.annotationType === 1) return { kind: 'point', point: point(left, top - rectTop) };
  return {
    kind: 'rectangle',
    rectangle: { x: left, y: top - rectTop, width: right - left, height: rectTop - bottom },
  };
}

function point(x: number | undefined, y: number): AnnotationPoint {
  return { x: x ?? 0, y };
}

function color(value: unknown): string | null {
  const values = numericArray(value);
  if (values.length < 3) return null;
  return `#${values
    .slice(0, 3)
    .map((channel) =>
      Math.min(255, Math.max(0, Math.round(channel)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function selectedText(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (!Array.isArray(value)) return null;
  const text = value
    .filter((item): item is string => typeof item === 'string')
    .join(' ')
    .trim();
  return text.length > 0 ? text : null;
}

function objectString(value: unknown): string {
  if (typeof value !== 'object' || value === null) return '';
  const candidate = (value as { readonly str?: unknown }).str;
  return typeof candidate === 'string' ? candidate : '';
}

function externalType(value: unknown): string {
  const known = typeof value === 'number' ? EXTERNAL_ANNOTATION_TYPES.get(value) : undefined;
  return known ?? `PDF annotation type ${typeof value === 'number' ? String(value) : 'unknown'}`;
}

function pdfDate(value: unknown): UtcTimestamp | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const match = /^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z?$/u.exec(value);
  if (match === null) return null;
  const [, year, month, day, hour, minute, second] = match;
  if ([year, month, day, hour, minute, second].some((part) => part === undefined)) return null;
  try {
    return asUtcTimestamp(`${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`);
  } catch {
    return null;
  }
}

function numericArray(value: unknown): number[] {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return [];
  return Array.from(value as ArrayLike<unknown>).flatMap((item) =>
    typeof item === 'number' && Number.isFinite(item) ? [item] : [],
  );
}

function numericLists(value: unknown): number[][] {
  return Array.isArray(value) ? value.map(numericArray).filter((list) => list.length >= 2) : [];
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Annotation extraction was cancelled.', 'AbortError');
}

function isAbortFailure(cause: unknown): boolean {
  return (
    typeof cause === 'object' && cause !== null && 'name' in cause && cause.name === 'AbortError'
  );
}

async function yieldToMainThread(signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  throwIfAborted(signal);
}

export function inkGeometry(
  paths: unknown,
  top: number,
): Extract<AnnotationGeometry, { kind: 'ink' }> | undefined {
  const inkLists = numericLists(paths);
  if (inkLists.length > 0) {
    return {
      kind: 'ink',
      paths: inkLists.map((values) => {
        const points: AnnotationPoint[] = [];
        for (let index = 0; index + 1 < values.length; index += 2)
          points.push(point(values[index], top - (values[index + 1] ?? 0)));
        return points;
      }),
    };
  }
  return undefined;
}

function managedIdentity(
  source: PdfAnnotationData,
  pageIndex: number,
): { identity: DocumentAnnotation['identity']; tool: MarkupTool | 'highlight' } | null {
  return (isMarkupTool(source.abyssKind) || source.abyssKind === 'highlight') &&
    typeof source.abyssId === 'string'
    ? {
        identity: Object.freeze({
          kind: 'stable',
          id: asAnnotationId(markupIdentity(source.abyssId, pageIndex)),
          linkId: objectReference(source.id),
        }),
        tool: source.abyssKind,
      }
    : null;
}

function collectRow(
  spans: Map<string, SpanRow[]>,
  batch: DocumentAnnotation[],
  {
    annotation,
    pageIndex,
    row,
  }: { annotation: PdfAnnotationData; pageIndex: number; row: DocumentAnnotation },
): void {
  const abyssSpan = readSpan(annotation.abyssSpan, annotation.abyssKind, pageIndex);
  if (abyssSpan === undefined || typeof annotation.abyssId !== 'string') {
    batch.push(row);
    return;
  }
  const key = markupIdentity(annotation.abyssId, pageIndex - abyssSpan[0]);
  const parts = spans.get(key) ?? [];
  parts.push({
    pageIndex,
    abyssSpan,
    abyssKind: row.type,
    comment: row.comment,
    color: row.color,
    row,
  });
  spans.set(key, parts);
}
