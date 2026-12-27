import { expect, it } from 'vitest';
import { decodePayload, encodePayload } from './pdf-z85.js';

it('encodes complete Z85 groups and records padding separately', () => {
  expect(encodePayload(Uint8Array.of(134, 79, 210, 111, 181, 89, 247, 91))).toBe('0HelloWorld');
});
it.each([256, 257, 258, 259, 0])('preserves %d opaque bytes including partial groups', (size) => {
  const bytes = Uint8Array.from({ length: size }, (_, i) => 255 - i);
  expect(decodePayload(encodePayload(bytes))).toEqual(bytes);
});
