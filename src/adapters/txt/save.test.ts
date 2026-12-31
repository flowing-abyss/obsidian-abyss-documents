import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import {
  DocumentSaveCoordinator,
  SaveConflictError,
} from '../../document-core/save-coordinator.js';
import { baseTokenFor, BinaryWriteBoundary } from '../binary-write-boundary.js';
import { TxtSave } from './save.js';
import { decodeTxt } from './source.js';

const signal = new AbortController().signal;
const legacy = Uint8Array.of(207, 240, 232, 226, 229, 242);
const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));

function fixtureFile() {
  const app = App.createConfigured__({ files: { 'mock.txt': '' } });
  const result = app.vault.getFileByPath('mock.txt');
  if (!(result instanceof TFile)) throw new Error('Missing fixture');
  return result.asOriginalType2__();
}

async function setup(bytes: Uint8Array = legacy) {
  const file = fixtureFile();
  file.stat.size = bytes.length;
  const state = {
    file: file as typeof file | null,
    bytes: bytes.slice(),
    writes: 0,
    onRead: () => {},
    onWrite: (_attempt: Uint8Array) => {},
  };
  const vault = {
    getFileByPath: (path: string) => (state.file?.path === path ? state.file : null),
    readBinary: async () => {
      state.onRead();
      return state.bytes.slice().buffer;
    },
    modifyBinary: async (target: typeof file, buffer: ArrayBuffer) => {
      if (target !== file) throw new Error('Wrong file');
      state.writes++;
      file.stat.mtime++;
      const attempt = new Uint8Array(buffer);
      state.onWrite(attempt);
      state.bytes = attempt.slice();
      file.stat.size = state.bytes.byteLength;
    },
  };
  const baseToken = await baseTokenFor(bytes, file.stat.mtime);
  const source = new TxtSave(vault, file, { bytes, token: baseToken, source: decodeTxt(bytes) });
  const revisions: number[] = [];
  source.onRevision = (n) => {
    revisions.push(n);
  };
  const coordinator = new DocumentSaveCoordinator(new BinaryWriteBoundary(vault), async () => {
    throw new Error('TXT must not use the PDF verifier.');
  });
  const save = (overwrite?: typeof baseToken) =>
    coordinator.save(
      {
        path: file.path,
        revision: source.pendingRevision,
        source,
        baseToken: source.baseToken,
        ...(overwrite === undefined ? {} : { overwrite }),
      },
      signal,
    );
  return { file, source, revisions, save, state, vault };
}

it.each([
  [legacy, ''],
  [Uint8Array.of(255, 254, 22, 4), ''],
  [utf8('\ufeffbefore'), '\ufeff'],
  [new Uint8Array(), ''],
] as const)(
  'converts only on an actual edit and preserves UTF-8 BOMs (case %#)',
  async (bytes, prefix) => {
    const { source, state, save, file } = await setup(bytes);
    expect(source.isDirty).toBe(false);
    const text = ' Ж\r\n\t👩‍💻\u00a0e\u0301\r\n\r ';
    source.edit(() => text);
    expect(state.writes).toBe(0);
    await save();
    expect(state.bytes).toEqual(utf8(`${prefix}${text}`));
    expect(source.baseToken).toEqual(await baseTokenFor(state.bytes, file.stat.mtime));
    expect(source.isDirty).toBe(false);
    source.edit(() => 'second');
    await save();
    expect(state.bytes).toEqual(utf8(`${prefix}second`));
  },
);

it.each(['clear', 'detach'])(
  'keeps the TXT attempt intact when Vault chooses to %s the write buffer',
  async (action) => {
    // jsdom's TextEncoder returns a Node buffer. Match the view's own realm as in Obsidian.
    const encoder = new TextEncoder();
    const encode = encoder.encode.bind(encoder);
    vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation((text) =>
      Uint8Array.from(encode(text)),
    );
    const { source, state, file, vault, save } = await setup();
    source.edit(() => 'local');
    vault.modifyBinary = async (_, buffer) => {
      state.bytes = new Uint8Array(buffer.slice(0));
      file.stat.mtime++;
      file.stat.size = state.bytes.byteLength;
      if (action === 'clear') new Uint8Array(buffer).fill(0);
      else structuredClone(buffer, { transfer: [buffer] });
    };
    await save();
    expect(source.committedRevision).toBe(1);
    expect(state.bytes).toEqual(utf8('local'));
  },
);

