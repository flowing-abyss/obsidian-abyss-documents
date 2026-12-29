import { describe, expect, it } from 'vitest';
import { decodeTxt, txtTitle } from './source.js';

function hex(input: string): Uint8Array {
  return Uint8Array.from(input.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16));
}

describe('TXT decoding', () => {
  it.each(['', 'abc', 'a\r\nb\rc\n', '   э\t\n\n\u00a0e\u0301\f🏔️', '🚀'.repeat(100_000)])(
    'preserves UTF-8 content and separators exactly (case %#)',
    (text) => {
      const bytes = new TextEncoder().encode(text);
      expect(decodeTxt(bytes)).toEqual({ text, bom: false });
    },
  );

  it.each([
    ['efbbbf', '', true],
    ['efbbbfefbbbf61', '\ufeffa', true],
    ['fffe16040d000a003dd880de', 'Ж\r\n🚀', false],
    ['feff0416000d000ad83dde80', 'Ж\r\n🚀', false],
  ] as const)('respects %s and only retains UTF-8 BOMs', (bytes, text, bom) => {
    expect(decodeTxt(hex(bytes))).toEqual({ text, bom });
  });

  it.each([
    ['Windows-1251', 'cff0e8e2e5f2', 'Привет'],
    ['KOI8-R', 'f0d2c9d7c5d4', 'Привет'],
    ['IBM866', '8fe0a8a2a5e2', 'Привет'],
    ['IBM866 with ё', '88a4f1e220a4aea6a4ec', 'Идёт дождь'],
    ['IBM866 with several vowels', '82e1f120e5aee0aee8ae2e', 'Всё хорошо.'],
    [
      'IBM866 after an English label',
      '4669727374206e616d653a2080aba5aae1a5a9',
      'First name: Алексей',
    ],
    ['pound sign', 'a335', '£5'],
    ['euro sign', '32302080', '20 €'],
    ['ambiguous Cyrillic', 'df', 'Я'],
    ['short Cyrillic', 'c4e0', 'Да'],
    [
      'French',
      '436166e92c2064e96ae02076752e204c92e974e920636ffb746520323020802e',
      'Café, déjà vu. L’été coûte 20 €.',
    ],
    [
      'German',
      '46e468726520fc626572204bf66c6e2e204772fcdf206469636821',
      'Fähre über Köln. Grüß dich!',
    ],
    ['English', '9348656c6c6f94976974927320a33132', '“Hello”—it’s £12'],
    ['Spanish', '4c61206e69f161206c6579f320756e206c6962726f2e', 'La niña leyó un libro.'],
    ['accented initial', 'e0206c61206361727465', 'à la carte'],
    ['accented final', '436166e9', 'Café'],
    ['short KOI8-R with ё', 'cea3cd', 'нём'],
    ['KOI8-R with a currency lookalike', 'cf20cea3cd', 'о нём'],
    ['short IBM866 in capitals', 'f086', 'ЁЖ'],
    ['Windows-1251 ending in всё', 'ddf2ee20e5f9b820ede520e2f1b8', 'Это ещё не всё'],
    ['IBM866 ending in нём', '8ceb20a3aea2aee0a8aba820ae20adf1ac', 'Мы говорили о нём'],
  ])('recognizes %s automatically', (_name, bytes, text) => {
    expect(decodeTxt(hex(bytes))).toEqual({ text, bom: false });
  });

  it.each([
    [
      'Windows-1251',
      'ddf2ee20eceee920e4eeec2c20e020fdf2ee20ebe5f12e0d0ac220edb8ec20e6e8e2f3f220ebe8f1fb2e',
    ],
    [
      'KOI8-R',
      'fcd4cf20cdcfca20c4cfcd2c20c120dcd4cf20ccc5d32e0d0af720cea3cd20d6c9d7d5d420ccc9d3d92e',
    ],
    [
      'IBM866',
      '9de2ae20acaea920a4aeac2c20a020ede2ae20aba5e12e0d0a8220adf1ac20a6a8a2e3e220aba8e1eb2e',
    ],
  ])('looks beyond an ASCII header when choosing %s', (_name, paragraph) => {
    const bytes = hex('61'.repeat(6000) + paragraph.repeat(600));
    expect(decodeTxt(bytes).text).toBe(
      'a'.repeat(6000) + 'Это мой дом, а это лес.\r\nВ нём живут лисы.'.repeat(600),
    );
  });

  it('keeps a short Cyrillic phrase intact before or after a long English passage', () => {
    const passage = '\r\nThe path crossed the river below the house.'.repeat(400);
    const ascii = new TextEncoder().encode(passage);
    const before = Uint8Array.from([...hex('cff0e8e2e5f2'), ...ascii]);
    const after = Uint8Array.from([...ascii, ...hex('0d0acff0e8e2e5f220ece8f0')]);
    expect(decodeTxt(before).text).toBe(`Привет${passage}`);
    expect(decodeTxt(after).text).toBe(`${passage}\r\nПривет мир`);
  });

  it('uses the whole file when the samples contain only ASCII', () => {
    const bytes = hex(`${'61'.repeat(5000)}20f0d2c9d7c5d420${'61'.repeat(20000)}`);
    expect(decodeTxt(bytes).text).toContain(' Привет ');
  });

  it.each([
    ['UTF-32LE', 'fffe000061000000'],
    ['UTF-32BE', '0000feff00000061'],
    ['damaged UTF-8 BOM text', 'efbbbfc328'],
    ['truncated UTF-8 after Cyrillic', 'd09fd180d0'],
    ['truncated two-letter UTF-8', 'd09fd0'],
    ['incomplete UTF-8 after a dash', '54686520656e6420e28094d0'],
    ['invalid byte after an emoji', 'f09f9a80ff'],
    ['incomplete emoji', '6869f09f9a'],
    ['incomplete euro', '6869e282'],
    ['broken UTF-8 between valid sequences', 'd09fd180ffD0b8d0b2d0b5d182'],
    ['odd UTF-16', 'feff616263'],
    ['unpaired UTF-16 surrogate', 'fffe00d8'],
    ['UTF-16 with NUL', 'fffe61000000'],
    ['NUL', '610062'],
    ['C0 control', '41621b43'],
    ['C1 control', '4162c29f43'],
    ['binary legacy file', 'cff0e8e2e5f200'],
    ['ZIP', '504b0304'],
    ['PDF', '255044462d312e37'],
  ])('rejects %s without guessing another encoding', (_name, bytes) => {
    expect(() => decodeTxt(hex(bytes))).toThrow();
  });
});

describe('TXT display names', () => {
  it('repairs decomposed CP437 mojibake when the CP866 result is convincing', () => {
    const title = 'ç¿¼¡∩∩ ß¬áº¬á (2011) - example.com'.normalize('NFD');
    expect(txtTitle(title)).toBe('Зимняя сказка (2011) - example.com');
  });

  it.each([
    'Book_Утро',
    'Bitva_za_les',
    'De\u0301ja\u0300 vu',
    'Çéêë',
    'ü¿',
    'Åα¿óÑΓ 🌅',
    '∩∩∩∩',
    '╚════╝',
  ])('leaves uncertain or irreversible names alone (case %#)', (title) => {
    expect(txtTitle(title)).toBe(title);
  });
});
