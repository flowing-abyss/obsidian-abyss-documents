import { unzipSync } from 'fflate';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { archive } from '../src/adapters/foliate/cbr-fixture.test-support.js';
import { comicImage } from '../src/adapters/foliate/cbz-fixture.test-support.js';
import { bindDecoder } from './comic-worker.mjs';

it('fails closed on a changed offline decoder', () => {
  expect(() => bindDecoder('new unreviewed parser')).toThrow();
});

function runWorker(bytes) {
  const script = `
    import { createComicWorkerPlugin } from './scripts/comic-worker.mjs';
    import { build } from 'esbuild';
    import { readFileSync } from 'node:fs';
    import { inspectRar } from './src/adapters/foliate/cbr-worker.ts';
    import { runInNewContext } from 'node:vm';
    import { doesNotMatch,strictEqual } from 'node:assert/strict';
    const {outputFiles}=await build({
      bundle:true,plugins:[createComicWorkerPlugin()],write:false,
      stdin:{contents:"import source from './src/adapters/foliate/cbr-worker.ts?raw'; globalThis.worker=source;",resolveDir:process.cwd()},
    });
    const context={};
    runInNewContext(outputFiles[0].text,context);
    const {worker}=context;
    doesNotMatch(worker,/fetch\\(|importScripts\\(|import\\(|XMLHttpRequest/u);
    const results=[];
    const self={postMessage:(...args)=>results.push(args)};
    runInNewContext(worker,{self, TextEncoder, TextDecoder, Blob, Uint8Array, Response,DecompressionStream,atob});
    const input=new Uint8Array(readFileSync(0));
    await self.onmessage({data:{bytes:input,plan:inspectRar(input,1024**2)}});
    const [zip,transfer]=results.pop();
    if(typeof zip!=='string')strictEqual(transfer[0],zip.buffer);
    process.stdout.write(JSON.stringify({
      progress:results.map(([message])=>message), output:Buffer.from(zip).toString('base64')
    }));
  `;
  const { progress, output } = JSON.parse(
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      input: bytes,
      encoding: 'utf8',
    }),
  );
  return { progress, output: Buffer.from(output, 'base64') };
}

it('guards the pinned embedded decoder and transfers the ZIP with no remote loader', () => {
  expect(unzipSync(runWorker(archive()).output)['Notes.txt']).toEqual(Uint8Array.of(0, 255, 3));
  const invalid = runWorker(archive([{ name: '1.png', method: 0x33 }]));
  expect(invalid.output.toString()).toMatch(/failed|CRC/iu);
  expect(invalid.progress.every(({ processed }) => processed === 0)).toBe(true);
});

it('throttles progress for many tiny stored members without losing the final byte count', () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    name: i + '.txt',
    data: Uint8Array.of(4),
  }));
  const { progress, output } = runWorker(archive(entries));
  expect(progress.at(-1)).toEqual({ stage: 'converting', processed: 500, total: 500 });
  expect(progress.length).toBeLessThan(110);
  expect(unzipSync(output)['499.txt']).toEqual(Uint8Array.of(4));
});

/*
https://github.com/markokr/rarfile/blob/master/test/files/rar3-solid.rar
Git blob 7af51ae1ebf29875c3a7cf04c1f527f04ba44b9b
https://github.com/markokr/rarfile/blob/master/LICENSE
Copyright (c) 2005-2026 Marko Kreen <markokr@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
*/
const solid = Buffer.from(
  'UmFyIRoHADvQcwgADQAAAAAAAAArNHSAkCwAXAAAAAAIAAADoua3xbBmzD4dMwoApIEAAHN0ZXN0MS50eHQAwBEMzP6MnrD+MYGrrLG7QHeoCmTWSzeDwQe8AeCFku77th0ACCAACIjpeAzSDAdhOkF4S7Nun1IK2sonQLrnC2SKYnH7uACRnlAv2FX/+sZY6+vE14h+VJaHH03s2RZ0kJAsAA4AAAAACAAAA6Lmt8WwZsw+HTMKAKSBAABzdGVzdDIudHh0AMCxIACIB+vyCmn6/JTe0MQ9ewBABwA=',
  'base64',
);

const text = Array.from(
  { length: 512 },
  (_, number) => String(number).padStart(3, '0') + '\n',
).join('');

it('decodes both compressed number sequences in the packaged solid RAR4 worker', () => {
  const { progress, output } = runWorker(solid);
  const files = unzipSync(output);
  expect(Object.keys(files)).toEqual(['stest1.txt', 'stest2.txt']);
  for (const name of ['stest1.txt', 'stest2.txt']) {
    expect(files[name]).toHaveLength(2048);
    expect(new TextDecoder().decode(files[name])).toBe(text);
  }
  expect(progress).toContainEqual({ stage: 'converting', processed: 2048, total: 4096 });
  expect(progress.at(-1)).toEqual({ stage: 'converting', processed: 4096, total: 4096 });
});

it('decodes two independent solid groups with a stored attachment through the packaged worker', () => {
  const files = (prefix) => [
    {
      name: prefix + '/1.txt',
      data: solid.subarray(64, 156),
      method: 0x33,
      flags: 0x8080,
      size: 2048,
      crc: 0xc5b7e6a2,
    },
    {
      name: prefix + '/2.txt',
      data: solid.subarray(200, 214),
      method: 0x33,
      flags: 0x8090,
      size: 2048,
      crc: 0xc5b7e6a2,
    },
  ];
  const source = archive(
    [...files('one'), { name: 'page.png', flags: 0x8090 }, ...files('two')],
    8,
  );
  const filesInZip = unzipSync(runWorker(source).output);
  for (const name of ['one/1.txt', 'one/2.txt', 'two/1.txt', 'two/2.txt'])
    expect(new TextDecoder().decode(filesInZip[name])).toBe(text);
  expect(filesInZip['page.png']).toEqual(comicImage);
});
