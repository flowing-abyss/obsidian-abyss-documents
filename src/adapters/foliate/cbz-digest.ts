import type { BaseToken } from '../../document-core/save-coordinator.js';
import { baseTokenFor } from '../binary-write-boundary.js';

interface Result {
  bytes: Uint8Array<ArrayBuffer>;
  digest: ArrayBuffer | null;
}

type Input = Uint8Array<ArrayBuffer> | { src: string; size: number };

const script = `
async function read({src,size}) {
  if(typeof fetch!=='function') return null;
  const response = await fetch(src, {
    mode:'same-origin', redirect:'error', credentials:'omit', cache:'no-store'
  });
  if (response.status !== 200 || response.redirected) throw Error();
  if (!response.body?.getReader) return null;
  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    if (value.byteLength > size - offset) throw Error();
    bytes.set(value, offset);
    offset += value.byteLength;
  }
  if (offset !== size) throw Error();
  return bytes;
}
self.onmessage = async ({ data }) => {
  try {
    const bytes = ArrayBuffer.isView(data) ? data : await read(data);
    if (!bytes) return self.postMessage(null);
    const digest = await crypto.subtle.digest('SHA-256', bytes).catch(() => null);
    self.postMessage({bytes,digest},[bytes.buffer]);
  } catch {
    self.postMessage('failed');
  }
};`;

function start(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  try {
    return new Worker(url);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Only fresh reads and private working buffers may be transferred. A live archive
// has views into its backing store that must stay attached while the reader paints.
async function transfer(input: Input, signal: AbortSignal): Promise<Result | null> {
  const worker = start();
  if (worker === null) return null;
  let timer: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<Result | null>((resolve, reject) => {
      cancel = () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException('Verification aborted', 'AbortError'),
        );
      };
      signal.addEventListener('abort', cancel, { once: true });
      const fail = (): void => {
        reject(new Error('Could not verify the comic archive.'));
      };
      timer = window.setTimeout(fail, 60000);
      worker.onmessage = ({ data }: MessageEvent<Result | null | 'failed'>) => {
        if (data === 'failed') fail();
        else resolve(data);
      };
      worker.onerror = worker.onmessageerror = fail;
      worker.postMessage(input, 'src' in input ? [] : [input.buffer]);
    });
  } finally {
    window.clearTimeout(timer);
    if (cancel !== undefined) signal.removeEventListener('abort', cancel);
    worker.terminate();
  }
}

export async function workerDigest(
  input: Input,
  mtime: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; token: BaseToken } | null> {
  const byteSize = 'src' in input ? input.size : input.length;
  const result = await transfer(input, signal);
  signal.throwIfAborted();
  if (result === null) return null;
  const { bytes, digest } = result;
  if (bytes.length !== byteSize || (digest !== null && digest.byteLength !== 32))
    throw new Error('Incomplete comic data.');
  if (digest === null) return { bytes, token: await baseTokenFor(bytes, mtime) };
  const sha256 = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, '0')).join('');
  return { bytes, token: Object.freeze({ sha256, byteSize, mtime }) };
}
