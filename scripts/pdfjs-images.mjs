// Both ordinary and repeated XObjects delegate to these inline painters.
// The pixels of a soft mask can determine opacity through their luminance.
// https://github.com/mozilla/pdf.js/blob/v6.5.438/src/display/canvas.js#L4148-L4338
export function adaptImageInversion(source) {
  function replace(before, after) {
    if (source.split(before).length !== 2)
      throw new Error(`PDF.js image binding changed at ${before}`);
    source = source.replace(before, after);
  }

  // WebKit can lack canvas filters. Invert only a private scratch canvas, using
  // the downsampled surface when available and leaving shared bitmaps intact.
  replace(
    '  paintInlineImageXObject(opIdx, imgData) {',
    `  #imageInversion;
  get #invertImages() {
    return this.pageColors?.invertImages === true && this.smaskStack.length === 0;
  }
  #invertImagePixels(image, entry) {
    if (!entry) {
      entry = this.canvasFactory.create(image.width ?? image.displayWidth, image.height ?? image.displayHeight);
      entry.context.drawImage(image, 0, 0);
    }
    this.#imageInversion ??= new TransferMapsFallback([Util.identity0to256Map.slice().reverse()]);
    this.#imageInversion.applyToCanvas(entry.context);
    return entry;
  }
$&`,
  );
  replace(
    '    drawImageAtIntegerCoords(ctx, scaled.img, 0, 0, scaled.paintWidth, scaled.paintHeight, 0, -height, width, height);',
    `    if (this.#invertImages) {
      if (FeatureTest.isCanvasFilterSupported) {
        ctx.filter = "invert(1)";
      } else {
        const entry = this.#invertImagePixels(scaled.img, scaled.tmpCanvas ?? inlineImgCanvas);
        if (!scaled.tmpCanvas) inlineImgCanvas = entry;
        scaled.img = entry.canvas;
      }
    }
$&`,
  );
  // Direct bitmap draws still carry the PDF transfer filter on the context.
  // For scratch canvases PDF.js has already applied it to the image.
  replace(
    '    for (const entry of map) {\n      ctx.save();',
    `    const invertImages = this.#invertImages;
    if (invertImages && !FeatureTest.isCanvasFilterSupported) {
      inlineImgCanvas = this.#invertImagePixels(imgToPaint, inlineImgCanvas);
      imgToPaint = inlineImgCanvas.canvas;
    }
$&
      if (invertImages && FeatureTest.isCanvasFilterSupported) {
        ctx.filter = !inlineImgCanvas && ctx.filter && ctx.filter !== "none"
          ? ctx.filter + " invert(1)" : "invert(1)";
      }`,
  );
  return source;
}
