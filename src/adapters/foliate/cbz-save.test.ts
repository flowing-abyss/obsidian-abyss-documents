import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import {
  DocumentSaveCoordinator,
  SaveConflictError,
  isNativeSaveRecoveryFailure,
} from '../../document-core/save-coordinator.js';
import { BinaryWriteBoundary, baseTokenFor } from '../binary-write-boundary.js';
import { CbzArchive, ComicError } from './cbz-archive.js';
import { comicZip } from './cbz-fixture.test-support.js';
import type { ComicPosition } from './cbz-position.js';
import { CbzSave } from './cbz-save.js';
import * as zip from './epub-zip.js';

const signal = new AbortController().signal;
const position: ComicPosition = {
  pageIndex: 1,
  x: 0.33,
  y: 0.37,
  viewX: 0.45,
  viewY: 0.75,
  scale: 'page-fit',
};

async function setup(bytes: Uint8Array = comicZip()) {
  const path = 'mock.cbz';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const file = app.vault.getFileByPath(path);
  if (!(file instanceof TFile)) throw new Error('Missing fixture');
  const f = file.asOriginalType2__();
  f.stat.size = bytes.byteLength;
  const state = {
    bytes: bytes.slice(),
    current: { ...position },
    writes: 0,
    onWrite: (_attempt: Uint8Array): void => {},
    failRead: false,
  };
  const vault = {
    getFileByPath: () => f,
    readBinary: async () => {
      if (state.failRead) {
        state.failRead = false;
        throw new Error('readback');
      }
      return state.bytes.slice().buffer;
    },
    modifyBinary: async (_file: unknown, data: ArrayBuffer) => {
      state.writes++;
      f.stat.mtime++;
      const attempt = new Uint8Array(data);
      state.onWrite(attempt);
      state.bytes = attempt.slice();
      f.stat.size = state.bytes.byteLength;
    },
  };
  const revisions: number[] = [];
  const baseToken = await baseTokenFor(bytes, f.stat.mtime);
  const source = new CbzSave(
    await CbzArchive.open(bytes),
    baseToken,
    (loc) => (loc.coordinateSpace === 'text' ? null : state.current),
    (n) => revisions.push(n),
  );
  const coordinator = new DocumentSaveCoordinator(new BinaryWriteBoundary(vault), async () => {
    throw new Error('Unexpected PDF verifier');
  });
  const save = (overwrite?: typeof baseToken) =>
    coordinator.save(
      {
        source,
        path,
        revision: source.pendingRevision,
        baseToken: source.baseToken,
        ...(overwrite === undefined ? {} : { overwrite }),
      },
      signal,
    );
  const queue = () => {
    source.queueReadingPosition({ pageIndex: state.current.pageIndex });
  };
  return { state, source, revisions, save, queue, coordinator, f };
}

it('saves exactly the queued snapshot, keeping a newer zoom and location pending during the write', async () => {
  const { source, state, revisions, queue, save, f } = await setup();
  source.queueReadingPosition();
  queue();
  queue();
  expect(revisions).toEqual([1]);
  expect(source.isReadingPositionOnly(1)).toBe(true);
  state.current.x = 0.8;
  state.onWrite = () => {
    state.current = { ...position, pageIndex: 0, scale: 2.5 };
    queue();
  };
  await save();
  const first = await CbzArchive.open(state.bytes);
  expect(first.position?.x).toBeCloseTo(0.33, 9);
  expect(first.position?.scale).toBe('page-fit');
  expect(source.isDirty).toBe(true);
  expect(source.committedRevision).toBe(1);
  expect(revisions).toEqual([1, 2]);
  expect(source.baseToken).toEqual(await baseTokenFor(state.bytes, f.stat.mtime));
  await save();
  expect(source.isDirty).toBe(false);
  expect((await CbzArchive.open(state.bytes)).position).toMatchObject({ pageIndex: 0, scale: 2.5 });
  expect(state.bytes).toHaveLength(first.bytes.length);
  queue();
  expect(revisions).toEqual([1, 2]);
  source.destroy();
});

