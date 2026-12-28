import { browser, expect } from '@wdio/globals';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { sampleBook } from '../../src/adapters/foliate/fixture.test-support.js';

function bookWithAssets(
  text: string,
  layout: 'reflowable' | 'pre-paginated',
  assets: Record<string, [string, Uint8Array]>,
  head = '',
): Uint8Array {
  const files = unzipSync(sampleBook(text, layout));
  const { 'package.opf': opf, 'a.xhtml': chapter, mimetype } = files;
  if (opf == null || chapter == null || mimetype == null)
    throw new Error('Missing EPUB fixture entries.');
  const items = Object.entries(assets).map(([href, [type, data]], index) => {
    files[href] = Uint8Array.from(data);
    return `<item id="asset${String(index)}" href="${href}" media-type="${type}"/>`;
  });
  files['package.opf'] = strToU8(
    strFromU8(opf).replace('</manifest>', `${items.join('')}</manifest>`),
  );
  files['a.xhtml'] = strToU8(strFromU8(chapter).replace('</head>', `${head}</head>`));
  return zipSync({ ...files, mimetype: [mimetype, { level: 0 }] });
}

async function openBook(bytes: Uint8Array): Promise<void> {
  await browser.executeObsidian(async ({ app }, data) => {
    const file = await app.vault.createBinary(
      `Documents/Publisher-${String(Date.now())}.epub`,
      Uint8Array.from(data).buffer,
    );
    await app.workspace.getLeaf(false).openFile(file);
  }, Array.from(bytes));
}

export async function checkFixedPage(): Promise<void> {
  const bytes = bookWithAssets(
    '<img src="plate.svg" alt="Plate"/>',
    'pre-paginated',
    {
      'plate.svg': [
        'image/svg+xml',
        strToU8(
          '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="630"><rect width="420" height="630" fill="green"/></svg>',
        ),
      ],
    },
    '<style>body,p{margin:0}img{display:block}</style>',
  );
  await openBook(bytes);
  const measure = async () =>
    browser.execute(() => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = host?.contentDocument?.querySelector('foliate-fxl') as
        (Element & { getContents(): Array<{ doc: Document }> }) | null;
      const doc = renderer
        ?.getContents()
        .find((entry) => entry.doc.querySelector('img') != null)?.doc;
      const img = doc?.querySelector('img');
      const frame = doc?.defaultView?.frameElement;
      if (frame == null || img?.complete !== true) return null;
      const bounds = img.getBoundingClientRect();
      return [
        img.naturalWidth,
        img.naturalHeight,
        frame.clientWidth,
        frame.clientHeight,
        bounds.left,
        bounds.top,
        bounds.right,
        bounds.bottom,
      ];
    });
  await browser.waitUntil(async () => (await measure()) !== null);
  expect(await measure()).toEqual([420, 630, 420, 630, 0, 0, 420, 630]);
}

export async function checkPublisherFont(): Promise<void> {
  const bytes = bookWithAssets(
    '<span xmlns:epub="http://www.idpf.org/2007/ops" epub:type="title"><span id="narrow">iiii</span><span id="wide">WWWW</span></span>',
    'reflowable',
    {
      'style/layout.css': [
        'text/css',
        strToU8(
          '@import "fonts/faces.css" screen; @namespace epub "http://www.idpf.org/2007/ops"; [epub|type] { font-family: Publisher, monospace; font-size:12px; line-height:16px }',
        ),
      ],
      'style/fonts/faces.css': [
        'text/css',
        strToU8(
          '@font-face { font-family: Publisher; src: url("../../regular.ttf") format("truetype") }',
        ),
      ],
      'regular.ttf': [
        'font/ttf',
        readFileSync(
          new URL(
            '../../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf',
            import.meta.url,
          ),
        ),
      ],
    },
    '<link rel="stylesheet" href="style/layout.css"/>',
  );
  await openBook(bytes);
  const measure = async () =>
    browser.execute(async () => {
      const host = document.querySelector<HTMLIFrameElement>('.abyss-book-frame');
      const renderer = host?.contentDocument?.querySelector('foliate-paginator') as
        (Element & { getContents(): Array<{ doc: Document }> }) | null;
      const doc = renderer?.getContents()[0]?.doc;
      const narrow = doc?.getElementById('narrow');
      const wide = doc?.getElementById('wide');
      if (doc?.defaultView == null || narrow == null || wide == null) return null;
      const style = doc.defaultView.getComputedStyle(narrow);
      const base = parseFloat(doc.defaultView.getComputedStyle(doc.documentElement).fontSize);
      await doc.fonts.ready;
      return {
        family: style.fontFamily,
        scaled:
          Math.abs(parseFloat(style.fontSize) - base * 0.75) < 0.1 &&
          Math.abs(parseFloat(style.lineHeight) - base) < 0.1,
        loaded: Array.from(doc.fonts).some(
          (face) => face.family === 'Publisher' && face.status === 'loaded',
        ),
        proportional: wide.getBoundingClientRect().width > 2 * narrow.getBoundingClientRect().width,
      };
    });
  await browser.waitUntil(async () => (await measure()) !== null);
  expect(await measure()).toEqual({
    family: 'Publisher, monospace',
    scaled: true,
    loaded: true,
    proportional: true,
  });
}
