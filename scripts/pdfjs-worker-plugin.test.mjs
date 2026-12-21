import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { adaptPdfjsWorkerSource } from './pdfjs-worker-plugin.mjs';

const worker = readFileSync(
  new URL(import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')),
  'utf8',
);

function freeTextWriter() {
  const source = adaptPdfjsWorkerSource(worker);
  const start = source.indexOf(
    'static createNewDict(',
    source.indexOf('class FreeTextAnnotation '),
  );
  const end = source.indexOf('static getPrintData(', start);
  class Dict extends Map {
    setIfNotExists() {}
    setIfArray() {}
    setIfNumber() {}
    setIfDefined(key, value) {
      if (value !== undefined) this.set(key, value);
    }
  }
  // eslint-disable-next-line sonarjs/code-eval -- Exercise the pinned worker's actual dictionary writer with local PDF primitives.
  const Writer = runInNewContext(`(class {${source.slice(start, end)}})`, {
    Dict,
    Name: { get: (value) => value },
    getModificationDate: () => '',
    getPdfColor: () => '',
    stringToAsciiOrUTF16BE: (value) => value,
  });
  return (apRef) => {
    const oldAnnotation = new Dict([['AP', 'old glyphs']]);
    return Writer.createNewDict({ oldAnnotation, value: 'Изменено' }, null, { apRef });
  };
}

describe('PDF.js FreeText persistence', () => {
  it('discards the previous appearance if the font cannot encode the edited label', () => {
    const write = freeTextWriter();
    const label = write(null);
    expect(label.get('Contents')).toBe('Изменено');
    expect(label.has('AP')).toBe(false);
    expect(write('replacement').get('AP').get('N')).toBe('replacement');
  });
  it('rejects a changed or duplicated worker binding', () => {
    expect(() => adaptPdfjsWorkerSource('')).toThrow(/FreeText/u);
    expect(() => adaptPdfjsWorkerSource(worker + worker)).toThrow(/FreeText/u);
  });
});
