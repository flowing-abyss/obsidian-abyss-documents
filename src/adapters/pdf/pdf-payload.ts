// Keep the lazy import narrow so the bundle only includes the gzip reader.
export { gunzipSync } from 'fflate';
export * as workerPayload from 'pdfjs-dist/legacy/build/pdf.worker.mjs?gzip-base64';
