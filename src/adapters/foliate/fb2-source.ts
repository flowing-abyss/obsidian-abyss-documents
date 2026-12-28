import type { EpubMark, EpubState } from './epub-state.js';
import { decodeFb2, encodeRecord, type Fb2Xml } from './fb2-encoding.js';
import { encodeFb2State, readFb2State } from './fb2-state.js';

// eslint-disable-next-line sonarjs/no-clear-text-protocols -- FictionBook namespace.
const namespace = 'http://www.gribuser.ru/xml/fictionbook/2.0';
const reader = 'urn:abyss-documents:reader:';
const owner = `${reader}1`;

function check(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Invalid or unsafe FB2 document.');
  }
}

function children(root: Element, name: string): Element[] {
  return Array.from(root.children).filter(
    (child) => child.namespaceURI === root.namespaceURI && child.localName === name,
  );
}

function parse(text: string): Element {
  checkDeclarations(text);
  const document = new DOMParser().parseFromString(text, 'application/xml');
  check(document.getElementsByTagNameNS('*', 'parsererror').length === 0);
  const root = document.documentElement;
  check(root.localName === 'FictionBook');
  check(root.namespaceURI === namespace || root.namespaceURI === null);
  check(children(root, 'body').length > 0);
  return root;
}

interface Metadata {
  description: Element;
  record: Element | undefined;
  output: Element | undefined;
}

function metadata(root: Element): Metadata {
  const descriptions = children(root, 'description');
  const description = descriptions[0];
  check(descriptions.length === 1 && description !== undefined);
  const records = Array.from(root.getElementsByTagNameNS(root.namespaceURI, 'custom-info')).filter(
    (element) => element.getAttribute('info-type')?.startsWith(reader) === true,
  );
  check(records.length <= 1);
  const record = records[0];
  if (record !== undefined) {
    check(description.isSameNode(record.parentNode) && record.getAttribute('info-type') === owner);
  }
  const output = children(description, 'output')[0];
  if (output !== undefined) {
    for (const field of children(description, 'custom-info')) {
      check((field.compareDocumentPosition(output) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    }
  }
  return { description, record, output };
}

interface Tag {
  start: number;
  end: number;
  closing: boolean;
  empty: boolean;
}

const delimiters = [
  ['<!--', '-->'],
  ['<![CDATA[', ']]>'],
  ['<?', '?>'],
] as const;

function skip(text: string, start: number): number | null {
  for (const [open, close] of delimiters) {
    if (text.startsWith(open, start)) {
      // The final dashes in <!-- cannot be part of the closing delimiter.
      const end = text.indexOf(close, start + open.length);
      check(end >= 0);
      return end + close.length;
    }
  }
  return null;
}

// Reject DTDs and stylesheet instructions before parsing. Inside comments,
// CDATA and other processing instructions the same text is inert.
function checkDeclarations(text: string): void {
  const marker = /<[!?]/gu;
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    const end = skip(text, match.index);
    check(end !== null && !/^<\?xml-stylesheet/iu.test(text.slice(match.index, end)));
    marker.lastIndex = end;
  }
}

// XML is already parsed. Walk only the tags up to the splice, skipping quoted
// attribute values and non-element markup without normalizing its source.
function* tags(text: string): Generator<Tag> {
  const tokens = /"[^"]*"|'[^']*'|>/gu;
  for (let start = text.indexOf('<'); start >= 0;) {
    const next = skip(text, start);
    if (next !== null) {
      start = text.indexOf('<', next);
      continue;
    }
    tokens.lastIndex = start + 1;
    while (tokens.exec(text)?.[0] !== '>') {
      check(tokens.lastIndex > 0);
    }
    const end = tokens.lastIndex;
    yield { start, end, closing: text[start + 1] === '/', empty: text[end - 2] === '/' };
    start = text.indexOf('<', end);
  }
}

function* boundaries(document: Document, text: string): Generator<{ element: Node; tag: Tag }> {
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  let parent: Node = document;
  for (const tag of tags(text)) {
    const element = tag.closing ? parent : walker.nextNode();
    check(element !== null && element.parentNode !== null);
    check(tag.closing || parent.isSameNode(element.parentNode));
    yield { element, tag };
    parent = tag.closing || tag.empty ? element.parentNode : element;
  }
}

function span(text: string, fields: Metadata): [number, number] {
  const { description, record, output } = fields;
  let from = 0;
  for (const { element, tag } of boundaries(description.ownerDocument, text)) {
    if (record?.isSameNode(element) === true) {
      if (tag.closing) {
        return [from, tag.end];
      }
      from = tag.start;
    }
    if (output?.isSameNode(element) === true || (tag.closing && description.isSameNode(element))) {
      return [tag.start, tag.start];
    }
  }
  throw new Error('Missing closing FB2 description tag.');
}

interface Slot {
  start: number;
  end: number;
  name: string;
  encoding: Fb2Xml['encoding'];
}

function locate(root: Element, xml: Fb2Xml): { slot: Slot; state: EpubState } {
  const fields = metadata(root);
  const { prefix } = fields.description;
  const name = prefix === null ? 'custom-info' : `${prefix}:custom-info`;
  check(xml.encoding !== 'windows-1251' || /^\p{ASCII}+$/u.test(name));
  const data =
    fields.record === undefined ? { position: null, marks: [] } : readFb2State(fields.record);
  const [start, end] = span(xml.text, fields);
  return {
    slot: { start: xml.offset(start), end: xml.offset(end), name, encoding: xml.encoding },
    state: { ...data, positionWritable: true, marksWritable: true },
  };
}

export class Fb2Source {
  readonly root: Element;
  readonly state: EpubState;
  private readonly slot: Slot | null;

  constructor(private readonly bytes: Uint8Array) {
    const xml = decodeFb2(bytes);
    this.root = parse(xml.text);
    try {
      const { slot, state } = locate(this.root, xml);
      this.slot = slot;
      this.state = state;
    } catch {
      // Damaged or future metadata must remain readable without being replaced.
      this.slot = null;
      this.state = { position: null, marks: [], positionWritable: false, marksWritable: false };
    }
  }

  write(position: string | null, marks: readonly EpubMark[]): Uint8Array {
    check(this.slot !== null);
    const { start, end, name, encoding } = this.slot;
    const value =
      position === null && marks.length === 0
        ? ''
        : `<${name} info-type="${owner}">${encodeFb2State(position, marks)}</${name}>`;
    const field = encodeRecord(value, encoding);
    const updated = new Uint8Array(this.bytes.length - (end - start) + field.length);
    updated.set(this.bytes.subarray(0, start));
    updated.set(field, start);
    updated.set(this.bytes.subarray(end), start + field.length);
    return updated;
  }

  samePublication(other: Fb2Source): boolean {
    let a = 0;
    let b = 0;
    while (a < this.bytes.length && b < other.bytes.length) {
      if (a === this.slot?.start) {
        a = this.slot.end;
      }
      if (b === other.slot?.start) {
        b = other.slot.end;
      }
      if (this.bytes[a++] !== other.bytes[b++]) {
        return false;
      }
    }
    return a === this.bytes.length && b === other.bytes.length;
  }
}
