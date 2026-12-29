import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { readerFeatures } from '../../reader/reader-features.js';
import { HtmlAdapter } from './session.js';

const signal = new AbortController().signal;
const html =
  '<!doctype html><meta charset=utf-8><h1>Title</h1><p id=x>A <!--comment-->🌙 <i>moon</i><script>hidden</script><h2>End</h2>';
const encoder = new TextEncoder();
const position = {
  coordinateSpace: 'text',
  section: 0,
  address: 'html:1:6:deadbeef:4200',
} as const;
const mark = {
  source: 'body',
  start: 7,
  end: 13,
  exact: '🌙 moon',
  prefix: 'TitleA ',
  suffix: 'End',
  id: crypto.randomUUID(),
  created: '2026-12-29T01:02:03Z',
  color: '#abcdef',
  comment: 'note',
};

function fixture(input = html) {
  const path = 'saved.HTM';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) throw new Error();
  const readBinary = vi.fn(async () => encoder.encode(input).buffer);
  const adapter = new HtmlAdapter({ readBinary });
  const original = file.asOriginalType2__();
  return { adapter, file: original, readBinary, open: () => adapter.open(original, signal) };
}

it('opens both extensions, lists nested headings and offers only scrolling controls', async () => {
  const { adapter, file, open } = fixture();
  expect(adapter.supports(file)).toBe(true);
  const session = await open();
  const viewport = await session.createViewport();
  expect(readerFeatures(session, viewport, true)).toMatchObject({
    tabs: ['outline', 'annotations', 'search'],
    pages: false,
    layout: false,
    appearance: false,
    reflow: true,
    writable: true,
    zoom: true,
    exportAnnotations: true,
  });
  expect(await session.getOutline?.()).toMatchObject([
    { label: 'Title', children: [{ label: 'End' }] },
  ]);
  expect(session.descriptor.pageCount).toBe(0);
  expect(session.createNativeEditableSession(vi.fn()).isDirty).toBe(false);
  Object.assign(file, { extension: 'html' });
  expect(adapter.supports(file)).toBe(true);
  Object.assign(file, { extension: 'xhtml' });
  expect(adapter.supports(file)).toBe(false);
  await viewport.destroy();
  await session.close();
});

it('round trips a styled Unicode quote, comment edits, and position with no sidecar', async () => {
  const { readBinary, open } = fixture();
  const session = await open();
  const save = session.createNativeEditableSession(vi.fn());
  save.edit([mark]);
  save.queueReadingPosition(position);
  const prepared = await save.prepare(2, signal);
  await save.verify(prepared.bytes, signal);
  const raw = new TextDecoder().decode(prepared.bytes);
  expect(raw).toContain('<script>hidden</script>');
  expect(raw).toContain('<i><mark data-abyss-id');
  readBinary.mockResolvedValue(Uint8Array.from(prepared.bytes).buffer);
  await session.close();
  const reopened = await open();
  const list = vi.fn();
  await reopened.listAnnotations?.(signal, list);
  expect(list).toHaveBeenCalledWith([
    expect.objectContaining({ selectedText: '🌙 moon', comment: 'note', color: '#abcdef' }),
  ]);
  expect(reopened.initialReadingPosition).toEqual(position);
  const edit = reopened.createNativeEditableSession(vi.fn());
  edit.edit([{ ...mark, comment: 'edited', color: '#102030' }]);
  const updated = await edit.prepare(1, signal);
  expect(new TextDecoder().decode(updated.bytes)).toContain('#102030');
  edit.edit([]);
  const clean = await edit.prepare(2, signal);
  expect(new TextDecoder().decode(clean.bytes).split('<!--abyss-documents:')[0]).toBe(html);
  await reopened.close();
});

it('verifies position checkpoints without parsing the same HTML on close or readback', async () => {
  const { open, readBinary } = fixture();
  const original = await open();
  const edit = original.createNativeEditableSession(vi.fn());
  edit.edit([mark]);
  const saved = await edit.prepare(1, signal);
  await original.close();
  readBinary.mockResolvedValue(Uint8Array.from(saved.bytes).buffer);
  const reading = await open();
  const save = reading.createNativeEditableSession(vi.fn());
  const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
  try {
    save.queueReadingPosition(position);
    const checkpoint = await save.prepare(1, signal);
    await save.verify(checkpoint.bytes.slice(), signal);
    expect(parse).not.toHaveBeenCalled();
    const changed = new TextDecoder().decode(checkpoint.bytes).replace('Title', 'Other');
    await expect(save.verify(encoder.encode(changed), signal)).rejects.toThrow();
    expect(parse).toHaveBeenCalled();
  } finally {
    parse.mockRestore();
    await reading.close();
  }
});

it('reuses verified generated wrappers on readback but detects a modified wrapper', async () => {
  const session = await fixture().open();
  const save = session.createNativeEditableSession(vi.fn());
  const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
  try {
    save.edit([mark]);
    const prepared = await save.prepare(1, signal);
    await save.verify(prepared.bytes.slice(), signal);
    // One source probe and one independent validation of the rendered file.
    expect(parse).toHaveBeenCalledTimes(2);
    const raw = new TextDecoder().decode(prepared.bytes);
    await expect(
      save.verify(encoder.encode(raw.replace('#abcdef', '#ff0000')), signal),
    ).rejects.toThrow();
    expect(parse.mock.calls.length).toBeGreaterThan(2);
  } finally {
    parse.mockRestore();
    await session.close();
  }
});

