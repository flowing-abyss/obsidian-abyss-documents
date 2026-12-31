import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { encodePayload } from '../src/adapters/pdf/pdf-z85.ts';
import { adaptHighlightDisplay } from './pdfjs-highlight.mjs';
import { createMarkupClass } from './pdfjs-markup.mjs';
import { adaptOcrWorker } from './pdfjs-ocr.mjs';
import { adaptReadingPositionWriter } from './pdfjs-reading-position.mjs';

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
  // skimpdf 1.4.7 can embed only /SkimContents. Dict.get uses the second
  // key only when the first is absent, so even an empty /Contents wins.
  const textSubtypes = '["Highlight","Underline","StrikeOut"]';
  const contents = 'this.setContents(dict.get("Contents"));';
  if (source.split(contents).length !== 2)
    throw new Error('PDF.js markup contents binding changed.');
  source = source.replace(
    contents,
    `this.setContents(dict.get("Contents", ${textSubtypes}.includes(subtype) ? "SkimContents" : undefined));`,
  );
  // The text editor handles all three standard subtypes. Preserve PDF.js's
  // original display appearance until the user actually changes the style.
  for (const type of ['Underline', 'StrikeOut']) {
    const marker = `return new ${type}Annotation(parameters);`;
    if (source.split(marker).length !== 2) throw new Error('PDF.js text markup binding changed.');
    source = source.replace(
      marker,
      `{
      const mark = new ${type}Annotation(parameters);
      if (ref instanceof Ref && mark.data.quadPoints && !mark.data.noHTML && !AbyssMarkup.restricted(mark.flags)) {
        mark.data.isEditable = true;
        mark.data.abyssTextStyle = "${type.toLowerCase()}";
      }
      return mark;
    }`,
    );
  }
  insertBefore(
    'annotation.oldAnnotation = obj.clone();',
    'if (annotation.abyssTextStyle) AbyssMarkup.restoreTextGeometry(annotation, obj);',
  );
  const subtypeMarker = 'highlight.setIfNotExists("Subtype", Name.get("Highlight"));';
  // Only an edited or deleted comment carries a popup. Drop the old private
  // string from the clone before PDF.js writes or clears standard /Contents.
  insertBefore(
    subtypeMarker,
    `if (annotation.popup && ${textSubtypes}.includes(highlight.get("Subtype")?.name) &&
      typeof highlight.get("SkimContents") === "string") highlight.delete("SkimContents");
    if(annotation.abyssTextStyle) {
    const subtype = {highlight:'Highlight',underline:'Underline',strikeout:'StrikeOut'}[annotation.abyssTextStyle];
    if(!subtype || (oldAnnotation && !${textSubtypes}.includes(oldAnnotation.get('Subtype')?.name))) throw new Error('Unexpected text annotation target.');
    highlight.set("Subtype",Name.get(subtype));
  }`,
  );
  insertBefore(
    'const appearanceBuffer = [`${getPdfColor(color, true)}`, "/R0 gs"];\n    const buffer = [];',
    'if(annotation.abyssTextStyle === "underline" || annotation.abyssTextStyle === "strikeout") return AbyssMarkup.textLineStream(annotation,xref);',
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
  // Only the fallback Annotation honors Invisible. Compare class identity so
  // the minifier can rename classes and functions throughout the worker.
  const subtypeCheck = 'this.constructor.name !== "Annotation"';
  if (source.split(subtypeCheck).length !== 2) throw new Error('PDF.js Invisible binding changed.');
  return adaptOcrWorker(adaptReadingPositionWriter(adaptHighlightDisplay(bindMarkup(source))))
    .replace(marker, '$& freetext.delete("AP");')
    .replace(subtypeCheck, 'this.constructor !== Annotation')
    .replace(form, 'stateManager: xObjStateManager, intersector, includeMarkedContent,');
}

export function compactPdfjsWorker(source, transformSync) {
  return transformSync(adaptPdfjsWorkerSource(source), {
    minify: true,
    treeShaking: true,
    legalComments: 'inline',
  }).code;
}

function compress(data) {
  // Smaller deflate blocks compress the bundled PDF worker better.
  return JSON.stringify(encodePayload(gzipSync(data, { level: 9, memLevel: 6 })));
}

function decoderAsset(filename) {
  return readFileSync(new URL(import.meta.resolve(`pdfjs-dist/wasm/${filename}`)));
}

export function createPdfjsWorkerPlugin() {
  return {
    name: 'gzip-z85',
    setup(build) {
      build.onResolve(
        { filter: /^pdfjs-dist\/legacy\/build\/pdf\.worker\.mjs\?gzip-z85$/ },
        () => ({
          namespace: 'gzip-z85',
          path: import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs'),
        }),
      );
      build.onLoad({ filter: /.*/, namespace: 'gzip-z85' }, ({ path }) => {
        const workerSource = compactPdfjsWorker(
          readFileSync(new URL(path), 'utf8'),
          build.esbuild.transformSync,
        );
        const licenses = [
          'LICENSE_OPENJPEG',
          'LICENSE_PDFJS_OPENJPEG',
          'LICENSE_JBIG2',
          'LICENSE_PDFJS_JBIG2',
        ]
          .map(
            (name) =>
              `/*! ${name}\n${decoderAsset(name).toString('utf8').replaceAll('*/', '* /')} */`,
          )
          .join('\n');
        return {
          contents: `${licenses}
            export default ${compress(workerSource)};
            export const openjpeg = ${compress(decoderAsset('openjpeg.wasm'))};
            export const jbig2 = ${compress(decoderAsset('jbig2.wasm'))};`,
          loader: 'js',
        };
      });
    },
  };
}
