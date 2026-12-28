import { checksum } from './crc32.js';

const encoder = new TextEncoder();
const compact =
  /^mobi:1:([fs])(0|[1-9]\d{0,9}):(0|[1-9]\d{0,9}):[a-f0-9]{8}(?::(top|[1-9]\d{0,9}))?$/u;

// Keep the native MOBI6 byte start or KF8 skeleton ordinal and a scalar
// offset. The CRC detects stale text around that point without storing a quote.
export function mobiPosition(
  id: string,
  start: number,
  boundary: number | 'top' | undefined,
  canonical: string,
): string {
  const section = id.replace('filepos:', 'f').replace('skel:', 's');
  const crc = checksum(encoder.encode(canonical)).toString(16).padStart(8, '0');
  const suffix = boundary === undefined ? '' : `:${String(boundary)}`;
  return `mobi:1:${section}:${String(start)}:${crc}${suffix}`;
}

export function parseMobiPosition(
  href: string,
): { id: string; start: number; boundary: number | 'top' | undefined } | null {
  const match = compact.exec(href);
  if (match === null) return null;
  const [, kind, index, offset, edge] = match;
  const start = Number(offset);
  if (edge === 'top' && start !== 0) return null;
  return {
    id: (kind === 'f' ? 'filepos:' : 'skel:') + String(index),
    start,
    boundary: edge === undefined || edge === 'top' ? edge : Number(edge),
  };
}