it('allows interruption between the source probe and the final wrapper verification', async () => {
  const session = await fixture().open();
  const save = session.createNativeEditableSession(vi.fn());
  const controller = new AbortController();
  save.edit([mark]);
  const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
  try {
    const pending = save.prepare(1, controller.signal);
    const beforeAbort = parse.mock.calls.length;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(beforeAbort).toBeLessThan(2);
    expect(save.isDirty).toBe(true);
    await save.prepare(1, signal);
  } finally {
    parse.mockRestore();
    await session.close();
  }
});

it('retains the comment without targeting a duplicate at the stale offset', async () => {
  const paragraph = `<p>${'a'.repeat(30)}target${'b'.repeat(30)}</p>`;
  const { open, readBinary } = fixture(paragraph);
  const session = await open();
  const save = session.createNativeEditableSession(vi.fn());
  save.edit([
    {
      ...mark,
      start: 30,
      end: 36,
      exact: 'target',
      prefix: 'a'.repeat(24),
      suffix: 'b'.repeat(24),
    },
  ]);
  const raw = new TextDecoder().decode((await save.prepare(1, signal)).bytes);
  await session.close();
  readBinary.mockResolvedValue(encoder.encode(paragraph + raw).buffer);
  const reopened = await open();
  const list = vi.fn();
  await reopened.listAnnotations?.(signal, list);
  expect(reopened.capabilities.has('annotation-write')).toBe(false);
  expect(list.mock.calls[0]?.[0]).toMatchObject([{ comment: 'note', selectedText: 'target' }]);
  expect(list.mock.calls[0]?.[0]).not.toHaveProperty('0.anchor.location');
  await reopened.close();
});

it('preserves independent edits and rejects competing changes to a mark or the page', async () => {
  const { open, readBinary } = fixture();
  const a = await open(),
    b = await open();
  const local = a.createNativeEditableSession(vi.fn());
  const remote = b.createNativeEditableSession(vi.fn());
  local.edit([mark]);
  const title = {
    ...mark,
    id: crypto.randomUUID(),
    start: 0,
    end: 5,
    exact: 'Title',
    prefix: '',
    suffix: 'A 🌙 moonEnd',
  };
  remote.edit([title]);
  readBinary.mockResolvedValue(Uint8Array.from((await remote.prepare(1, signal)).bytes).buffer);
  await local.rebase(signal);
  expect(local.marks).toEqual([title, mark]);
  remote.edit([{ ...mark, color: '#123456' }]);
  readBinary.mockResolvedValue(Uint8Array.from((await remote.prepare(2, signal)).bytes).buffer);
  expect(await local.canRebase(signal)).toBe(false);
  readBinary.mockResolvedValue(encoder.encode(`${html}<p>changed`).buffer);
  expect(await local.canRebase(signal)).toBe(false);
  await a.close();
  await b.close();
});

it('protects invalid data, rejects an empty script shell and supports image snapshots', async () => {
  const session = await fixture('plain<!--abyss-documents:reader:2:broken-->').open();
  expect(session.capabilities.has('position-write')).toBe(false);
  expect(session.capabilities.has('annotation-write')).toBe(false);
  expect(session.readingWarning).toBeTruthy();
  await session.close();
  await expect(fixture('<div><script>run()</script></div>').open()).rejects.toThrow(/HTML/u);
  const image = await fixture('<img src="data:image/png;base64,Zm9v">').open();
  expect(image.capabilities.has('outline')).toBe(false);
  await image.close();
});

it('resolves heading targets and encoded fragments after mounting the sanitized file', async () => {
  const input =
    '<html dir=rtl><h1>One</h1><h2 hidden>Hidden</h2><h1>Two</h1><h2></h2><p id="a b">Target</p><p id="%">Percent</p><a name="fn">Footnote</a>';
  const session = await fixture(input).open();
  const view = await session.createViewport();
  const host = document.body.createDiv();
  try {
    await view.mount(host);
    const doc = host.querySelector('iframe')?.contentDocument;
    expect(doc?.documentElement.dir).toBe('rtl');
    const outline = await session.getOutline?.();
    expect(outline?.map((t) => t.label)).toEqual(['One', 'Two']);
    const target = outline?.[1]?.target;
    if (target == null) throw new Error();
    await view.goTo(target);
    await view.goTo({ ...position, address: '#a%20b' });
    await view.goTo({ ...position, address: '#%' });
    await view.goTo({ ...position, address: '#fn' });
    await view.goTo({ ...position, address: '#TOP' });
    await view.goTo({ ...position, address: '#' });
    await expect(view.goTo({ ...position, address: '#missing' })).rejects.toThrow();
    await expect(view.goTo({ ...position, address: 'bad' })).rejects.toThrow();
  } finally {
    await view.destroy();
    await session.close();
    host.remove();
  }
});

it('resolves many heading jumps with a single scan of the mounted document', async () => {
  const session = await fixture('<h1>Title</h1><p>Text</p>'.repeat(32)).open();
  const view = await session.createViewport();
  const host = document.body.createDiv();
  try {
    await view.mount(host);
    const doc = host.querySelector('iframe')?.contentDocument;
    if (doc == null) throw new Error();
    const scans = vi.spyOn(doc, 'querySelectorAll');
    const outline = await session.getOutline?.();
    expect(outline).toHaveLength(32);
    for (const item of outline ?? []) {
      if (item.target !== null) await view.goTo(item.target);
    }
    expect(scans.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    await view.destroy();
    await session.close();
    host.remove();
  }
});
