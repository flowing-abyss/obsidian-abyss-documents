import type { EpubMark, EpubState } from '../foliate/epub-state.js';
import {
  decodeReaderState,
  encodeReaderState,
  maxReaderStateBytes,
} from '../foliate/reader-state.js';
import { renderFragments, stripFragments } from './fragments.js';
import { parseHtmlPosition } from './position.js';

const prefix = '<!--abyss-documents:reader:';
const version = `${prefix}1:`;
type ReaderData = Pick<EpubState, 'marks' | 'position'>;
type Project = (html: string) => Document;

function check(ok: boolean): asserts ok {
  if (!ok) {
    throw new Error('Invalid HTML reader data.');
  }
}

function encode(position: string | null, marks: readonly EpubMark[]): string {
  check(position === null || parseHtmlPosition(position) !== null);
  if (position === null && marks.length === 0) {
    return '';
  }
  const bytes = encodeReaderState(position, marks);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `${version}${btoa(binary)}-->`;
}

function decode(comment: string): ReaderData {
  check(comment.startsWith(version) && comment.endsWith('-->'));
  const base64 = comment.slice(version.length, -3);
  check(base64.length <= 4 * Math.ceil(maxReaderStateBytes / 3));
  const binary = atob(base64);
  check(btoa(binary) === base64);
  const data = decodeReaderState(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  check(encode(data.position, data.marks) === comment);
  return data;
}

// EOF can be inside an unclosed tag or raw-text element. The HTML parser
// must see our exact standalone comment, even when body/html end tags are omitted.
function terminal(input: string, comment: string, project: Project): Document {
  const doc = project(input + comment);
  const comments = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT);
  for (let node = comments.nextNode(); node !== null; node = comments.nextNode()) {
    if (node.textContent === comment.slice(4, -3)) {
      node.parentNode?.removeChild(node);
      doc.normalize();
      return doc;
    }
  }
  throw new Error('Cannot append an HTML reader comment.');
}

function utf8(bytes: Uint8Array): string {
  try {
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    check(!value.includes('\0'));
    return value;
  } catch {
    throw new Error('Only UTF-8 HTML snapshots are supported.');
  }
}

// External edits can leave a valid reader record pointing at changed text.
// Remove its stale color in the display copy only, never from the source.
function neutralizeStaleMarks(doc: Document, marks: readonly EpubMark[]): void {
  const known = new Set(marks.map((mark) => mark.id));
  for (const el of doc.querySelectorAll('mark[data-abyss-id][style]')) {
    const ids = el.getAttribute('data-abyss-id') ?? '';
    const style = el.getAttribute('style') ?? '';
    if (
      el.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
      el.attributes.length === 2 &&
      el.childNodes.length === 1 &&
      el.childNodes.item(0).nodeType === Node.TEXT_NODE &&
      /^background-color:#[\da-fA-F]{6};color:inherit$/u.test(style) &&
      ids.split(' ').every((id) => known.has(id))
    ) {
      el.replaceWith(el.childNodes.item(0));
    }
  }
  doc.normalize();
}

function verifySource(
  marked: string,
  comment: string,
  data: ReaderData,
  project: Project,
): { html: string; clean: Document } {
  const doc = terminal(marked, comment, project);
  const html = stripFragments(marked);
  const clean = data.marks.length === 0 ? doc : project(html);
  clean.normalize();
  if (data.marks.length === 0) {
    check(html === marked && doc.querySelector('[data-abyss-id]') === null);
  } else {
    const result = renderFragments({ html, project, doc: clean }, data.marks);
    check(result.html === marked);
    result.verify(doc);
  }
  return { html, clean };
}

async function yieldForInput(signal?: AbortSignal): Promise<void> {
  const scheduler = (window as { scheduler?: { yield(): Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === 'function') await scheduler.yield();
  else await new Promise<void>((done) => window.setTimeout(done, 0));
  signal?.throwIfAborted();
}

export class HtmlSource {
  readonly doc: Document;
  readonly state: EpubState;
  private readonly bom: string;
  private readonly html: string;
  private readonly marked: string;
  private readonly saved: string;
  private rendered?: { marked: string; saved: string };

  constructor(
    bytes: Uint8Array,
    private readonly project: Project,
    previous?: HtmlSource,
  ) {
    const raw = utf8(bytes);
    this.bom = raw.startsWith('\ufeff') ? '\ufeff' : '';
    const input = raw.slice(this.bom.length);
    let data: ReaderData = { marks: [], position: null };
    try {
      const index = input.indexOf(prefix);
      const marked = index < 0 ? input : input.slice(0, index);
      // A malformed declaration can parse as a comment without our prefix.
      // It must never be mistaken for the probe appended to an untouched page.
      const comment = index < 0 ? `${version}${crypto.randomUUID()}-->` : input.slice(index);
      if (index >= 0) {
        data = decode(comment);
      }
      // Reuse a projection only after matching the actual UTF-8 readback
      // against a verified input or output, including BOM and ordered marks.
      if (previous?.matches(this.bom, marked, data, project) === true) {
        this.html = previous.html;
        this.marked = marked;
        this.doc = previous.doc;
        this.saved = JSON.stringify(data.marks);
        this.state = { ...data, marksWritable: true, positionWritable: true };
        return;
      }
      const { html, clean } = verifySource(marked, comment, data, project);
      this.doc = clean;
      this.html = html;
      this.marked = marked;
      this.state = { ...data, marksWritable: true, positionWritable: true };
    } catch {
      this.doc = project(input);
      neutralizeStaleMarks(this.doc, data.marks);
      this.html = input;
      this.marked = input;
      this.state = { ...data, marksWritable: false, positionWritable: false };
    }
    this.saved = JSON.stringify(data.marks);
  }

  private matches(bom: string, marked: string, data: ReaderData, project: Project): boolean {
    if (!this.state.marksWritable || this.project !== project || this.bom !== bom) return false;
    const saved = JSON.stringify(data.marks);
    return (
      (this.saved === saved && this.marked === marked) ||
      (this.rendered?.saved === saved && this.rendered.marked === marked)
    );
  }

  samePublication(other: HtmlSource): boolean {
    return this.bom === other.bom && this.html === other.html;
  }

  async write(
    position: string | null,
    marks: readonly EpubMark[],
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (!this.state.marksWritable) {
      throw new Error('This HTML snapshot is read-only.');
    }
    const comment = encode(position, marks);
    let html = this.marked;
    const saved = JSON.stringify(marks);
    if (this.saved !== saved) {
      html = this.html;
      if (marks.length > 0) {
        const result = renderFragments({ html, project: this.project, doc: this.doc }, marks);
        await yieldForInput(signal);
        result.verify(terminal(result.html, comment, this.project));
        await yieldForInput(signal);
        html = result.html;
        this.rendered = { marked: html, saved };
      }
    }
    return new TextEncoder().encode(this.bom + html + comment);
  }
}
