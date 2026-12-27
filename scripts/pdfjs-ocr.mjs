function insertBefore(source, marker, binding) {
  if (source.split(marker).length !== 2) throw new Error('PDF.js OCR binding changed at ' + marker);
  return source.replace(marker, () => binding + '\n' + marker);
}

export function adaptOcrTransport(source) {
  return insertBefore(
    source,
    'saveDocument(printToPDF) {',
    `
  abyssOcr(output, pageIndex) {
    return this._transport.messageHandler.sendWithPromise("AbyssOcr", {output, pageIndex});
  }`,
  );
}

export function adaptOcrWorker(source) {
  return insertBefore(
    source,
    'handler.on("SaveDocument", async function ({',
    `handler.on("AbyssOcr", ${transferOcr.toString()});`,
  );
}

// Serialized into the existing worker. Use its parser, temporary references and writer.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/core/worker.js
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/core/writer.js
async function transferOcr({ output, pageIndex }) {
  const stream = await pdfManager.requestLoadedStream();
  const document = pdfManager.pdfDocument;
  const { xref, numPages, startXRef } = document;
  const changes = new RefMap();
  const fonts = new Map();

  function add(data, ref = xref.getNewTemporaryRef()) {
    changes.put(ref, { data });
    return ref;
  }

  function check(condition) {
    if (!condition)
      throw new Error('Unsupported or unsafe OCRmyPDF layer. Use OCRmyPDF 17.16.0 with Tesseract.');
  }

  function checkDocument(doc) {
    const { xref } = doc;
    const catalog = xref.getCatalogObj();
    const form = catalog.get('AcroForm');
    // Signed fields need not have SigFlags. Inspect nested fields as well.
    function signed(fields, seen = new Set()) {
      return (
        !Array.isArray(fields) ||
        fields.some((field) => {
          if (!isDict(field) || seen.has(field)) return true;
          seen.add(field);
          return (
            isName(field.get('FT'), 'Sig') ||
            isDict(field.get('V'), 'Sig') ||
            (field.has('Kids') && signed(field.getArray('Kids'), seen))
          );
        })
      );
    }
    if (
      xref.encrypt ||
      xref.trailer.has('Encrypt') ||
      xref.countUpdatesAfter(0) === null ||
      catalog.has('Perms') ||
      (catalog.has('AcroForm') &&
        (!isDict(form) ||
          form.has('XFA') ||
          form.get('SigFlags') ||
          (form.has('Fields') && signed(form.getArray('Fields')))))
    ) {
      throw new Error(
        'Signed, encrypted or unsupported PDF. Choose an unsigned, unprotected copy.',
      );
    }
  }

  function keys(dict, allowed) {
    check(isDict(dict) && [...dict.getKeys()].every((key) => allowed.includes(key)));
  }

  function vector(values, size) {
    check(Array.isArray(values) && values.length === size && values.every(Number.isFinite));
    return values;
  }

  function matrix(values) {
    const [a, b, c, d] = vector(values, 6);
    const determinant = a * d - b * c;
    check(Number.isFinite(determinant) && determinant !== 0);
    return values;
  }

  function textFont(operands, names) {
    const [name, size] = operands;
    check(
      operands.length === 2 &&
        isName(name) &&
        names.has(name.name) &&
        Number.isFinite(size) &&
        size > 0,
    );
    return '/' + name.name;
  }

  function serialize(value) {
    return typeof value === 'number' ? numberToPDFString(value) : value;
  }

  function* operations(form) {
    const lexer = new Lexer(form);
    let operands = [];
    for (let token; (token = lexer.getObj()) !== EOF;) {
      if (isCmd(token)) {
        yield [token.cmd, operands];
        operands = [];
      } else {
        check(operands.length < 6);
        operands.push(token);
      }
    }
    check(!operands.length);
  }

  // Only accept the renderer format observed in OCRmyPDF 17.16.0. Re-emit
  // validated tokens so malformed text strings cannot introduce operators.
  function invisibleText(form, names) {
    const lines = [];
    let depth = 0,
      inText = false,
      invisible = false,
      font = false,
      hasText = false;
    for (const [op, operands] of operations(form)) {
      const [first] = operands;
      switch (op) {
        case 'BT':
          check(!inText && !operands.length);
          inText = true;
          invisible = font = false;
          break;
        case 'ET':
          check(inText && !operands.length);
          inText = false;
          break;
        case 'Tr':
          check(inText && operands.length === 1 && first === 3);
          invisible = true;
          break;
        case 'Tf':
          check(inText);
          font = true;
          operands[0] = textFont(operands, names);
          break;
        case 'Tj':
          check(inText && invisible && font && operands.length === 1 && typeof first === 'string');
          hasText ||= first.length > 0;
          operands[0] = '(' + escapeString(first) + ')';
          break;
        case 'q':
        case 'Q':
          depth += op === 'q' ? 1 : -1;
          check(!inText && !operands.length && depth >= 0);
          break;
        case 'cm':
          check(!inText);
          matrix(operands);
          break;
        case 'Td':
          vector(operands, 2);
          break;
        case 'Tz':
        case 'J':
        case 'w':
          vector(operands, 1);
          break;
        default:
          check(false);
      }
      lines.push([...operands.map(serialize), op].join(' '));
    }
    check(!depth && !inText);
    return hasText ? lines.join('\n') : null;
  }

  function streamDict(stream, allowed) {
    check(stream instanceof BaseStream);
    const { dict } = stream;
    keys(dict, ['Length', 'Filter', ...allowed]);
    check(!dict.has('Filter') || isName(dict.get('Filter'), 'FlateDecode'));
    return dict;
  }

  // Do not copy a foreign object graph wholesale. Follow only the expected
  // Type0 -> CIDFontType2 -> TrueType edges and rebuild each stream dictionary.
  function fontData(stream) {
    const source = streamDict(stream, ['Length1']);
    const dict = new Dict(xref);
    if (source.has('Length1')) {
      check(Number.isSafeInteger(source.get('Length1')));
      dict.set('Length1', source.get('Length1'));
    }
    const data = stream.getBytes();
    return add(new Stream(data, 0, data.length, dict));
  }

  function importFont(source) {
    if (fonts.has(source)) return fonts.get(source);
    keys(source, ['Type', 'Subtype', 'BaseFont', 'Encoding', 'DescendantFonts', 'ToUnicode']);
    check(
      isName(source.getRaw('Type'), 'Font') &&
        isName(source.getRaw('Subtype'), 'Type0') &&
        isName(source.getRaw('Encoding'), 'Identity-H') &&
        isName(source.getRaw('BaseFont')),
    );
    const descendants = source.getArray('DescendantFonts');
    check(Array.isArray(descendants) && descendants.length === 1);
    const [cid] = descendants;
    keys(cid, [
      'Type',
      'Subtype',
      'BaseFont',
      'CIDSystemInfo',
      'CIDToGIDMap',
      'FontDescriptor',
      'W',
      'DW',
    ]);
    check(
      isName(cid.getRaw('Type'), 'Font') &&
        isName(cid.getRaw('Subtype'), 'CIDFontType2') &&
        isName(cid.getRaw('BaseFont')) &&
        Number.isFinite(cid.getRaw('DW')),
    );
    const widths = cid.getRaw('W');
    check(
      Array.isArray(widths) &&
        widths.every((w) => Number.isFinite(w) || (Array.isArray(w) && w.every(Number.isFinite))),
    );
    const system = cid.get('CIDSystemInfo');
    keys(system, ['Registry', 'Ordering', 'Supplement']);
    check(
      typeof system.getRaw('Registry') === 'string' &&
        typeof system.getRaw('Ordering') === 'string' &&
        Number.isFinite(system.getRaw('Supplement')),
    );
    const descriptor = cid.get('FontDescriptor');
    const metrics = [
      'Flags',
      'Ascent',
      'CapHeight',
      'Descent',
      'ItalicAngle',
      'MissingWidth',
      'StemV',
    ];
    keys(descriptor, ['Type', 'FontName', 'FontBBox', 'FontFile2', ...metrics]);
    check(
      isName(descriptor.getRaw('Type'), 'FontDescriptor') &&
        isName(descriptor.getRaw('FontName')) &&
        metrics.every((key) => !descriptor.has(key) || Number.isFinite(descriptor.getRaw(key))),
    );
    vector(descriptor.getRaw('FontBBox'), 4);
    const desc = descriptor.clone();
    if (descriptor.has('FontFile2')) desc.set('FontFile2', fontData(descriptor.get('FontFile2')));
    const child = cid.clone();
    child.set('CIDSystemInfo', system.clone());
    child.set('CIDToGIDMap', fontData(cid.get('CIDToGIDMap')));
    child.set('FontDescriptor', add(desc));
    const font = source.clone();
    font.set('DescendantFonts', [add(child)]);
    font.set('ToUnicode', fontData(source.get('ToUnicode')));
    const ref = add(font);
    fonts.set(source, ref);
    return ref;
  }

  function importLayer(form) {
    const dict = streamDict(form, ['Type', 'Subtype', 'FormType', 'BBox', 'Resources']);
    check(
      isName(dict.get('Type'), 'XObject') &&
        isName(dict.get('Subtype'), 'Form') &&
        dict.get('FormType') === 1,
    );
    const bbox = vector(dict.getArray('BBox'), 4);
    const resources = dict.get('Resources');
    keys(resources, ['Font']);
    const source = resources.has('Font') ? resources.get('Font') : Dict.empty;
    check(isDict(source));
    const names = new Set(source.getKeys());
    check([...names].every((name) => /^F\d+$/u.test(name)));
    const text = invisibleText(form, names);
    if (!text) return null;
    const imported = new Dict(xref);
    for (const [name, font] of source) imported.set(name, importFont(font));
    const target = new Dict(xref);
    target.set('Font', imported);
    const layer = new Dict(xref);
    layer.set('Type', Name.get('XObject'));
    layer.set('Subtype', Name.get('Form'));
    layer.set('FormType', 1);
    layer.set('BBox', bbox);
    layer.set('Resources', target);
    return add(new StringStream(text, layer));
  }

  async function hasText(page) {
    let found = false;
    await page.extractTextContent({
      handler,
      task,
      sink: {
        desiredSize: 100,
        enqueue({ items }) {
          found ||= items.some((item) => item.str?.trim());
        },
      },
    });
    return found;
  }

  async function contents(page) {
    // qpdf coalesces streams with a newline only when one is missing.
    // PDF.js StreamsSequenceStream would insert a second one unconditionally.
    const content = page.content;
    if (!Array.isArray(content)) return (await page.getContentStream()).getString().trim();
    let joined = '';
    for (const stream of content) {
      check(stream instanceof BaseStream && !stream.isImageStream);
      joined += stream.getString();
      if (!joined.endsWith('\n')) joined += '\n';
    }
    return joined.trim();
  }

  async function graft(page, result) {
    const before = await contents(page);
    const after = await contents(result);
    if (after === before) return;
    check(after.endsWith(before));
    const prefix = after.slice(0, after.length - before.length);
    const lexer = new Lexer(new StringStream(prefix));
    check(isCmd(lexer.getObj(), 'q'));
    let name = lexer.getObj();
    let transform = [1, 0, 0, 1, 0, 0];
    if (typeof name === 'number') {
      transform = matrix([name, ...Array.from({ length: 5 }, () => lexer.getObj())]);
      check(isCmd(lexer.getObj(), 'cm'));
      name = lexer.getObj();
    }
    check(
      isName(name) &&
        /^OCR-[A-Za-z0-9_-]+$/u.test(name.name) &&
        isCmd(lexer.getObj(), 'Do') &&
        isCmd(lexer.getObj(), 'Q') &&
        lexer.getObj() === EOF,
    );
    const resources = page.resources.clone();
    const objects = resources.get('XObject')?.clone() ?? new Dict(xref);
    const source = result.resources.get('XObject');
    check(isDict(source) && !objects.has(name.name) && source.has(name.name));
    check(
      [...source.getKeys()].every(
        (key) => !key.startsWith('OCR-') || key === name.name || objects.has(key),
      ),
    );
    if (await hasText(page)) return;
    const form = importLayer(source.get(name.name));
    if (!form) return;
    let key = 'AbyssOCR';
    while (objects.has(key)) key += '_';
    objects.set(key, form);
    resources.set('XObject', objects);
    const dict = page.pageDict.clone();
    dict.set('Resources', resources);
    const raw = dict.getRaw('Contents');
    const resolved = dict.get('Contents');
    const refs = Array.isArray(resolved) ? resolved : [raw].filter(Boolean);
    check(refs.every((ref) => ref instanceof Ref));
    const suffix =
      '\nQ q ' + transform.map(numberToPDFString).join(' ') + ' cm /' + key + ' Do Q\n';
    dict.set('Contents', [
      add(new StringStream('q\n', new Dict(xref))),
      ...refs,
      add(new StringStream(suffix, new Dict(xref))),
    ]);
    add(dict, page.ref);
  }

  async function processPage(i) {
    const page = await pdfManager.getPage(i);
    if (!(page.ref instanceof Ref))
      throw new Error('Unsupported page reference. Repair the PDF before OCR.');
    if (!src) {
      if (page.pageDict.has('Annots')) {
        const dict = page.pageDict.clone();
        dict.delete('Annots');
        add(dict, page.ref);
      }
      return;
    }
    const result = await src.getPage(i);
    if (
      page.rotate !== result.rotate ||
      page.userUnit !== result.userUnit ||
      !isArrayEqual(page.cropBox, result.cropBox) ||
      !isArrayEqual(page.mediaBox, result.mediaBox)
    ) {
      throw new Error(
        'OCR changed the page geometry. Check the original PDF and OCRmyPDF version.',
      );
    }
    if (pageIndex === undefined || i === pageIndex) await graft(page, result);
  }

  let src;
  const task = new WorkerTask('OCR');
  startWorkerTask(task);
  try {
    checkDocument(document);
    if (output !== undefined) {
      check(output instanceof Uint8Array && output.length);
      src = new LocalPdfManager({
        source: output,
        docId: 'ocrOut',
        evaluatorOptions: { ...pdfManager.evaluatorOptions },
        enableXfa: false,
        handler,
      });
      await src.initDocument(false);
      checkDocument(src.pdfDocument);
      if (
        src.pdfDocument.numPages !== numPages ||
        (pageIndex !== undefined &&
          (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= numPages))
      ) {
        throw new Error(
          'OCR page count changed or page selection is invalid. Reopen the original PDF.',
        );
      }
    }
    for (let i = 0; i < numPages; i++) {
      task.ensureNotTerminated();
      await processPage(i);
    }
    if (!changes.size) return src ? null : stream.bytes;
    const trailer = xref.trailer;
    const xrefInfo = {
      rootRef: trailer.getRaw('Root'),
      newRef: xref.getNewTemporaryRef(),
      infoRef: trailer.getRaw('Info'),
      infoMap: new Map(),
      fileIds: trailer.get('ID'),
      startXRef,
      filename: 'ocr.pdf',
    };
    return await incrementalUpdate({
      originalData: stream.bytes,
      xrefInfo,
      changes,
      xref,
      useXrefStream: isDict(xref.topDict, 'XRef'),
    });
  } finally {
    src?.terminate();
    xref.resetNewTemporaryRef();
    finishWorkerTask(task);
  }
}
