declare module 'pdfjs-dist/build/pdf.mjs' {
  export * from 'pdfjs-dist';
}

declare module 'pdfjs-dist/legacy/build/pdf.mjs' {
  export * from 'pdfjs-dist';
}

declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs?gzip-z85' {
  const compressedWorker: string;

  export default compressedWorker;
  export const openjpeg: string;
  export const jbig2: string;
}