it('refuses overwrite, stale rebase, and same-length XML, image and position replacements', async () => {
  function book(title: string, red: number) {
    const pixel = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='), (c) =>
      c.charCodeAt(0),
    );
    pixel[16] = red;
    const metadata = new TextEncoder().encode(`<ComicInfo><Title>${title}</Title></ComicInfo>`);
    return CbzArchive.open(
      comicZip([
        { name: '1.gif', data: pixel },
        { name: '2.png' },
        { name: 'ComicInfo.xml', data: metadata },
      ]),
    );
  }
  const original = await book('a', 255);
  const marked = original.write(position);
  const xml = (await book('b', 255)).write(position);
  const image = (await book('a', 0)).write(position);
  const progress = original.write({ ...position, pageIndex: 0 });
  for (const foreign of [xml, image, progress]) {
    expect(foreign).toHaveLength(marked.length);
    const { source, state, queue, save } = await setup(marked);
    state.current = { ...position, scale: 2 };
    queue();
    state.bytes = foreign.slice();
    expect(await source.canRebase(signal)).toBe(false);
    await expect(source.rebase(signal)).rejects.toBeInstanceOf(ComicError);
    await expect(save(await baseTokenFor(foreign, source.baseToken.mtime))).rejects.toBeInstanceOf(
      SaveConflictError,
    );
    expect(state.bytes).toEqual(foreign);
    expect(state.writes).toBe(0);
  }
});

it('rejects invalid snapshots, an unsupported saved page and aborted or unknown preparations before writing', async () => {
  const { source, state, queue, save } = await setup(
    comicZip([{ name: '1.png' }, { name: '2.avif' }]),
  );
  await expect(source.prepare(5, signal)).rejects.toBeInstanceOf(ComicError);
  queue();
  await expect(save()).rejects.toBeInstanceOf(ComicError);
  state.current = { ...position, pageIndex: 0, viewX: 2 };
  queue();
  await expect(save()).rejects.toBeInstanceOf(ComicError);
  const c = new AbortController();
  const reason = new Error('abort');
  c.abort(reason);
  await expect(source.prepare(1, c.signal)).rejects.toBe(reason);
  await expect(source.canRebase(c.signal)).rejects.toBe(reason);
  await expect(source.rebase(c.signal)).rejects.toBe(reason);
  expect(state.writes).toBe(0);
  source.discardReadingPosition(1);
  expect(source.isDirty).toBe(true);
  source.discardReadingPosition(2);
  expect(source.isDirty).toBe(false);
});

it.each(['write', 'readback', 'parser-reopen'])(
  'checks the exact restored preimage after failure at %s and can retry',
  async (stage) => {
    for (const original of [
      comicZip(),
      (await CbzArchive.open(comicZip())).write({ ...position, pageIndex: 0 }),
    ]) {
      const { source, state, queue, save, f } = await setup(original);
      queue();
      state.onWrite = (attempt) => {
        if (state.writes !== 1) return;
        if (stage === 'write') throw new Error('write');
        if (stage === 'readback') state.failRead = true;
        if (stage === 'parser-reopen') attempt[0] = 0;
      };
      await expect(save()).rejects.toMatchObject({ stage, restored: true });
      expect(state.bytes).toEqual(original);
      expect(source.baseToken).toEqual(await baseTokenFor(original, f.stat.mtime));
      expect(source.isDirty).toBe(true);
      await save();
      expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
    }
  },
);

it('refuses an ambiguous rollback or later manual recovery over foreign bytes', async () => {
  const { state, queue, save, coordinator } = await setup();
  queue();
  const foreign = comicZip([{ name: 'foreign.png' }]);
  state.onWrite = () => {
    state.bytes = foreign;
    throw new Error('another writer');
  };
  const error = await save().catch((e: unknown) => e);
  expect(error).toMatchObject({ stage: 'write', restored: false });
  if (!isNativeSaveRecoveryFailure(error)) throw new Error('Missing recovery authority');
  expect(error.restoreCause).toBeInstanceOf(SaveConflictError);
  await expect(coordinator.inspectRecovery(error, signal)).rejects.toBeInstanceOf(
    SaveConflictError,
  );
  expect(state.bytes).toEqual(foreign);
  expect(state.writes).toBe(1);
});

it('retains the correct verifier across attempts, rejects third bytes and protects read-only archives', async () => {
  const { source, state, queue } = await setup();
  queue();
  const first = await source.prepare(1, signal);
  const verify = source.verify;
  state.current = { ...position, scale: 'page-width' };
  queue();
  const second = await source.prepare(2, signal);
  await verify(first.bytes, signal);
  await verify(state.bytes, signal);
  await expect(verify(second.bytes, signal)).rejects.toBeInstanceOf(ComicError);
  const protectedBook = await setup(
    comicZip([{ name: '1.png', extra: Uint8Array.of(208, 168, 0, 0) }]),
  );
  protectedBook.queue();
  expect(protectedBook.source.isDirty).toBe(false);
});

