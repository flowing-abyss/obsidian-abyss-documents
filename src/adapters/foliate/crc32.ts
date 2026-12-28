const table = Uint32Array.from({ length: 256 }, (_, index) => {
  let n = index;
  for (let bit = 0; bit < 8; bit++) {
    n = (n >>> 1) ^ ((n & 1) === 1 ? 0xedb88320 : 0);
  }
  return n;
});

export function checksum(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) {
    // The mask always indexes one of the 256 entries above.
    crc = (crc >>> 8) ^ (table[(crc ^ byte) & 255] as number);
  }
  return (crc ^ -1) >>> 0;
}
