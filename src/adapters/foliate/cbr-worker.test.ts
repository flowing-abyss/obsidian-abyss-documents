import { unzipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { archive, binary, type Source } from './cbr-fixture.test-support.js';
import { convertRar, inspectRar } from './cbr-worker.js';
import { comicImage } from './cbz-fixture.test-support.js';

const limit = 80 * 1024 ** 2;
it('preserves ordinary files, binary attachments and a late Win32 directory as Store', async () => {
  const bytes = archive();
  const result = await convertRar(bytes, inspectRar(bytes, limit), vi.fn());
  expect(unzipSync(result)).toEqual({
    'Pages/1.png': comicImage,
    'Pages/2.png': comicImage,
    'Notes.txt': binary,
    'Pages/': new Uint8Array(),
  });
});
it('keeps a single solid context over mixed compressed entries and verifies decoder output', async () => {
  const bytes = archive(
    [
      { name: '1.png', method: 0x35, flags: 0x80c0 },
      { name: '2.png', method: 0x35, flags: 0x80d0 },
      { name: 'note', data: binary },
    ],
    8,
  );
  const plan = inspectRar(bytes, limit);
  const decode = vi.fn(async () => comicImage.buffer);
  expect(unzipSync(await convertRar(bytes, plan, decode))['note']).toEqual(binary);
  expect(decode).toHaveBeenNthCalledWith(
    1,
    comicImage,
    expect.objectContaining({ winSize: 4194304 }),
    true,
    true,
  );
  expect(decode).toHaveBeenNthCalledWith(2, comicImage, expect.anything(), true, false);
  await expect(convertRar(bytes, plan, async () => binary.buffer)).rejects.toThrow(/CRC|length/);
  const bad = archive([{ name: '1.png', crc: 1 }]);
  await expect(convertRar(bad, inspectRar(bad, limit), vi.fn())).rejects.toThrow(/CRC/);
});
it.each<[Source[]]>([
  [[{ name: 'a' }, { name: 'a' }]],
  [[{ name: 'A\\b' }, { name: 'a\\c' }]],
  [[{ name: 'A\\b' }, { name: 'A' }]],
  [[{ name: '..\\a' }]],
  [[{ name: Uint8Array.of(255) }]],
  [[{ name: 'a', size: 1 }]],
  [[{ name: 'a', flags: 0x8004 }]],
  [[{ name: 'a', flags: 0x8001 }]],
  [[{ name: 'a', method: 0x36 }]],
  [[{ name: 'a', host: 3, attr: 0xa000 }]],
  [[{ name: 'a', method: 0x33, size: 64 * 1024 ** 2 + 1 }]],
])('refuses unsafe names and headers before dispatch %j', (entries) => {
  expect(() => inspectRar(archive(entries), limit)).toThrow();
});
it('refuses damaged header CRC, truncated data, excessive output, encryption and volume flags', () => {
  const damaged = archive();
  damaged[20] = 0;
  expect(() => inspectRar(damaged, limit)).toThrow(/CRC/);
  expect(() => inspectRar(archive().slice(0, -12), limit)).toThrow();
  expect(() => inspectRar(archive([{ name: 'a', size: 2048, method: 0x33 }]), 1024)).toThrow(
    /limit/,
  );
  for (const flags of [1, 128])
    expect(() => inspectRar(archive(undefined, flags), limit)).toThrow();
});

it('accepts UTF-8 paths, extended modification and creation times and regular Unix files', async () => {
  const extra = Uint8Array.of(0, 0x98, 1, 1, 1, 1, 1);
  const bytes = archive([{ name: '雪/１.png', flags: 0x9080, extra, host: 3, attr: 0x81a4 }]);
  const zip = await convertRar(bytes, inspectRar(bytes, limit), vi.fn());
  expect(unzipSync(zip)['雪/１.png']).toEqual(comicImage);
  expect(() =>
    inspectRar(archive([{ name: 'bad', flags: 0x9080, extra: extra.slice(1) }]), limit),
  ).toThrow();
});
it('initializes every non-solid compressed member independently across Store entries', async () => {
  const bytes = archive([
    { name: '1.png', method: 0x33 },
    { name: 'info', data: binary },
    { name: '2.png', method: 0x33 },
  ]);
  const decode = vi.fn(async () => comicImage.buffer);
  const zip = await convertRar(bytes, inspectRar(bytes, limit), decode);
  expect(unzipSync(zip)['2.png']).toEqual(comicImage);
  expect(decode).toHaveBeenNthCalledWith(2, comicImage, expect.anything(), false, true);
});

it('resets the decoder for each independent group in a solid archive', async () => {
  const bytes = archive(
    [
      { name: '1.png', method: 0x35, flags: 0x80c0 },
      { name: '2.png', method: 0x35, flags: 0x80d0 },
      { name: '3.png', method: 0x35, flags: 0x80c0 },
      { name: '4.png', method: 0x35, flags: 0x80d0 },
    ],
    8,
  );
  const groups: boolean[] = [];
  const zip = await convertRar(
    bytes,
    inspectRar(bytes, limit),
    async (_input, _entry, solid, first) => {
      expect(solid).toBe(true);
      groups.push(first);
      return comicImage.buffer;
    },
  );
  expect(groups).toEqual([true, false, true, false]);
  expect(unzipSync(zip)['4.png']).toEqual(comicImage);
});
