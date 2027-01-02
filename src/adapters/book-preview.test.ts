import { expect, it } from 'vitest';
import { openBookPreview } from './book-preview.js';
import { mobiFixture } from './foliate/mobi-fixture.test-support.js';
import { kf8Fixture } from './foliate/mobi-kf8-fixture.test-support.js';

const encode = (value: string) => new TextEncoder().encode(value);
const xml =
  '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><body><section><p>Blue light</p></section></body></FictionBook>';
const html =
  '<html><body><p>Blue light</p><span hidden>secret</span><style>invisible</style><script>hidden</script></body></html>';

it.each([
  ['txt', encode('\uFEFFBlue light\r\n'), 'body'],
  ['html', encode(html), 'body'],
  ['htm', encode(html), 'body'],
  ['fb2', encode(xml), '/body[1]/*[1]'],
  ['mobi', mobiFixture(html), 'filepos:0'],
  ['prc', mobiFixture(html), 'filepos:0'],
  ['azw3', kf8Fixture(['Blue light']).publicationBytes(), 'skel:1'],
] as const)('uses the %s reader projection and source identifiers', async (type, bytes, id) => {
  const request = new AbortController();
  const preview = await openBookPreview(type, Uint8Array.from(bytes).buffer, request.signal);
  expect(preview.kind).toBe('book');
  expect(preview.sections).toContain(id);
  const text = await preview.chapter(0);
  expect(text).toContain('Blue light');
  expect(text).not.toMatch(/hidden|invisible|secret|\r/u);
  request.abort();
  await expect(preview.chapter(0)).rejects.toThrow();
});
