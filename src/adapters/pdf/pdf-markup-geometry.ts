import type { TextSelection } from '../../document-core/annotation-interaction.js';
import type {
  AnnotationPoint,
  DocumentAnnotation,
  MarkupTool,
} from '../../document-core/annotations.js';
import { isMarkupTool } from '../../document-core/annotations.js';
import { mapPdfAnnotation, markupIdentity } from './pdf-annotations.js';

import { readSpan, type Span } from './pdf-markup-span.js';

export const TYPES = {
  highlight: 9,
  area: 5,
  rectangle: 5,
  ellipse: 6,
  arrow: 4,
  'text-note': 1,
  underline: 10,
  strikeout: 12,
};

export interface MarkupView {
  readonly div: HTMLElement;
  readonly annotationLayer?: { readonly abyssAnnotations?: readonly unknown[] | null } | null;
  readonly viewport: {
    readonly rawDims: {
      readonly pageX: number;
      readonly pageY: number;
      readonly pageWidth: number;
      readonly pageHeight: number;
    };
    readonly width: number;
    readonly height: number;
    readonly transform: readonly number[];
    convertToPdfPoint(x: number, y: number): readonly number[];
  };
}
export interface Mark {
  readonly pageIndex: number;
  readonly id?: string;
  readonly key: string;
  readonly abyssId: string;
  readonly abyssKind: MarkupTool | 'highlight';
  readonly rect: number[];
  readonly quadPoints?: number[];
  readonly lineCoordinates?: number[];
  readonly abyssQuote?: string;
  readonly abyssSpan?: Span | undefined;
  readonly comment: string;
  readonly color: number[];
  readonly annotationType: number;
}

export function asDocumentMark(mark: Mark, view: MarkupView): DocumentAnnotation {
  const { pageX, pageY, pageWidth, pageHeight } = view.viewport.rawDims;
  return mapPdfAnnotation(
    { ...mark, contentsObj: { str: mark.comment } },
    { view: [pageX, pageY, pageX + pageWidth, pageY + pageHeight] },
    mark.pageIndex,
    0,
  );
}

function numbers(value: unknown): number[] {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return [];
  const values = Array.from(value as ArrayLike<number>);
  return values.every(Number.isFinite) ? values : [];
}
export function importedMark(raw: unknown, pageIndex: number): Mark | null {
  const data = raw as Partial<Mark> & { contentsObj?: { str?: string } };
  const { abyssKind, abyssId, id } = data;
  if (
    (!isMarkupTool(abyssKind) && abyssKind !== 'highlight') ||
    typeof id !== 'string' ||
    typeof abyssId !== 'string' ||
    abyssId.length === 0
  )
    return null;
  const rect = numbers(data.rect);
  if (rect.length !== 4) return null;
  return {
    abyssKind,
    abyssId,
    key: markupIdentity(abyssId, pageIndex),
    id,
    annotationType: TYPES[abyssKind],
    pageIndex,
    rect,
    color: numbers(data.color),
    comment: data.contentsObj?.str ?? '',
    abyssQuote: data.abyssQuote ?? '',
    abyssSpan: readSpan(data.abyssSpan, abyssKind, pageIndex),
    quadPoints: numbers(data.quadPoints),
    lineCoordinates: numbers(data.lineCoordinates),
  };
}

export function rgb(hex: string): number[] {
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
}

export function markPoint(view: MarkupView, x: number, y: number): AnnotationPoint {
  const bounds = view.div.getBoundingClientRect();
  const { rawDims: d } = view.viewport;
  const [px = 0, py = 0] = view.viewport.convertToPdfPoint(
    x - bounds.left - view.div.clientLeft,
    y - bounds.top - view.div.clientTop,
  );
  return {
    x: Math.min(d.pageX + d.pageWidth, Math.max(d.pageX, px)),
    y: Math.min(d.pageY + d.pageHeight, Math.max(d.pageY, py)),
  };
}

