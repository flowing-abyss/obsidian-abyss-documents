declare module 'pdfjs-dist/build/pdf.mjs' {
  export * from 'pdfjs-dist';
}

declare module 'pdfjs-dist/legacy/build/pdf.mjs' {
  export * from 'pdfjs-dist';
}

declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs?gzip-base64' {
  const compressedWorkerBase64: string;

  export default compressedWorkerBase64;
  export const openjpeg: string;
  export const jbig2: string;
}
