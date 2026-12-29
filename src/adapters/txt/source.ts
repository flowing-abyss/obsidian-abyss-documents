const controls = /(?![\t\n\r\f])\p{Cc}/u;
const commonPairs = new Set(
  'ст но то на ен ов ни ра во ко пр ро по ос го не ал ли от ре та за ер ве ск ка ан ел ор ла ит ет ри те ть ки ле од ол де ий из нё ём сё'.split(
    ' ',
  ),
);
const commonWords = new Set(
  'и в во не на я что он она с как к по из это для от то так был бы до его а да'.split(' '),
);

function pairCount(text: string): number {
  const lower = text.toLowerCase();
  let hits = 0;
  for (let i = 1; i < lower.length; i++) if (commonPairs.has(lower.slice(i - 1, i + 1))) hits++;
  return hits;
}

function count(text: string, pattern: RegExp): number {
  let hits = 0;
  while (pattern.exec(text) !== null) hits++;
  return hits;
}

function russian(text: string): number {
  let score = count(text, /[а-яё]/giu) + 2 * pairCount(text);
  for (const word of text.match(/[а-яё]+/giu) ?? []) {
    if (commonWords.has(word.toLowerCase())) score += 4;
    if (/[а-яё][А-ЯЁ]/u.test(word)) score -= word.length * 2;
    if (/^[А-ЯЁ]{2,}$/u.test(word)) score -= word.length / 3;
  }
  score -= 6 * count(text, /[a-z][а-яё]|[а-яё][a-z]/giu);
  return score;
}

function plausibility(text: string, western: boolean): number {
  // A Latin word with a single accented letter is evidence against a
  // Cyrillic reading. Whole runs of accents usually mean the opposite.
  // ASCII words are weak context only. Every candidate preserves them.
  if (!/[^\p{ASCII}]/u.test(text)) return 0;
  const language = western
    ? 5 * count(text, /[A-Za-z][À-ÿŒœ]|[À-ÿŒœ][A-Za-z]/gu) -
      3 * count(text, /[À-ÿ]{2}/gu) +
      3 * Math.min(2, count(text, /[A-Za-z]{2,}/gu)) +
      6 * count(text, /[€£]\s?\d|\d\s?[€£]/gu)
    : russian(text);
  return language - 8 * count(text, /[─-▟ЀЂ-Џѐђ-џ¬®¤]|(?![\t\n\r\f])\p{Cc}/gu);
}

function samples(bytes: Uint8Array): Uint8Array[] {
  const size = 4096;
  if (bytes.length <= size * 3) return [bytes];
  const mid = Math.floor((bytes.length - size) / 2);
  return [bytes.subarray(0, size), bytes.subarray(mid, mid + size), bytes.subarray(-size)];
}

function legacy(bytes: Uint8Array): string {
  const chunks = samples(bytes);
  const candidates = ['windows-1251', 'ibm866', 'koi8-r', 'windows-1252'].map((name) => {
    const decoder = new TextDecoder(name, { fatal: true });
    const score = (chunk: Uint8Array): number =>
      plausibility(decoder.decode(chunk), name === 'windows-1252');
    const scores = chunks.map(score);
    return { decoder, score, scores, total: scores.reduce((sum, n) => sum + n, 0) };
  });
  const [first, second] = [...candidates].sort((a, b) => b.total - a.total);
  if (first === undefined || second === undefined) throw new Error('Unsupported TXT encoding.');
  const certain =
    first.total > 0 &&
    first.total - second.total > first.total * 0.1 &&
    first.scores.every((n, i) => candidates.every((other) => n >= (other.scores[i] ?? 0)));
  if (certain || chunks.length === 1) return first.decoder.decode(bytes);
  // A weak lead or contradictory samples call for a full pass. Preserve
  // candidate order on ties so Windows-1251 wins ambiguous Cyrillic input.
  for (const candidate of candidates) candidate.total = candidate.score(bytes);
  return candidates
    .reduce((a, b) => (a.total >= b.total ? a : b), candidates[0] ?? first)
    .decoder.decode(bytes);
}

function utf8Evidence(diagnostic: string): { intact: number; broken: number } {
  let intact = 0;
  let broken = 0;
  for (let i = 0; i < diagnostic.length; i++) {
    const code = diagnostic.charCodeAt(i);
    if (code === 0xfffd) broken++;
    // Count each non-ASCII scalar once, including a surrogate pair.
    else if (code > 0x7f && (code < 0xdc00 || code > 0xdfff)) intact++;
  }
  return { intact, broken };
}

function unmarked(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Diagnostic only. Do not turn a few broken characters in an otherwise
    // valid multibyte stream into mojibake by guessing a legacy encoding.
    const diagnostic = new TextDecoder().decode(bytes);
    const { broken, intact } = utf8Evidence(diagnostic);
    // A single final replacement after an otherwise valid prefix suggests
    // truncation if the prefix or the partial character was multibyte. A
    // lone high byte after ASCII is also common in legacy text (e.g. café).
    const damagedEnd =
      broken === 1 && diagnostic.endsWith('\uFFFD') && bytes.length > diagnostic.length;
    if (intact >= 2 * broken) throw new Error('Damaged UTF-8 text.');
    const text = legacy(bytes);
    // Short legacy words can also begin with one valid UTF-8 sequence.
    // Require corroborating language evidence before accepting that reading.
    if (damagedEnd && pairCount(text) < 2) throw new Error('Damaged UTF-8 text.');
    return text;
  }
}

export function hasBinarySignature(prefix: string): boolean {
  return prefix.startsWith('%PDF-') || prefix.startsWith('GIF89a');
}

export function decodeTxt(bytes: Uint8Array): { text: string; bom: boolean } {
  const prefix = String.fromCharCode(...bytes.subarray(0, 8));
  if (prefix.startsWith('\xff\xfe\0\0') || prefix.startsWith('\0\0\xfe\xff'))
    throw new Error('UTF-32 text is unsupported.');
  if (hasBinarySignature(prefix)) throw new Error('Binary data in TXT file.');
  const bom = prefix.startsWith('\xef\xbb\xbf');
  let text: string;
  if (prefix.startsWith('\xff\xfe'))
    text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  else if (prefix.startsWith('\xfe\xff'))
    text = new TextDecoder('utf-16be', { fatal: true }).decode(bytes);
  else if (bom) text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  else text = unmarked(bytes);
  if (controls.test(text)) throw new Error('Unexpected control characters in TXT file.');
  return { text, bom };
}

// ZIP tools may interpret a DOS Cyrillic filename as CP437. Only reverse a
// lossless mapping with multiple telltale symbols and a plausible Russian word.
const cp437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
export function txtTitle(basename: string): string {
  const title = basename.normalize('NFC');
  if (count(title, /[¿⌐¬½¼¡αΓπΣσµτΦΘΩδ∞φε∩]/gu) < 2) return basename;
  const bytes: number[] = [];
  for (const letter of title) {
    const code = letter.charCodeAt(0);
    if (code > 127 && !cp437.includes(letter)) return basename;
    bytes.push(code < 128 ? code : 128 + cp437.indexOf(letter));
  }
  const candidate = new TextDecoder('ibm866', { fatal: true }).decode(Uint8Array.from(bytes));
  return /[а-яё]{4}/iu.test(candidate) && pairCount(candidate) > 0 && !/[─-▟]/u.test(candidate)
    ? candidate
    : basename;
}