export function shape(
  mark: Mark,
  start: AnnotationPoint,
  end: AnnotationPoint,
  view: MarkupView,
): Mark {
  const { x, y } = start;
  if (mark.abyssKind === 'text-note') {
    const d = view.viewport.rawDims;
    const left = Math.max(d.pageX, Math.min(x - 9, d.pageX + d.pageWidth - 18));
    const bottom = Math.max(d.pageY, Math.min(y - 9, d.pageY + d.pageHeight - 18));
    return { ...mark, rect: [left, bottom, left + 18, bottom + 18] };
  }
  const pad = mark.abyssKind === 'arrow' ? 6 : 0;
  const rect = [
    Math.min(x, end.x) - pad,
    Math.min(y, end.y) - pad,
    Math.max(x, end.x) + pad,
    Math.max(y, end.y) + pad,
  ];
  return pad !== 0 ? { ...mark, rect, lineCoordinates: [x, y, end.x, end.y] } : { ...mark, rect };
}

function markupUuid(crypto: Crypto): string {
  if ('randomUUID' in crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  return Array.from(
    bytes,
    (v, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + v.toString(16).padStart(2, '0'),
  ).join('');
}

export function newMark(
  view: MarkupView,
  pageIndex: number,
  abyssKind: MarkupTool | 'highlight',
  color: string,
): Mark {
  const abyssId = markupUuid(view.div.win.crypto);
  return {
    pageIndex,
    abyssId,
    key: markupIdentity(abyssId, pageIndex),
    abyssKind,
    annotationType: TYPES[abyssKind],
    rect: [],
    color: rgb(color),
    comment: '',
  };
}

export function textMark(
  view: MarkupView,
  selection: TextSelection,
  kind: MarkupTool | 'highlight',
  color: string,
): Mark | null {
  const rects = selection.clientRects.length > 0 ? selection.clientRects : [selection.clientRect];
  let left = Infinity,
    top = -Infinity,
    right = -Infinity,
    bottom = Infinity;
  const quadPoints: number[] = [];
  for (const rect of rects) {
    const a = markPoint(view, rect.left, rect.top);
    const b = markPoint(view, rect.right, rect.bottom);
    const l = Math.min(a.x, b.x),
      r = Math.max(a.x, b.x),
      t = Math.max(a.y, b.y),
      d = Math.min(a.y, b.y);
    if (l >= r || d >= t) continue;
    left = Math.min(left, l);
    right = Math.max(right, r);
    bottom = Math.min(bottom, d);
    top = Math.max(top, t);
    const tr = markPoint(view, rect.right, rect.top);
    const bl = markPoint(view, rect.left, rect.bottom);
    quadPoints.push(a.x, a.y, tr.x, tr.y, bl.x, bl.y, b.x, b.y);
  }
  if (quadPoints.length === 0 || selection.pageIndex === undefined) return null;
  return {
    ...newMark(view, selection.pageIndex, kind, color),
    quadPoints,
    rect: [left, bottom, right, top],
    abyssQuote: selection.text,
  };
}

function arrowPath(line: number[]): string {
  const [x = 0, y = 0, u = 0, v = 0] = line;
  const angle = Math.atan2(v - y, u - x);
  const head = (a: number): string => `${u - 6 * Math.cos(a)} ${v - 6 * Math.sin(a)}`;
  return `M${x} ${y}L${u} ${v}M${head(angle - 0.5)}L${u} ${v}L${head(angle + 0.5)}`;
}
function lines(mark: Mark): string {
  const points = mark.quadPoints ?? [];
  let path = '';
  for (let i = 0; i + 7 < points.length; i += 8) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = points.slice(i, i + 8) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if (mark.abyssKind === 'highlight') {
      path += `M${x0} ${y0}L${x1} ${y1}L${x3} ${y3}L${x2} ${y2}Z`;
      continue;
    }
    const fraction =
      mark.abyssKind === 'strikeout' ? 0.5 : Math.min(0.5, 1 / Math.hypot(x0 - x2, y0 - y2));
    path += `M${x2 + (x0 - x2) * fraction} ${y2 + (y0 - y2) * fraction}L${x3 + (x1 - x3) * fraction} ${y3 + (y1 - y3) * fraction}`;
  }
  return path;
}
function outline(mark: Mark): string {
  const [l, b, r, t] = mark.rect as [number, number, number, number];
  const width = r - l,
    height = t - b;
  switch (mark.abyssKind) {
    case 'arrow':
      return arrowPath(mark.lineCoordinates ?? []);
    case 'ellipse':
      return `M${l} ${b + height / 2}a${width / 2} ${height / 2} 0 1 0 ${width} 0a${width / 2} ${height / 2} 0 1 0 ${-width} 0`;
    case 'text-note':
      return `M${l + 1} ${t - 1}h16v-12h-9l-5 -4v4h-2Z`;
    case 'highlight':
    case 'underline':
    case 'strikeout':
      return lines(mark);
    case 'rectangle':
    case 'area':
      return `M${l} ${b}H${r}V${t}H${l}Z`;
  }
}
function linearChannel(byte: number): number {
  const value = byte / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function addNoteLines(svg: SVGSVGElement, mark: Mark, transform: string): void {
  const [left, , , top] = mark.rect as [number, number, number, number];
  const [red, green, blue] = mark.color as [number, number, number];
  const luminance =
    0.2126 * linearChannel(red) + 0.7152 * linearChannel(green) + 0.0722 * linearChannel(blue);
  const darkContrast = (luminance + 0.05) / (linearChannel(40) + 0.05);
  const whiteContrast = 1.05 / (luminance + 0.05);
  const lines = svg.ownerDocument.createElementNS(svg.namespaceURI, 'path');
  lines.setAttribute('d', `M${left + 4} ${top - 4}h10m-10 -3h10m-10 -3h6`);
  lines.setAttribute('transform', transform);
  lines.setAttribute('stroke', darkContrast > whiteContrast ? '#282828' : '#fff');
  lines.setAttribute('stroke-width', '1.4');
  lines.setAttribute('stroke-linecap', 'round');
  lines.setAttribute('fill', 'none');
  lines.setAttribute('pointer-events', 'none');
  svg.removeAttribute('aria-hidden');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Sticky Note with comment');
  svg.append(lines);
}

export function paintMark(view: MarkupView, mark: Mark, preview = false): SVGSVGElement {
  const { viewport, div } = view;
  const svg = div.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('abyss-pdf-markup');
  svg.setAttribute('viewBox', `0 0 ${viewport.width} ${viewport.height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = div.ownerDocument.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', outline(mark));
  const transform = `matrix(${viewport.transform.join(' ')})`;
  path.setAttribute('transform', transform);
  path.setAttribute(
    'stroke',
    mark.abyssKind === 'highlight' ? 'none' : `rgb(${mark.color.join(',')})`,
  );
  path.setAttribute('stroke-width', '1.4');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('fill', 'none');
  if (mark.abyssKind === 'highlight') {
    svg.classList.add('abyss-pdf-highlight');
    path.setAttribute('fill', `rgb(${mark.color.join(',')})`);
    path.setAttribute('fill-opacity', '0.4');
  }
  if (mark.abyssKind === 'area' || mark.abyssKind === 'text-note') {
    path.setAttribute('fill', `rgb(${mark.color.join(',')})`);
    if (mark.abyssKind === 'area') {
      path.setAttribute('stroke-dasharray', '4 2');
      path.setAttribute('fill-opacity', '0.06');
    }
  }
  if (!preview) {
    path.setAttribute('data-abyss-markup', mark.abyssKind);
    path.setAttribute('data-annotation-id', mark.key);
  }
  svg.append(path);
  if (mark.abyssKind === 'text-note' && mark.comment.trim().length > 0)
    addNoteLines(svg, mark, transform);
  div.append(svg);
  return svg;
}
