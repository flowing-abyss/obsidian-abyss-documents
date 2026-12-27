import type { PDFDocumentProxy } from 'pdfjs-dist/build/pdf.mjs';
import type { DocumentLocation } from '../../document-core/document.js';

export interface PdfReadingPosition {
  readonly location: DocumentLocation | null;
  readonly writable: boolean;
  encode(location: DocumentLocation): string;
}

interface PositionRecord {
  readonly version: 1;
  readonly page: number;
  readonly y?: number;
}

const UNAVAILABLE: PdfReadingPosition = {
  location: null,
  writable: false,
  encode() {
    throw new Error('Cannot replace an unsupported PDF reading position.');
  },
};

function validRecord(value: unknown, pageCount: number): value is PositionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { version, page, y } = value as Partial<PositionRecord>;
  return (
    version === 1 &&
    typeof page === 'number' &&
    Number.isInteger(page) &&
    page >= 1 &&
    page <= pageCount &&
    (y === undefined || (Number.isFinite(y) && y >= 0))
  );
}

function locationOf({ page, y }: PositionRecord): DocumentLocation {
  const pageIndex = page - 1;
  return y === undefined
    ? { pageIndex }
    : { pageIndex, coordinateSpace: 'page-points-top-left', y };
}

function positionFor(pageCount: number, stored?: PositionRecord): PdfReadingPosition {
  return {
    writable: true,
    location: stored === undefined ? null : locationOf(stored),
    encode(location) {
      if (location.coordinateSpace === 'text') throw new Error('Invalid PDF reading position.');
      // Retain fields added by compatible writers. Explicitly drop an old y for a page-only anchor.
      const record = { ...stored, version: 1, page: location.pageIndex + 1, y: location.y };
      if (
        location.coordinateSpace === 'pdf-points-bottom-left' ||
        !validRecord(record, pageCount)
      ) {
        throw new Error('Invalid PDF reading position.');
      }
      return JSON.stringify(record);
    },
  };
}

function preserveNumber(_key: string, value: unknown): unknown {
  // Reject numbers that JSON.stringify would silently round or turn into null,
  // including those in fields introduced by a different reader.
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
  ) {
    throw new RangeError('Unsupported number in PDF reading position.');
  }
  return value;
}

function permitsPositionUpdates(info: object): boolean {
  return (
    !('IsSignaturesPresent' in info && info.IsSignaturesPresent === true) &&
    !('IsXFAPresent' in info && info.IsXFAPresent === true) &&
    !('abyssProtectedPosition' in info && info.abyssProtectedPosition === true)
  );
}

function decodePosition(raw: unknown, pageCount: number, writable: boolean): PdfReadingPosition {
  if (typeof raw !== 'string') return UNAVAILABLE;
  const stored: unknown = JSON.parse(raw, preserveNumber);
  if (!validRecord(stored, pageCount)) return UNAVAILABLE;
  return writable
    ? positionFor(pageCount, stored)
    : { ...UNAVAILABLE, location: locationOf(stored) };
}

export async function readPdfReadingPosition(pdf: PDFDocumentProxy): Promise<PdfReadingPosition> {
  try {
    const { info } = await pdf.getMetadata();
    if ('abyssInvalidPosition' in info) return UNAVAILABLE;
    const custom = 'Custom' in info ? info.Custom : undefined;
    if (custom !== undefined && !(custom instanceof Map)) return UNAVAILABLE;
    const writable = permitsPositionUpdates(info);
    if (custom?.has('ReadingPosition') !== true)
      return writable ? positionFor(pdf.numPages) : UNAVAILABLE;
    return decodePosition(custom.get('ReadingPosition'), pdf.numPages, writable);
  } catch {
    // Metadata errors must not block opening or look like permission to create fresh metadata.
    return UNAVAILABLE;
  }
}

interface PositionWriter {
  saveWithReadingPosition?(json: string, positionOnly: boolean): Promise<Uint8Array>;
}

export async function savePdfWithPosition(
  pdf: PDFDocumentProxy,
  json: string,
  positionOnly: boolean,
): Promise<Uint8Array> {
  const writer = pdf as PDFDocumentProxy & PositionWriter;
  if (writer.saveWithReadingPosition === undefined)
    throw new Error('The PDF reading position writer is unavailable.');
  return writer.saveWithReadingPosition(json, positionOnly);
}
