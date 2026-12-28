type Encoding = 'utf-8' | 'windows-1251' | 'utf-16le' | 'utf-16be';

export interface Fb2Xml {
  text: string;
  encoding: Encoding;
  offset: (index: number) => number;
}

function byteOrderMark(bytes: Uint8Array): Encoding | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'utf-16le';
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'utf-16be';
  }
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8' : null;
}

function declared(text: string): string | undefined {
  const declaration = /^<\?xml\s[^?]*\?>/u.exec(text)?.[0] ?? '';
  return /encoding\s*=\s*["']([^"']+)["']/u.exec(declaration)?.[1]?.toLowerCase();
}

function compatible(label: string | undefined, encoding: Encoding): boolean {
  if (label === undefined || label === encoding) {
    return true;
  }
  if (encoding === 'utf-8') {
    return label === 'utf8';
  }
  return encoding === 'windows-1251' ? label === 'cp1251' : label === 'utf-16';
}

function detect(bytes: Uint8Array): Encoding {
  // Without a BOM the declaration is ASCII in both supported encodings.
  const header = new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(62) + 1));
  return compatible(declared(header), 'utf-8') ? 'utf-8' : 'windows-1251';
}

export function decodeFb2(bytes: Uint8Array): Fb2Xml {
  const bom = byteOrderMark(bytes);
  const encoding = bom ?? detect(bytes);
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (!compatible(declared(text), encoding)) {
    throw new Error('Unsupported or inconsistent FB2 encoding.');
  }
  return {
    text,
    encoding,
    offset(index) {
      if (encoding === 'utf-8') {
        return (bom === null ? 0 : 3) + new TextEncoder().encode(text.slice(0, index)).length;
      }
      // Windows-1251 maps each byte to one UTF-16 code unit. UTF-16 always has a BOM.
      return encoding === 'windows-1251' ? index : 2 + 2 * index;
    },
  };
}

export function encodeRecord(text: string, encoding: Encoding): Uint8Array {
  // The XML wrapper and base64 use only ASCII for Windows-1251.
  if (encoding === 'utf-8' || encoding === 'windows-1251') {
    return new TextEncoder().encode(text);
  }
  const bytes = new Uint8Array(2 * text.length);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < text.length; i++) {
    view.setUint16(2 * i, text.charCodeAt(i), encoding === 'utf-16le');
  }
  return bytes;
}