it.each(['normal', 'foreign'])(
  'isolates caller edits from the TXT write and recovery decision on %s readback',
  async (readback) => {
    const { source, state, file, vault } = await setup();
    source.edit(() => 'local');
    const prepared = await source.prepare(1, signal);
    if (prepared.binary === undefined) throw new Error('Missing binary save');
    const bytes = Uint8Array.from(prepared.bytes);
    if (readback === 'foreign')
      state.onWrite = () => {
        if (state.writes === 1)
          state.onRead = () => {
            state.onRead = () => {};
            state.bytes = utf8('other');
          };
      };
    const writing = new BinaryWriteBoundary(vault).write({
      path: file.path,
      expected: source.baseToken,
      bytes,
      binary: prepared.binary,
      signal,
      overwrite: false,
      verifyPdf: source.verify,
      beforeWrite: () => {
        bytes.set(utf8('other'));
      },
    });
    if (readback === 'foreign') {
      await expect(writing).rejects.toMatchObject({
        stage: 'readback',
        restored: false,
        preparedBytes: utf8('local'),
      });
      expect(state.bytes).toEqual(utf8('other'));
    } else {
      await writing;
      expect(state.bytes).toEqual(utf8('local'));
    }
    expect(state.writes).toBe(1);
  },
);

it('keeps the UTF-16 preimage after undoing edits to a literal leading U+FEFF', async () => {
  const original = Uint8Array.of(255, 254, 255, 254, 97, 0);
  const { source, state, save } = await setup(original);
  source.edit(() => 'changed');
  source.edit(() => '\uFEFFa');
  await save();
  expect(state.writes).toBe(0);
  expect(state.bytes).toEqual(original);
  expect(source.isDirty).toBe(false);
});

it('preserves original legacy bytes and mtime when undone before saving', async () => {
  const { file, source, state, save } = await setup();
  const before = file.stat.mtime;
  source.edit(() => 'changed');
  source.edit(() => 'Привет');
  await save();
  expect(state.bytes).toEqual(legacy);
  expect(state.writes).toBe(0);
  expect(file.stat.mtime).toBe(before);
  expect(source.isDirty).toBe(false);
  source.edit(() => 'changed');
  await save();
  source.edit(() => 'Привет');
  await save();
  expect(state.bytes).toEqual(utf8('Привет'));
});

it('pins only requested snapshots and keeps the newest draft recoverable during a save', async () => {
  const { source, state, save, revisions } = await setup();
  const serialized: string[] = [];
  const edit = (text: string) => {
    source.edit(() => {
      serialized.push(text);
      return text;
    });
  };
  edit('superseded');
  edit('one');
  const writing = save();
  edit('two');
  source.captureRevision(2);
  expect(serialized).toEqual([]);
  state.onWrite = () => {
    edit('three');
    expect(new Uint8Array(source.recoveryBytes)).toEqual(utf8('three'));
  };
  await writing;
  expect(serialized).toEqual(['one', 'three']);
  expect(revisions).toEqual([1, 2, 3, 4]);
  expect(source.committedRevision).toBe(2);
  expect(source.isDirty).toBe(true);
  expect(state.bytes).toEqual(utf8('one'));
  state.onWrite = () => {};
  await save();
  expect(state.bytes).toEqual(utf8('three'));
  expect(source.isDirty).toBe(false);
});

it.each(['\uFEFFtext', '%PDF-1.4 is the header of a PDF document.', 'GIF89a is a GIF signature.'])(
  'preserves a literal leading signature in a save and recovery copy (case %#)',
  async (text) => {
    const { source, save, state } = await setup();
    source.edit(() => text);
    expect(new Uint8Array(source.recoveryBytes)).toEqual(utf8(`\uFEFF${text}`));
    await save();
    expect(state.bytes).toEqual(utf8(`\uFEFF${text}`));
    expect(decodeTxt(state.bytes).text).toBe(text);
  },
);

it.each(['\0', '\u001b'])(
  'keeps recovery possible for a rejected control character (case %#)',
  async (control) => {
    const { source, save, state } = await setup(utf8('\uFEFFinitial'));
    source.edit(() => `draft${control}`);
    await expect(save()).rejects.toThrow();
    expect(state.writes).toBe(0);
    expect(new Uint8Array(source.recoveryBytes)).toEqual(utf8(`\uFEFFdraft${control}`));
  },
);

it.each(['\ud800', '\udfff'])('refuses lossy or unreadable edits (case %#)', async (invalid) => {
  const { source, state, save } = await setup();
  source.edit(() => `private${invalid}text`);
  await expect(save()).rejects.toThrow(expect.not.stringContaining('private'));
  expect(() => source.recoveryBytes).toThrow();
  expect(state.writes).toBe(0);
  expect(source.isDirty).toBe(true);
});

it('rejects unknown, aborted, and discarded revisions', async () => {
  const { source, state } = await setup();
  const abort = new AbortController();
  abort.abort();
  source.edit(() => 'one');
  await expect(source.prepare(2, signal)).rejects.toThrow();
  await expect(source.prepare(1, abort.signal)).rejects.toBe(abort.signal.reason);
  source.captureRevision(1);
  source.destroy();
  await expect(source.prepare(1, signal)).rejects.toThrow();
  expect(state.writes).toBe(0);
});