it('protects the original when the in-memory source no longer matches the token', async () => {
  const bytes = comicZip();
  const { source, state, queue, save } = await setup(bytes);
  await expect(source.verify(bytes, signal)).rejects.toBeInstanceOf(ComicError);
  queue();
  bytes[10] = 8;
  await expect(save()).rejects.toBeInstanceOf(ComicError);
  expect(state.writes).toBe(0);
});

it('allows verified manual recovery after the vault rejected the rollback', async () => {
  const original = comicZip();
  const { source, state, queue, save, coordinator } = await setup(original);
  queue();
  state.onWrite = () => {
    if (state.writes === 1) state.failRead = true;
    if (state.writes === 2) throw new Error('rollback failed');
  };
  const error = await save().catch((e: unknown) => e);
  if (!isNativeSaveRecoveryFailure(error)) throw new Error('Missing recovery authority');
  expect(error.restored).toBe(false);
  const damaged = await coordinator.inspectRecovery(error, signal);
  state.current = { ...position, pageIndex: 0 };
  queue();
  await source.prepare(2, signal);
  await coordinator.recover(error, damaged, signal);
  expect(state.bytes).toEqual(original);
});

it('rejects a valid replacement archive mutated after preparation, including a different private position', async () => {
  const { source, queue } = await setup();
  queue();
  const prepared = await source.prepare(1, signal);
  const before = prepared.bytes.slice();
  const substituted = (await CbzArchive.open(comicZip())).write({ ...position, pageIndex: 0 });
  prepared.bytes.set(substituted);
  await expect(source.verify(substituted, signal)).rejects.toBeInstanceOf(ComicError);
  prepared.bytes.set(before);
  const commentOffset = prepared.bytes.length - 22 - 46 - 5;
  prepared.bytes[commentOffset + 12] = 55;
  await expect(source.verify(prepared.bytes, signal)).rejects.toBeInstanceOf(ComicError);
});

it('does not acknowledge a vault write that mutates its input back to the marked preimage', async () => {
  const original = (await CbzArchive.open(comicZip())).write({ ...position, pageIndex: 0 });
  const { source, state, queue, save, f } = await setup(original);
  queue();
  state.onWrite = (attempt) => {
    if (state.writes === 1) attempt.set(original);
  };
  await expect(save()).rejects.toBeInstanceOf(Error);
  expect(state.bytes).toEqual(original);
  expect(source.committedRevision).toBe(0);
  expect(source.isDirty).toBe(true);
  expect(source.baseToken).toEqual(await baseTokenFor(original, f.stat.mtime));
  await save();
  expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
});

it('round trips half-step fractions on the page and viewport grids without requeuing', async () => {
  const { source, state, queue, save } = await setup();
  const fraction = 259 / 1542;
  state.current = { ...position, x: fraction, y: fraction, viewX: fraction, viewY: fraction };
  queue();
  await save();
  const saved = (await CbzArchive.open(state.bytes)).position;
  expect(saved).toMatchObject({
    x: 721398528 / 4294967295,
    y: 721398528 / 4294967295,
    viewX: 11008 / 65535,
    viewY: 11008 / 65535,
  });
  const reopened = await setup(state.bytes);
  reopened.state.current = { ...state.current };
  reopened.queue();
  expect(reopened.source.isDirty).toBe(false);
  expect(source.isDirty).toBe(false);
});

