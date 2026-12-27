import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('loads the packaged core and viewer from a single local compressed module', () => {
  const script = `
    import {build} from 'esbuild';
    import {createPdfEnginesPlugin} from './scripts/pdfjs-engines.mjs';
    const result = await build({entryPoints:['src/adapters/pdf/pdf-engines.ts'],bundle:true,format:'esm',target:'es2022',write:false,minify:true,plugins:[createPdfEnginesPlugin()]});
    process.stdout.write(result.outputFiles[0].text);
  `;
  const contents = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
  });
  expect(contents.length).toBeLessThan(400000);
  expect(contents).toContain('revokeObjectURL');
  expect(contents).not.toContain('globalThis.pdfjsLib');
});