it('rejects a stale base even when a caller requests overwrite', async () => {
  const { source, state, save } = await setup();
  source.edit(() => 'local');
  state.bytes = utf8('remote');
  const foreign = await baseTokenFor(state.bytes, source.baseToken.mtime);
  source.acceptVerifiedReload(foreign);
  expect(await source.canRebase(signal)).toBe(false);
  await expect(source.rebase(signal)).rejects.toThrow();
  await expect(save(foreign)).rejects.toBeInstanceOf(SaveConflictError);
  expect(state.bytes).toEqual(utf8('remote'));
  expect(state.writes).toBe(0);
  expect(new Uint8Array(source.recoveryBytes)).toEqual(utf8('local'));
});

it.each(['deleted', 'replaced', 'moved', 'extension', 'stat'])(
  'rejects a %s file before writing',
  async (failure) => {
    const { source, state, save, file } = await setup();
    source.edit(() => 'local');
    if (failure === 'deleted') state.file = null;
    if (failure === 'replaced') {
      state.file = fixtureFile();
      state.file.stat = { ...file.stat };
    }
    if (failure === 'moved')
      state.onRead = () => {
        file.path = 'other.txt';
      };
    if (failure === 'extension') file.path = 'other.pdf';
    if (failure === 'stat') file.stat.mtime++;
    await expect(save()).rejects.toThrow();
    expect(state.writes).toBe(0);
    expect(source.isDirty).toBe(true);
  },
);

it('rejects preparations from the old path but permits the same TXT at its new path', async () => {
  const { file, source, vault, save, state } = await setup();
  source.edit(() => 'local');
  const prepared = await source.prepare(1, signal);
  file.path = 'another.TXT';
  await expect(prepared.binary?.read(vault, file, signal)).rejects.toThrow();
  await save();
  expect(state.bytes).toEqual(utf8('local'));
});

it('separates exact UTF-8 readback verification from legacy preimage recovery', async () => {
  const { source } = await setup();
  source.edit(() => 'local');
  const prepared = await source.prepare(1, signal);
  await expect(prepared.binary?.reopen(legacy)).rejects.toThrow();
  await expect(prepared.binary?.reopen(utf8('\uFEFFlocal'))).rejects.toThrow();
  await expect(source.verify(utf8('Привет'), signal)).rejects.toThrow();
  await source.verify(legacy, signal);
  prepared.bytes.set([65]);
  await expect(prepared.binary?.reopen(prepared.bytes)).rejects.toThrow();
  expect(() => {
    source.commit(prepared, source.baseToken);
  }).toThrow();
  expect(source.isDirty).toBe(true);
});

it.each(['readback', 'write'])(
  'restores legacy bytes after %s failure and retries the newest edit',
  async (failure) => {
    const { file, source, state, save } = await setup();
    source.edit(() => 'candidate');
    state.onWrite = (attempt) => {
      if (state.writes !== 1) return;
      source.edit(() => 'newest');
      if (failure === 'write') {
        state.bytes = attempt.slice();
        file.stat.size = state.bytes.byteLength;
        throw new Error('partial write');
      } else
        state.onRead = () => {
          state.onRead = () => {};
          throw new Error('readback');
        };
    };
    await expect(save()).rejects.toMatchObject({ restored: true });
    expect(state.bytes).toEqual(legacy);
    expect(state.writes).toBe(2);
    expect(source.baseToken.mtime).toBe(file.stat.mtime);
    expect(source.committedRevision).toBe(0);
    expect(new Uint8Array(source.recoveryBytes)).toEqual(utf8('newest'));
    await save();
    expect(state.bytes).toEqual(utf8('newest'));
  },
);

it('never rolls back different content that arrived during the write', async () => {
  const { source, state, save } = await setup();
  source.edit(() => 'local');
  state.onWrite = () => {
    state.onRead = () => {
      state.bytes = utf8('other');
    };
  };
  await expect(save()).rejects.toMatchObject({ restored: false });
  expect(state.writes).toBe(1);
  expect(state.bytes).toEqual(utf8('other'));
  expect(source.isDirty).toBe(true);
});

it('only resumes a moved save on a verified file with the same contents or exact attempt', async () => {
  const { source, file, state } = await setup();
  source.edit(() => 'New text');
  const prepared = await source.prepare(1, signal);
  file.path = 'Books/moved.md';
  expect(await source.reconcileSave(1, signal)).toBe(false);
  file.path = 'Books/moved.txt';
  state.bytes = utf8('Other');
  await expect(source.reconcileSave(1, signal)).rejects.toBeInstanceOf(SaveConflictError);
  expect(await source.reconcileSave(2, signal)).toBe(false);
  state.file = { ...file };
  await expect(source.reconcileSave(1, signal)).rejects.toThrow();
  state.file = file;
  await expect(source.reconcileSave(1, signal)).rejects.toBeInstanceOf(SaveConflictError);
  state.bytes = prepared.bytes.slice();
  expect(await source.reconcileSave(1, signal)).toBe(true);
  expect(source.isDirty).toBe(true);
});