it('cancels a save during the scan for a readable page without publishing it', async () => {
  const bad = Array.from({ length: 80 }, (_, i) => ({ name: `${i}.png`, crc: 1 }));
  const { source, state, queue } = await setup(comicZip([...bad, { name: '80.png' }]));
  state.current = { ...position, pageIndex: 80 };
  queue();
  const cancel = new AbortController();
  const real = zip.extract;
  const extract = vi.spyOn(zip, 'extract').mockImplementationOnce((...args) => {
    window.setTimeout(() => {
      cancel.abort();
    }, 0);
    return real(...args);
  });
  await expect(source.prepare(1, cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(extract.mock.calls.length).toBeLessThan(bad.length);
  expect(state.writes).toBe(0);
  expect(source.isDirty).toBe(true);
});

it('services cancellation before preparing a large positional update without detaching the live book', async () => {
  const bytes = comicZip([
    { name: '1.png' },
    { name: '2.png' },
    { name: '3.bin', data: new Uint8Array(8 * 1024 ** 2) },
  ]);
  const { queue, source, state } = await setup(bytes);
  const cancel = new AbortController();
  queue();
  const reason = new Error('cancel during copy');
  globalThis.setTimeout(() => {
    cancel.abort(reason);
  }, 0);
  await expect(source.prepare(1, cancel.signal)).rejects.toBe(reason);
  expect(source.recoveryBytes.byteLength).toBeGreaterThan(8 * 1024 ** 2);
  expect(state.writes).toBe(0);
});
it.each(['transfer', 'copy'])(
  'isolates the disposable comic snapshot by %s before the last peer check',
  async (mode) => {
    const { source, state, queue, f, coordinator } = await setup();
    queue();
    const prepared = await source.prepare(1, signal);
    source.prepare = async () => prepared;
    if (mode === 'copy') vi.stubGlobal('structuredClone', undefined);
    await coordinator.save(
      {
        source,
        path: f.path,
        revision: 1,
        baseToken: source.baseToken,
        beforeWrite: () => {
          prepared.bytes[0] = 0;
        },
      },
      signal,
    );
    expect(prepared.bytes.byteLength).toBe(mode === 'transfer' ? 0 : state.bytes.length);
    expect((await CbzArchive.open(state.bytes)).position?.pageIndex).toBe(1);
    expect(source.recoveryBytes).toEqual(state.bytes);
  },
);

it('keeps the original and the verified readback isolated from a retained vault write buffer', async () => {
  const original = comicZip();
  const { source, state, queue, save } = await setup(original);
  let input: Uint8Array | undefined;
  state.onWrite = (attempt) => {
    input = attempt;
  };
  queue();
  await save();
  input?.fill(0);
  expect(source.recoveryBytes).toEqual(state.bytes);
  expect((await CbzArchive.open(source.recoveryBytes)).position?.pageIndex).toBe(1);
  state.current.x = 0.1;
  queue();
  await save();
  expect((await CbzArchive.open(state.bytes)).position?.x).toBeCloseTo(0.1);
});
it('refuses writes when another file replaces the vault path before publication', async () => {
  const { source, state, queue, f, coordinator } = await setup();
  queue();
  await expect(
    coordinator.save(
      {
        source,
        path: f.path,
        revision: 1,
        baseToken: source.baseToken,
        beforeWrite: () => {
          f.path = 'other.cbz';
        },
      },
      signal,
    ),
  ).rejects.toThrow();
  expect(state.writes).toBe(0);
});
it('rejects changed source data while copying a large archive, including unrendered entries', async () => {
  const bytes = comicZip([
    { name: '1.png' },
    { name: '2.png' },
    { name: '3.bin', data: new Uint8Array(12 * 1024 ** 2) },
  ]);
  const { queue, source, state } = await setup(bytes);
  queue();
  globalThis.setTimeout(() => {
    bytes[10 * 1024 ** 2] = 1;
  }, 0);
  await expect(source.prepare(1, signal)).rejects.toThrow(/source/);
  expect(state.writes).toBe(0);
});
it('rechecks size after the final peer callback even if mtime did not change', async () => {
  const { source, state, queue, f, coordinator } = await setup();
  queue();
  await expect(
    coordinator.save(
      {
        source,
        path: f.path,
        revision: 1,
        baseToken: source.baseToken,
        beforeWrite: () => {
          f.stat.size++;
        },
      },
      signal,
    ),
  ).rejects.toBeInstanceOf(SaveConflictError);
  expect(state.writes).toBe(0);
});
it.each(['clear', 'detach'])(
  'restores a stored candidate after the vault rejects and chooses to %s its input',
  async (mode) => {
    const original = comicZip();
    const { state, f, queue, save, source } = await setup(original);
    queue();
    state.onWrite = (input) => {
      if (state.writes !== 1) return;
      state.bytes = input.slice();
      f.stat.size = state.bytes.length;
      if (mode === 'clear') input.fill(0);
      else structuredClone(input, { transfer: [input.buffer] });
      throw new Error('Rejected after storing');
    };
    await expect(save()).rejects.toMatchObject({ stage: 'write', restored: true });
    expect(state.bytes).toEqual(original);
    expect(state.writes).toBe(2);
    expect(source.isDirty).toBe(true);
  },
);
it('keeps sealed candidate authority for manual recovery if both writes detach and reject', async () => {
  const original = comicZip();
  const { state, f, queue, save, coordinator } = await setup(original);
  queue();
  state.onWrite = (input) => {
    if (state.writes > 2) return;
    if (state.writes === 1) {
      state.bytes = input.slice();
      f.stat.size = state.bytes.length;
    }
    structuredClone(input, { transfer: [input.buffer] });
    throw new Error('Rejected by vault');
  };
  const error = await save().catch((e: unknown) => e);
  if (!isNativeSaveRecoveryFailure(error)) throw new Error('Missing recovery authority');
  expect(error.restored).toBe(false);
  expect(error.preimage).toEqual(original);
  const acknowledged = await coordinator.inspectRecovery(error, signal);
  const saved = state.bytes.slice();
  state.bytes.fill(0);
  await expect(coordinator.recover(error, acknowledged, signal)).rejects.toBeInstanceOf(
    SaveConflictError,
  );
  state.bytes.set(saved);
  await coordinator.recover(error, acknowledged, signal);
  expect(state.bytes).toEqual(original);
});
it('never accepts a rejected, overwritten input as permission to roll back a third version', async () => {
  const { state, f, queue, save, coordinator } = await setup();
  queue();
  const foreign = (await CbzArchive.open(comicZip())).write({ ...position, pageIndex: 0 });
  state.onWrite = (input) => {
    if (state.writes !== 1) return;
    state.bytes = foreign.slice();
    f.stat.size = state.bytes.length;
    input.set(foreign);
    throw new Error('External write');
  };
  const error = await save().catch((e: unknown) => e);
  if (!isNativeSaveRecoveryFailure(error)) throw new Error('Missing recovery authority');
  expect(error.restored).toBe(false);
  expect(error.restoreCause).toBeInstanceOf(SaveConflictError);
  await expect(coordinator.inspectRecovery(error, signal)).rejects.toBeInstanceOf(
    SaveConflictError,
  );
  expect(state.bytes).toEqual(foreign);
});

it('retries rollback only over the confirmed damaged write after the vault accepted mutated bytes', async () => {
  const original = comicZip();
  const { state, f, queue, save, coordinator } = await setup(original);
  queue();
  state.onWrite = (input) => {
    if (state.writes === 1) input[0] = 0;
    if (state.writes === 2) throw new Error('Rollback unavailable');
  };
  const error = await save().catch((e: unknown) => e);
  if (!isNativeSaveRecoveryFailure(error)) throw new Error('Missing recovery authority');
  expect(error).toMatchObject({ stage: 'parser-reopen', restored: false });
  expect(state.writes).toBe(2);
  const damaged = state.bytes.slice();
  const acknowledged = await coordinator.inspectRecovery(error, signal);
  expect(acknowledged).toEqual(await baseTokenFor(damaged, f.stat.mtime));
  const foreign = (await CbzArchive.open(original)).write({ ...position, pageIndex: 0 });
  state.bytes.set(foreign);
  await expect(coordinator.inspectRecovery(error, signal)).rejects.toBeInstanceOf(
    SaveConflictError,
  );
  await expect(coordinator.recover(error, acknowledged, signal)).rejects.toBeInstanceOf(
    SaveConflictError,
  );
  expect(state.writes).toBe(2);
  expect(state.bytes).toEqual(foreign);
  state.bytes.set(damaged);
  await coordinator.recover(error, acknowledged, signal);
  expect(state.writes).toBe(3);
  expect(state.bytes).toEqual(original);
});

it('does not authorize damaged bytes when an unchanged candidate skipped publication', async () => {
  const original = (await CbzArchive.open(comicZip())).write(position);
  const { source, state, f, queue, coordinator } = await setup(original);
  state.current.x = 0.5;
  queue();
  state.current.x = position.x;
  queue();
  const prepared = await source.prepare(source.pendingRevision, signal);
  expect(prepared.bytes).toEqual(original);
  source.prepare = async () => prepared;
  const error = await coordinator
    .save(
      {
        source,
        path: f.path,
        revision: source.pendingRevision,
        baseToken: source.baseToken,
        beforeWrite: () => {
          prepared.bytes[0] = 0;
          state.bytes[0] = 0;
        },
      },
      signal,
    )
    .catch((e: unknown) => e);
  if (!isNativeSaveRecoveryFailure(error)) throw new Error('Missing recovery authority');
  expect(error.restored).toBe(false);
  await expect(coordinator.inspectRecovery(error, signal)).rejects.toBeInstanceOf(
    SaveConflictError,
  );
  expect(state.writes).toBe(0);
});
