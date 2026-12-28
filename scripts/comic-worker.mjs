import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const decoder = new URL(import.meta.resolve('unrarit'));
export const comicLicenses = [
  readFileSync(new URL('../LICENSE.md', decoder), 'utf8'),
  readFileSync('scripts/unrar-license.txt', 'utf8'),
].join('\n');

// unrarRaw allocates solid archives before returning the entry list. Bind only the
// embedded WASM primitive, after our own preflight, and keep the heap view live after growth.
export function bindDecoder(source) {
  if (
    createHash('sha256').update(source).digest('hex') !==
    'adf0b46f2077cda6e6a51487cf5a98ba3e862bf595af0a575f718f954810265c'
  )
    throw new Error('Review the pinned unrarit 0.0.6 worker binding.');
  return source
    .slice(
      source.indexOf('// Minimal WASM glue'),
      source.indexOf('// ─── Public decompression API'),
    )
    .replace('heap: () => instance.HEAPU8', 'heap: () => HEAPU8')
    .replace('const maxHeapSize = 2147483648;', 'const maxHeapSize = 192 * 1024 * 1024;');
}

async function buildComicWorker() {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      import { convertRar } from './src/adapters/foliate/cbr-worker.ts';
      ${bindDecoder(readFileSync(decoder, 'utf8'))}
      self.onmessage = async ({ data: { bytes, plan } }) => {
        let context;
        let wasm;
        const decode = async (input, member, solid, first) => {
          wasm ??= await getWasm();
          if (first && context) {
            wasm.freeContext(context);
            context = undefined;
          }
          context ??= wasm.allocContext();
          if (!context) throw Error('Decoder allocation failed.');
          const output = await wasmDecompress(wasm, context, input, member, solid, first);
          if (!solid) {
            wasm.freeContext(context);
            context = undefined;
          }
          return output;
        };
        try {
          const zip = await convertRar(bytes, plan, decode, progress => self.postMessage(progress));
          self.postMessage(zip, [zip.buffer]);
        } catch (error) {
          self.postMessage(error.message || 'RAR decompression failed.');
        } finally {
          if (context) wasm.freeContext(context);
        }
      };
    `,
    },
    bundle: true,
    minify: true,
    write: false,
    target: 'es2022',
  });
  const worker = outputFiles[0].text;
  if (/fetch\(|importScripts\(|import\(|XMLHttpRequest/u.test(worker))
    throw new Error('Unexpected remote loader in comic decoder.');
  return worker;
}

export function createComicWorkerPlugin() {
  return {
    name: 'comic-worker',
    setup(context) {
      context.onResolve({ filter: /cbr-worker\.ts\?raw$/ }, () => ({
        path: 'comic',
        namespace: 'comic-worker',
      }));
      context.onLoad({ filter: /.*/, namespace: 'comic-worker' }, async () => ({
        contents: await buildComicWorker(),
        loader: 'text',
        watchFiles: ['src/adapters/foliate/cbr-worker.ts', 'src/adapters/foliate/crc32.ts'],
      }));
    },
  };
}
