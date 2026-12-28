import { crc32 } from 'node:zlib';
import { expect, it } from 'vitest';
import { checksum } from './crc32.js';

it('matches ZIP CRC32 including unaligned input, partial words and continuation', () => {
  expect(checksum(new Uint8Array())).toBe(0);
  expect(checksum(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  const bytes = Uint8Array.from({ length: 1033 }, (_, i) => (i * 43) & 255);
  for (let i = 0; i < 8; i++) {
    for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 1024 + (i % 4)]) {
      const chunk = bytes.subarray(i, i + n);
      expect(checksum(chunk)).toBe(crc32(chunk));
      expect(checksum(chunk.subarray(3), checksum(chunk.subarray(0, 3)))).toBe(crc32(chunk));
    }
  }
});

it('matches the ZIP CRC32 check value and respects byte view boundaries', () => {
  const bytes = new TextEncoder().encode('x123456789y');
  expect(checksum(bytes.subarray(1, -1))).toBe(0xcbf43926);
  expect(checksum(bytes.subarray(0, 0))).toBe(0);
});
