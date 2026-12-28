import { unzipSync } from 'fflate';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { bindDecoder } from './comic-worker.mjs';

it('fails closed on a changed offline decoder', () => {
  expect(() => bindDecoder('new unreviewed parser')).toThrow();
});

it('guards the pinned embedded decoder and transfers the ZIP with no remote loader', () => {
  const script = `
    import { createComicWorkerPlugin } from './scripts/comic-worker.mjs';
    import { build } from 'esbuild';
    import { archive } from './src/adapters/foliate/cbr-fixture.test-support.ts';
    import { inspectRar } from './src/adapters/foliate/cbr-worker.ts';
    import { runInNewContext } from 'node:vm';
    import { doesNotMatch,strictEqual,match } from 'node:assert/strict';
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
    const run=async(bytes)=>self.onmessage({data:{bytes,plan:inspectRar(bytes,1024**2)}});
    await run(archive());
    const [[zip,transfer]]=results;
    strictEqual(transfer[0],zip.buffer);
    await run(archive([{name:'1.png',method:0x33}]));
    match(results[1][0],/failed|CRC/iu);
    process.stdout.write(zip);
  `;
  const zip = execFileSync(process.execPath, [
    '--import',
    'tsx',
    '--input-type=module',
    '--eval',
    script,
  ]);
  expect(unzipSync(zip)['Notes.txt']).toEqual(Uint8Array.of(0, 255, 3));
});
