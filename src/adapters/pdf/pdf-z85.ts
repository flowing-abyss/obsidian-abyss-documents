// Z85 has no quote or backslash escapes in JS strings. Prefix the number of
// padded bytes so the last word can carry an arbitrary gzip trailer.
const alphabet =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#';

export function encodePayload(bytes: Uint8Array): string {
  let payload = String((4 - (bytes.length % 4)) % 4);
  for (let i = 0; i < bytes.length; i += 4) {
    let word = 0;
    for (let n = 0; n < 4; n++) word = word * 256 + (bytes[i + n] ?? 0);
    for (let power = 85 ** 4; power >= 1; power /= 85)
      payload += alphabet.charAt(Math.floor(word / power) % 85);
  }
  return payload;
}

export function decodePayload(payload: string): Uint8Array<ArrayBuffer> {
  const values = new Uint8Array(128);
  for (let i = 0; i < 85; i++) values[alphabet.charCodeAt(i)] = i;
  const bytes = new Uint8Array(((payload.length - 1) / 5) * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 1, offset = 0; offset < bytes.length; offset += 4) {
    let word = 0;
    for (let n = 0; n < 5; n++) word = word * 85 + Number(values[payload.charCodeAt(i++)]);
    view.setUint32(offset, word);
  }
  return bytes.subarray(0, bytes.length - Number(payload.charAt(0)));
}
