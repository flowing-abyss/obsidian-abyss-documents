import { strToU8 } from 'fflate';
import { crc32, deflateSync } from 'node:zlib';
import { archive } from '../../src/adapters/foliate/cbr-fixture.test-support.js';
import { comicZip } from '../../src/adapters/foliate/cbz-fixture.test-support.js';

function chunk(tag: string, data: Buffer): Buffer {
  const part = Buffer.alloc(12 + data.length);
  part.writeUInt32BE(data.length);
  part.write(tag, 4);
  data.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

// Grayscale scans with a unique, solid landmark at (5/8, 2/3) of each page.
function scan(width: number, height: number, shade: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const pixels = Buffer.alloc((width + 1) * height, 240);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    pixels[row] = 0;
    const center = row + 1 + (width * 5) / 8;
    if (Math.abs(y - (height * 2) / 3) < 16) pixels.fill(shade, center - 16, center + 16);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const pages = [
  { name: 'Panels/10.png', data: scan(640, 288, 133) },
  { name: 'Panels/2.PNG', data: scan(1024, 3072, 55), comment: 'Full height' },
  { name: 'Panels/1.png', data: scan(320, 960, 11) },
];
const attachments = [
  { name: 'Notes.bin', data: Uint8Array.of(0, 0xff, 13, 10) },
  {
    name: 'ComicInfo.xml',
    data: strToU8(
      '\ufeff<ComicInfo imprint="Azul">\r\n<Manga>YesAndRightToLeft</Manga><Pages>' +
        '<Page Image="0" Bookmark="Cover"/><Page Image="1" Bookmark="Summit"/>' +
        '<Page Image="999" Bookmark="Outside"/></Pages></ComicInfo>',
    ),
    deflate: true,
  },
];

export function summitZip(extra = new Uint8Array()): Uint8Array {
  const scans = pages.map((item) => (item.name === 'Panels/2.PNG' ? { ...item, extra } : item));
  return comicZip([...scans, ...attachments], '{"ComicBookInfo/1.0":{"title":"Pass"}}');
}

export const comic = summitZip();
export const rar = archive([...pages, ...attachments]);
export const unmarked = comicZip([
  ...pages,
  ...Array.from({ length: 60 }, (_, i) => ({
    name: `Panels/${i + 11}.png`,
    data: scan(160, 480, i + 70),
  })),
]);
