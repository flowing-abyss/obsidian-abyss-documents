export async function decodeComicImage(
  blob: Blob,
  owner: Window,
  signal: AbortSignal,
  draw?: (image: HTMLImageElement) => void,
): Promise<void> {
  signal.throwIfAborted();
  const urls = (owner as Window & typeof globalThis).URL;
  const image = owner.document.createElement('img');
  const url = urls.createObjectURL(blob);
  let cancel: () => void;
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  const release = (): void => {
    image.removeAttribute('src');
    urls.revokeObjectURL(url);
  };
  const stop = (): void => {
    release();
    cancel();
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    image.src = url;
    await Promise.race([image.decode(), cancelled]);
    signal.throwIfAborted();
    draw?.(image);
  } finally {
    signal.removeEventListener('abort', stop);
    if (!signal.aborted) release();
  }
}
