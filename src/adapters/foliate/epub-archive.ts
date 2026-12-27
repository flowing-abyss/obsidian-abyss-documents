import { check, equalBytes, extract, indexZip, rewriteZip } from './epub-zip.js';

const container = 'urn:oasis:names:tc:opendocument:xmlns:container';
const xmlEnc = 'http://www.w3.org/2001/04/xmlenc#';
const metadata = 'META-INF/metadata.xml';
const annotations = 'META-INF/annotations.json';
const decoder = new TextDecoder('utf-8', { fatal: true });
const isState = (name: string): boolean => name === metadata || name === annotations;

export function parseXml(text: string): Element {
  check(!/<!DOCTYPE|<\?xml-stylesheet/iu.test(text));
  const declaration = /^\uFEFF?<\?xml\s[^?]*\?>/iu.exec(text)?.[0] ?? '';
  const encoding = /encoding\s*=\s*["']([^"']+)/iu.exec(declaration)?.[1];
  check(encoding === undefined || encoding.toLowerCase() === 'utf-8');
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  check(xml.getElementsByTagNameNS('*', 'parsererror').length === 0);
  return xml.documentElement;
}

function control(archive: EpubArchive, name: string): Element {
  check(archive.getSize(name) <= 1024 * 1024);
  const root = parseXml(archive.text(name) ?? '');
  check(root.namespaceURI === container);
  return root;
}

export function containerPath(uri: string): string {
  const path = decodeURIComponent(uri);
  check(!path.startsWith('/') && !path.includes('\\') && !path.includes(':'));
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') check(parts.pop() !== undefined);
    else if (part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function rootfiles(archive: EpubArchive): number {
  const root = control(archive, 'META-INF/container.xml');
  check(root.localName === 'container' && root.getAttribute('version') === '1.0');
  const roots = root.getElementsByTagNameNS(container, 'rootfile');
  check(roots.length > 0);
  for (const item of Array.from(roots)) {
    const path = containerPath(item.getAttribute('full-path') ?? '');
    const parent: Element | null = item.parentElement;
    check(parent?.localName === 'rootfiles' && parent.parentNode === root);
    check(item.getAttribute('media-type') === 'application/oebps-package+xml');
    check(!path.startsWith('META-INF/') && archive.has(path));
  }
  return roots.length;
}

function knownMethod(method: string | null | undefined): boolean {
  return (
    // eslint-disable-next-line sonarjs/no-clear-text-protocols -- OCF font obfuscation identifier, never fetched.
    method === 'http://www.idpf.org/2008/embedding' || method === 'http://ns.adobe.com/pdf/enc#RC'
  );
}
function fontObfuscation(archive: EpubArchive): void {
  const name = 'META-INF/encryption.xml';
  if (!archive.has(name)) {
    return;
  }
  const root = control(archive, name);
  check(root.localName === 'encryption' && root.children.length > 0);
  for (const item of Array.from(root.children)) {
    check(item.namespaceURI === xmlEnc && item.localName === 'EncryptedData');
    const methods = item.getElementsByTagNameNS(xmlEnc, 'EncryptionMethod');
    const refs = item.getElementsByTagNameNS(xmlEnc, 'CipherReference');
    check(methods.length === 1 && refs.length === 1);
    const method = methods[0]?.getAttribute('Algorithm');
    const path = containerPath(refs[0]?.getAttribute('URI') ?? '');
    check(knownMethod(method));
    // Some converters package numbered fonts as .dat with unrelated MIME types.
    check(
      /(?:\.(?:otf|ttf|woff2?|ttc)|(?:^|\/)fonts\/\d+\.dat)$/iu.test(path) && archive.has(path),
    );
  }
}

export class EpubArchive {
  readonly writable: boolean;
  private readonly index: ReturnType<typeof indexZip>;

  constructor(private readonly bytes: Uint8Array) {
    this.index = indexZip(bytes);
    check(this.text('mimetype') === 'application/epub+zip');
    const publications = rootfiles(this);
    fontObfuscation(this);
    this.writable =
      !this.index.zip64 &&
      publications === 1 &&
      !this.has('META-INF/signatures.xml') &&
      !this.has('META-INF/rights.xml');
  }
  getSize(name: string): number {
    return this.index.entries.get(name)?.size ?? 0;
  }
  has(name: string): boolean {
    return this.index.entries.has(name);
  }
  read(name: string): Uint8Array | null {
    const entry = this.index.entries.get(name);
    return entry === undefined ? null : extract(entry);
  }
  text(name: string): string | null {
    const bytes = this.read(name);
    return bytes === null ? null : decoder.decode(bytes);
  }
  replace(changes: ReadonlyMap<string, Uint8Array | null>): Uint8Array {
    if (changes.size === 0) {
      return this.bytes;
    }
    check(this.writable);
    for (const [name, bytes] of changes) {
      check(isState(name) && (bytes === null || bytes.length <= 16 * 1024 * 1024));
    }
    return rewriteZip(this.index, changes);
  }
  samePublication(other: EpubArchive): boolean {
    for (const [name, entry] of this.index.entries) {
      if (isState(name)) {
        continue;
      }
      const target = other.index.entries.get(name);
      if (target?.size !== entry.size || target.crc !== entry.crc) {
        return false;
      }
      if (target.method === entry.method && equalBytes(target.data, entry.data)) {
        continue;
      }
      if (!equalBytes(extract(entry), extract(target))) {
        return false;
      }
    }
    return [...other.index.entries.keys()].every((name) => isState(name) || this.has(name));
  }
}
