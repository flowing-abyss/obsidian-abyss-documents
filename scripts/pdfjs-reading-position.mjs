function replaceOnce(source, marker, replacement) {
  if (source.split(marker).length !== 2)
    throw new Error(`PDF.js reading position binding changed at ${marker}`);
  return source.replace(marker, replacement);
}

// Use the native SaveDocument request without putting metadata in live editor storage.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/api.js
export function adaptReadingPositionTransport(source) {
  const bind = (marker, replacement) => {
    source = replaceOnce(source, marker, replacement);
  };
  bind(
    'saveDocument(printToPDF) {\n    return this._transport.saveDocument(printToPDF);\n  }',
    `$&
  async saveWithReadingPosition(readingPosition, positionOnly) {
    const result = await this._transport.saveDocument(null, readingPosition, positionOnly);
    if (!result.positionBytes) throw new Error("PDF worker cannot save the reading position.");
    return result.positionBytes;
  }`,
  );
  bind(
    'saveDocument(printToPDF = null)',
    'saveDocument(printToPDF = null, readingPosition = null, positionOnly = false)',
  );
  bind(
    'if (this.annotationStorage.size <= 0)',
    'if (!positionOnly && this.annotationStorage.size <= 0)',
  );
  bind(
    '} = this.annotationStorage.serializable;\n    return this.messageHandler.sendWithPromise("SaveDocument", {',
    `} = positionOnly ? SerializableEmpty : this.annotationStorage.serializable;
    return this.messageHandler.sendWithPromise("SaveDocument", {
      readingPosition,`,
  );
  bind(
    'this.#printToPDF = null;\n      this.annotationStorage.resetModified();',
    'if (positionOnly) return;\n      $&',
  );
  return source;
}

// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/core/worker.js
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/core/writer.js
export function adaptReadingPositionWriter(source) {
  const bind = (marker, replacement) => {
    source = replaceOnce(source, marker, replacement);
  };
  // documentInfo silently drops unreadable dictionaries and unsupported custom types.
  bind(
    'if (!(infoDict instanceof Dict)) {',
    `// PDF.js can display a recovered file even when an incremental
    // update of its damaged xref chain would be ignored on reopen.
    docInfo.abyssProtectedPosition = xref.countUpdatesAfter(0) === null ||
      xref.getCatalogObj().has("Perms");
    if (xref.trailer.has("Info") && (!(infoDict instanceof Dict) ||
        (infoDict.has("ReadingPosition") && typeof infoDict.get("ReadingPosition") !== "string"))) {
      docInfo.abyssInvalidPosition = true;
    }
    $&`,
  );
  bind('handler.on("SaveDocument", async function ({', '$&\n      readingPosition = null,');
  bind(
    'const changes = new RefMap();\n      const promises = [];\n      const newAnnotationsByPage =',
    'const positionOnly = readingPosition !== null && !annotationStorage?.size;\n      $&',
  );
  bind(
    'promises.push(pdfManager.ensureDoc("serializeXfaData", [annotationStorage]));\n      } else {',
    `promises.push(pdfManager.ensureDoc("serializeXfaData", [annotationStorage]));
      } else if (!positionOnly) {`,
  );
  // Append an independent dictionary to this save's changes before the early return.
  // Allocate missing Info before newRef, which PDF.js uses to compute trailer Size.
  bind(
    'const refs = await Promise.all(promises);\n      let xfaData = null;',
    `$&
      let positionInfo, positionInfoRef;
      if (readingPosition !== null) {
        const info = xref.trailer.get("Info");
        const meta = await pdfManager.ensureDoc("documentInfo");
        if (isPureXfa || meta.IsXFAPresent || meta.IsSignaturesPresent ||
            meta.abyssProtectedPosition || meta.abyssInvalidPosition) {
          throw new Error("Cannot write a reading position in this PDF.");
        }
        if (info?.has("ReadingPosition")) {
          const previous = info.get("ReadingPosition");
          if (typeof previous !== "string" || JSON.parse(stringToPDFString(previous))?.version !== 1) {
            throw new Error("Cannot replace an unsupported PDF reading position.");
          }
        }
        positionInfo = info?.clone() ?? new Dict(xref);
        positionInfo.set("ReadingPosition", stringToAsciiOrUTF16BE(readingPosition));
        const ref = xref.trailer.getRaw("Info");
        positionInfoRef = ref instanceof Ref ? ref : xref.getNewTemporaryRef();
        changes.put(positionInfoRef, {data: positionInfo});
      }`,
  );
  bind(
    'const xfa = acroForm instanceof Dict && acroForm.get("XFA") || null;',
    'const xfa = !positionOnly && acroForm instanceof Dict && acroForm.get("XFA") || null;',
  );
  bind(
    'const xrefInfo = xref.trailer.get("Info") || null;',
    'const xrefInfo = positionInfo || xref.trailer.get("Info") || null;',
  );
  bind(
    'infoRef: xref.trailer.getRaw("Info") || null,',
    'infoRef: positionInfoRef || xref.trailer.getRaw("Info") || null,',
  );
  // A stock worker ignores unknown arguments. Require an explicit acknowledgement.
  bind(
    'xref.resetNewTemporaryRef();\n      });',
    'xref.resetNewTemporaryRef();\n      }).then(bytes => readingPosition === null ? bytes : {positionBytes: bytes});',
  );
  return source;
}
