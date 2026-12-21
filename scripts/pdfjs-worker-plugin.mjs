import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { adaptHighlightDisplay } from './pdfjs-highlight.mjs';
import { createMarkupClass } from './pdfjs-markup.mjs';

function bindMarkup(source) {
  function insertBefore(marker, binding) {
    if (source.split(marker).length !== 2)
      throw new Error(`PDF.js markup binding changed at ${marker}`);
    source = source.replace(marker, () => binding + '\n' + marker);
  }
  insertBefore(
    'class WidgetAnnotation extends Annotation {',
    `const AbyssMarkup = (${createMarkupClass.toString()})();`,
  );
  insertBefore(
    'switch (subtype) {\n      case "Link":\n        return new LinkAnnotation(parameters);',
    'if (ref instanceof Ref && AbyssMarkup.owns(dict, subtype)) return new AbyssMarkup(parameters);',
  );
  insertBefore(
    'const ref = Ref.fromString(annotation.id);',
    'if (annotation.abyssKind) await AbyssMarkup.checkTarget(this, annotation);',
  );
  // Native editors ignore per-object locks. Keep protected marks in the page
  // canvas and reject stale edit records before PDF.js can free their objects.
  // https://github.com/mozilla/pdf.js/blob/v6.5.438/src/core/annotation.js
  const editable = 'this.data.isEditable = !this.data.noHTML;';
  if (source.split(editable).length !== 5) throw new Error('PDF.js editability binding changed.');
  source = source.replaceAll(
    editable,
    'this.data.isEditable = !this.data.noHTML && !AbyssMarkup.restricted(this.flags);',
  );
  insertBefore(
    'if (annotation.deleted) {\n        deletedAnnotations.put(ref);',
    `if (!annotation.abyssKind) {
        const original = await this.xref.fetchAsync(ref);
        if (original instanceof Dict && AbyssMarkup.restricted(original.get("F")))
          throw new Error("Cannot change a protected annotation.");
      }`,
  );
  const dispatch =
    'switch (annotation.annotationType) {\n        case AnnotationEditorType.FREETEXT:\n          ';
  insertBefore(
    dispatch + 'if (!annotation.appearanceRef && !baseFontRef)',
    'if (annotation.abyssKind) { promises.push(AbyssMarkup.createNewAnnotation(xref, annotation, changes)); continue; }',
  );
  insertBefore(
    dispatch + 'promises.push(FreeTextAnnotation.createNewPrintAnnotation',
    'if (annotation.abyssKind) { promises.push(AbyssMarkup.createNewPrintAnnotation(annotationGlobals, xref, annotation, { evaluatorOptions: options })); continue; }',
  );
  return source;
}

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
  return adaptHighlightDisplay(bindMarkup(source))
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
