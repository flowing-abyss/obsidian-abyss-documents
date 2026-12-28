import { comicImage } from './cbz-fixture.test-support.js';
import { checksum } from './crc32.js';
export const binary = Uint8Array.of(0, 0xff, 3);
const files = [
  { name: 'Pages\\1.png' },
  { name: 'Pages\\2.png' },
  { name: 'Notes.txt', data: binary },
  { name: 'Pages', flags: 0x80e0, data: new Uint8Array(), attr: 16 },
];

function block(
  type: number,
  flags: number,
  size: number,
  fill?: (view: DataView, bytes: Uint8Array) => void,
): number[] {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  bytes[2] = type;
  view.setUint16(3, flags, true);
  view.setUint16(5, size, true);
  fill?.(view, bytes);
  view.setUint16(0, checksum(bytes.subarray(2)), true);
  return [...bytes];
}
export interface Source {
  name: string | Uint8Array;
  data?: Uint8Array;
  flags?: number;
  attr?: number;
  method?: number;
  size?: number;
  crc?: number;
  host?: number;
  extra?: Uint8Array;
}
export function archive(entries: Source[] = files, main = 0): Uint8Array<ArrayBuffer> {
  return Uint8Array.from([
    82,
    97,
    114,
    33,
    26,
    7,
    0,
    ...block(0x73, main, 13),
    ...entries.flatMap(
      ({
        name,
        data = comicImage,
        flags = 0x8060,
        attr = 32,
        method = 0x30,
        size = data.length,
        crc = checksum(data),
        host = 2,
        extra = new Uint8Array(),
      }) => {
        const raw = typeof name === 'string' ? new TextEncoder().encode(name) : name;
        return [
          ...block(0x74, flags, 32 + raw.length + extra.length, (view, bytes) => {
            view.setUint32(7, data.length, true);
            view.setUint32(11, size, true);
            bytes[15] = host;
            view.setUint32(16, crc, true);
            bytes[24] = 29;
            bytes[25] = method;
            view.setUint16(26, raw.length, true);
            view.setUint32(28, attr, true);
            bytes.set(raw, 32);
            bytes.set(extra, 32 + raw.length);
          }),
          ...data,
        ];
      },
    ),
    ...block(0x7b, 0x4000, 7),
  ]);
}
