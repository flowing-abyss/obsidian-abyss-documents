import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

// PDF.js 6.5 clones the old FreeText dictionary even if Helvetica cannot encode
// the new caption. Remove its stale appearance before setting any replacement.
export function adaptPdfjsWorkerSource(source) {
  const marker = 'freetext.delete("RC");';
  if (source.split(marker).length !== 2) throw new Error('PDF.js FreeText binding changed.');
  // PDF.js 6.5.438 passes the text state into a nested Form XObject but
  // drops the page's annotation intersector. Keep the existing glyph pass.
  // https://github.com/mozilla/pdf.js/blob/v6.5.438/src/core/evaluator.js
  const form = 'stateManager: xObjStateManager,\n                includeMarkedContent,';
  if (source.split(form).length !== 2) throw new Error('PDF.js Form text binding changed.');
  return source
    .replace(marker, '$& freetext.delete("AP");')
    .replace(form, 'stateManager: xObjStateManager, intersector, includeMarkedContent,');
}

export function createPdfjsWorkerPlugin() {
  return {
    name: 'gzip-base64',
    setup(build) {
      build.onResolve(
        { filter: /^pdfjs-dist\/legacy\/build\/pdf\.worker\.mjs\?gzip-base64$/ },
        () => ({
          namespace: 'gzip-base64',
          path: import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs'),
        }),
      );
      build.onLoad({ filter: /.*/, namespace: 'gzip-base64' }, ({ path }) => {
        const workerSource = adaptPdfjsWorkerSource(readFileSync(new URL(path), 'utf8'));
        const compressedWorker = gzipSync(workerSource, { level: 9 });
        return {
          contents: `export default ${JSON.stringify(compressedWorker.toString('base64'))};`,
          loader: 'js',
        };
      });
    },
  };
}
