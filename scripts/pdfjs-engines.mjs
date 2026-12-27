import { dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { encodePayload } from '../src/adapters/pdf/pdf-z85.ts';
import { createPdfjsCorePlugin } from './pdfjs-core-plugin.mjs';
import { createPdfjsViewerPlugin } from './pdfjs-viewer-plugin.mjs';

export function createPdfEnginesPlugin() {
  return {
    name: 'local-pdf-engines',
    setup(build) {
      build.onLoad({ filter: /[/\\]pdf-engines\.ts$/ }, async ({ path }) => {
        const dir = dirname(path);
        const result = await build.esbuild.build({
          stdin: {
            contents: `export * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
             export * as pdfjsViewer from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';`,
            resolveDir: dir,
          },
          bundle: true,
          minify: true,
          format: 'esm',
          target: 'es2022',
          write: false,
          legalComments: 'inline',
          plugins: [createPdfjsCorePlugin(), createPdfjsViewerPlugin()],
        });
        const payload = encodePayload(gzipSync(result.outputFiles[0].contents, { level: 9 }));
        return {
          resolveDir: dir,
          loader: 'js',
          contents: `
          import { gunzipSync } from 'fflate';
          import { decodePayload } from './pdf-z85.ts';
          export async function loadEngines() {
            const bytes = gunzipSync(decodePayload(${JSON.stringify(payload)}));
            const url = URL.createObjectURL(new Blob([bytes], {type:'text/javascript'}));
            try { return await import(url); }
            finally { URL.revokeObjectURL(url); }
          }`,
        };
      });
    },
  };
}
