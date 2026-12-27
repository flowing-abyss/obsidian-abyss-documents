import { expect, it, vi } from 'vitest';
import { pdfOcr } from './pdf-ocr.js';

function setup() {
  const page = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 400 * scale }),
    render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
  };
  const getPage = vi.fn(async () => page);
  const destroy = vi.fn(async () => undefined);
  const abyssOcr = vi.fn(
    async (out?: Uint8Array): Promise<Uint8Array | null> => out ?? new Uint8Array([5]),
  );
  const getDocument = vi.fn(() => ({ promise: Promise.resolve({ abyssOcr }), destroy }));
  const engine = pdfOcr({ getPage } as never, { getDocument } as never);
  const abort = new AbortController();
  return { engine, getPage, page, getDocument, destroy, abyssOcr, abort };
}

it('prepares and grafts on an isolated proxy and forwards the selected page', async () => {
  const { engine, abyssOcr, destroy, abort } = setup();
  const recognize = vi.fn(async () => new Uint8Array([9]));
  expect(await engine.process(new Uint8Array([4]), recognize, 2, abort.signal)).toEqual(
    new Uint8Array([9]),
  );
  expect(recognize).toHaveBeenCalledWith(new Uint8Array([5]));
  expect(abyssOcr).toHaveBeenLastCalledWith(new Uint8Array([9]), 2);
  expect(destroy).toHaveBeenCalledOnce();
});
it('destroys a temporary proxy after cancellation without applying stale results', async () => {
  const { engine, abyssOcr, destroy, abort } = setup();
  await expect(
    engine.process(
      new Uint8Array(),
      async () => {
        abort.abort();
        return new Uint8Array();
      },
      undefined,
      abort.signal,
    ),
  ).rejects.toThrow();
  expect(abyssOcr).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});
it('renders a bounded sample without annotations from the right page', async () => {
  const { engine, getPage, page, abort } = setup();
  const canvas = document.createElement('canvas');
  Object.assign(canvas, {
    toBlob: (done: (blob: unknown) => void) => {
      done({ arrayBuffer: () => new ArrayBuffer(7) });
    },
  });
  expect(await engine.sample(3, canvas, abort.signal)).toHaveLength(7);
  expect(getPage).toHaveBeenCalledWith(4);
  expect(canvas.height).toBeLessThanOrEqual(1800);
  expect(page.render).toHaveBeenCalledWith(expect.objectContaining({ annotationMode: 0, canvas }));
});

it('stops sampling if the reader closed and rejects empty canvas data', async () => {
  const { engine, page, abort } = setup();
  const cancel = vi.fn();
  const canvas = document.createElement('canvas');
  Object.assign(canvas, {
    toBlob: (done: (v: null) => void) => {
      done(null);
    },
  });
  page.render.mockImplementationOnce(() => ({
    promise: Promise.resolve().then(() => {
      abort.abort();
    }),
    cancel,
  }));
  await expect(engine.sample(0, canvas, abort.signal)).rejects.toThrow('language sample');
  expect(cancel).toHaveBeenCalledOnce();
});
it('refuses to pass missing data to the external process', async () => {
  const { engine, abyssOcr, abort } = setup();
  abyssOcr.mockResolvedValueOnce(null);
  const recognize = vi.fn();
  await expect(
    engine.process(new Uint8Array(), recognize, undefined, abort.signal),
  ).rejects.toThrow('prepare PDF');
  expect(recognize).not.toHaveBeenCalled();
});

it.each(['prepare', 'graft'])(
  'destroys a suspended worker on cancellation during %s',
  async (phase) => {
    const { engine, abyssOcr, destroy, abort } = setup();
    if (phase === 'graft') abyssOcr.mockResolvedValueOnce(new Uint8Array([5]));
    abyssOcr.mockImplementationOnce(async () => new Promise<never>(() => {}));
    const pending = engine.process(
      new Uint8Array([4]),
      async () => new Uint8Array([5]),
      undefined,
      abort.signal,
    );
    await vi.waitFor(() => {
      expect(abyssOcr).toHaveBeenCalledTimes(phase === 'graft' ? 2 : 1);
    });
    const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    abort.abort();
    await vi.waitFor(
      () => {
        expect(destroy).toHaveBeenCalledOnce();
      },
      { timeout: 300 },
    );
    await result;
  },
);

it('counts only nonempty text and reuses the result on the same PDF', async () => {
  const getPage = vi.fn(async (number: number) => ({
    getTextContent: async () => ({
      items: [{ str: number === 2 ? 'text' : '  ' }, { type: 'endMarkedContent' }],
    }),
  }));
  const engine = pdfOcr({ numPages: 3, getPage } as never, {} as never);
  const signal = new AbortController().signal;
  expect(await engine.inspect(1, signal)).toEqual({ total: 3, withText: 1, currentHasText: true });
  expect(await engine.inspect(2, signal)).toEqual({ total: 3, withText: 1, currentHasText: false });
  expect(getPage).toHaveBeenCalledTimes(3);
});
it('does not keep scanning pages after closing the dialog', async () => {
  const abort = new AbortController();
  const getPage = vi.fn(async () => ({
    getTextContent: async () => {
      abort.abort();
      return { items: [] };
    },
  }));
  const engine = pdfOcr({ numPages: 35, getPage } as never, {} as never);
  await expect(engine.inspect(0, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(getPage).toHaveBeenCalledOnce();
});
