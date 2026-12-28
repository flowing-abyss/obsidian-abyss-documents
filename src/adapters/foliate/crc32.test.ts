import { expect, it } from 'vitest';
import { checksum } from './crc32.js';

it('matches the ZIP CRC32 check value and respects byte view boundaries', () => {
  const bytes = new TextEncoder().encode('x123456789y');
  expect(checksum(bytes.subarray(1, -1))).toBe(0xcbf43926);
  expect(checksum(bytes.subarray(0, 0))).toBe(0);
});
