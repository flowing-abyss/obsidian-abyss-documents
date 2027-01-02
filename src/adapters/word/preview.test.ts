import { strToU8, zipSync } from 'fflate';
import { App, TFile } from 'obsidian-test-mocks/obsidian';
import { expect, it, vi } from 'vitest';
import { readDocx } from './docx.js';
import { WordPreviews } from './preview.js';

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
function fixture(xml: string) {
  return Uint8Array.from(zipSync({ 'word/document.xml': strToU8(xml) }));
}
const bytes = fixture(
  `<w:document xmlns:w="${ns}"><w:body><w:p><w:r><w:t>Chapter 1</w:t><w:br/><w:t>Night</w:t><w:tab/><w:t>starts</w:t></w:r></w:p></w:body></w:document>`,
);

function setup() {
  const path = 'Night.docx';
  const app = App.createConfigured__({ files: { [path]: '' } });
  const found = app.vault.getFileByPath(path);
  if (!(found instanceof TFile)) throw new Error('Missing fixture');
  const file = found.asOriginalType2__();
  file.stat.size = bytes.byteLength;
  const readBinary = vi.fn(async () => bytes.slice().buffer);
  const adapter = new WordPreviews({ readBinary });
  const request = new AbortController();
  return { file, readBinary, adapter, request };
}

it('shares a read-only DOCX projection with the reader, without write capabilities', async () => {
  const { file, adapter, request, readBinary } = setup();
  expect(adapter.supports(file)).toBe(true);
  expect(adapter.canOpen(file)).toBe(false);
  await adapter.preview(file, request.signal);
  expect(adapter.canOpen(file)).toBe(true);
  const session = await adapter.open(file, request.signal);
  expect(readBinary).toHaveBeenCalledOnce();
  expect(session.descriptor).toMatchObject({ name: file.name, path: file.path, pageCount: 0 });
  expect(session.capabilities).toEqual(
    new Set(['reflow', 'text-selection', 'zoom', 'reading-colors']),
  );
  expect(session).not.toHaveProperty('createNativeEditableSession');
  const view = await session.createViewport();
  expect(view.textEditor).toBeUndefined();
  const host = document.body.createDiv();
  await view.mount(host);
  expect(host.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('false');
  expect(host.textContent).toContain('Night\tstarts');
  await view.destroy();
  await session.close();
  host.remove();
  file.stat.mtime++;
  expect(adapter.canOpen(file)).toBe(false);
  await adapter.open(file, request.signal);
  expect(readBinary).toHaveBeenCalledTimes(2);
  file.stat.size = 80 * 1024 * 1024;
  await expect(adapter.open(file, request.signal)).rejects.toThrow();
});

it('refuses stale or aborted source reads and stale OHS offsets', async () => {
  const { file, adapter, request, readBinary } = setup();
  readBinary.mockImplementation(async () => {
    file.stat.mtime++;
    return bytes.slice().buffer;
  });
  await expect(adapter.open(file, request.signal)).rejects.toThrow();
  Object.assign(file, { extension: 'doc' });
  const remote = await adapter.preview(file, request.signal, {
    read: async () => ({ text: 'late', start: 1, total: 42 }),
  });
  if (!('read' in remote)) throw new Error('Expected remote');
  await expect(remote.read(0, 8)).rejects.toThrow();
  request.abort();
  await expect(adapter.open(file, request.signal)).rejects.toThrow();
});

it('rejects active XML declarations, invalid namespaces, blank text and malformed archives', () => {
  for (const sample of [
    fixture(`<!DOCTYPE a><w:document xmlns:w="${ns}"/>`),
    fixture('<document/>'),
    fixture(`<w:document xmlns:w="${ns}"/>`),
    new Uint8Array(),
    zipSync({ '../word/document.xml': strToU8('bad') }),
  ])
    expect(() => readDocx(sample)).toThrow();
});

it('accepts a Word window moved back one UTF-16 unit only to keep a surrogate pair intact', async () => {
  const { file, adapter, request } = setup();
  Object.assign(file, { extension: 'doc' });
  const result = { text: '🧭!', start: 5, total: 8 };
  const read = vi.fn(async () => result);
  const remote = await adapter.preview(file, request.signal, { read });
  if (!('read' in remote)) throw new Error('Expected remote');
  expect(await remote.read(6, 3)).toEqual(result);
  await expect(remote.read(6, 2)).rejects.toThrow();
  await expect(remote.read(7, 3)).rejects.toThrow();
  read.mockResolvedValueOnce({ ...result, total: 7 });
  await expect(remote.read(6, 3)).rejects.toThrow();
  read.mockResolvedValueOnce({ ...result, text: 'abc' });
  await expect(remote.read(6, 3)).rejects.toThrow();
  read.mockResolvedValueOnce({ ...result, text: '' });
  await expect(remote.read(6, 3)).rejects.toThrow();
  read.mockResolvedValueOnce({ ...result, start: -1 });
  await expect(remote.read(0, 3)).rejects.toThrow();
});
