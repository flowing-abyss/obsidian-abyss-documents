const table = Uint32Array.from({ length: 256 }, (_, index) => {
  let n = index;
  for (let bit = 0; bit < 8; bit++) {
    n = (n >>> 1) ^ ((n & 1) === 1 ? 0xedb88320 : 0);
  }
  return n;
});

function advance(crc: number): number {
  return (crc >>> 8) ^ (table[crc & 255] as number);
}

const two = table.map(advance);
const three = two.map(advance);
const four = three.map(advance);

export function checksum(bytes: Uint8Array, previous = 0): number {
  let crc = ~previous;
  let i = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (; i + 4 <= bytes.length; i += 4) {
    crc ^= view.getUint32(i, true);
    crc =
      (four[crc & 255] as number) ^
      (three[(crc >>> 8) & 255] as number) ^
      (two[(crc >>> 16) & 255] as number) ^
      (table[crc >>> 24] as number);
  }
  for (; i < bytes.length; i++) crc = advance(crc ^ view.getUint8(i));
  return ~crc >>> 0;
}
