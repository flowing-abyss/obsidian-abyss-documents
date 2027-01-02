declare module 'foliate-js/epub.js' {
  export class EPUB {
    constructor(loader: {
      loadText(name: string): Promise<string | null>;
      loadBlob(name: string): Promise<Blob | null>;
      getSize(name: string): number;
    });
    init(): Promise<this>;
    sections: Array<{
      id: string;
      cfi: string;
      size: number;
      linear?: string;
      resolveHref: (href: string) => string;
      createDocument(): Promise<Document>;
    }>;
    resources: {
      manifest: Array<{ href: string; mediaType: string }>;
      spine: Array<{ properties?: string[] }>;
    };
    dir: string;
    rendition: { layout?: string; spread?: string };
    toc?: BookHeading[];
    resolveCFI(address: string): { index: number; anchor: (doc: Document) => Range };
    resolveHref(href: string): BookTarget | null;
    transformTarget: EventTarget;
    destroy(): void;
  }
  export interface BookHeading {
    label: string;
    href?: string | null;
    subitems?: BookHeading[];
  }
  export interface BookTarget {
    index: number;
    anchor?: number | ((doc: Document) => Range | Element | number | null);
  }
}
declare module 'foliate-js/epubcfi.js' {
  export function joinIndir(base: string, address: string): string;
  export function fromRange(range: Range): string;
}
declare module 'foliate-js/paginator.js' {
  import type { BookHeading, BookTarget } from 'foliate-js/epub.js';

  // The Foliate paginator consumes sections. Only EPUB has a manifest and spine CFIs.
  export interface FoliateBook {
    dir: string;
    rendition: { layout?: string; spread?: string };
    toc?: BookHeading[];
    sections: Array<{
      id: string;
      size: number;
      linear?: string;
      cfi?: string;
      sourceText?: string;
      resolveHref(href: string): string;
      createDocument(mode?: 'text'): Promise<Document>;
      load?(): string | Promise<string>;
      unload?(): void;
    }>;
    resolveHref(href: string): BookTarget | null;
    point?(index: number, visible?: Range): string;
    resolveCFI?(address: string): { index: number; anchor: (doc: Document) => Range };
    destroy(): void;
  }

  export interface BookRenderer extends HTMLElement {
    readonly atEnd?: boolean;
    readonly scrolled?: boolean;
    readonly end: number;
    readonly viewSize: number;
    pendingScroll?(): { index: number; range: Range } | null;
    open(book: FoliateBook): void;
    goTo(target: BookTarget): Promise<void>;
    prev(): Promise<void>;
    next(): Promise<void>;
    setStyles?(css: string | [before: string, after: string]): void;
    render?(): void;
    getContents(): Array<{ doc: Document }>;
    destroy(): void;
  }
  export function createRenderer(
    win: Window,
    loadChapterFrame: (frame: HTMLIFrameElement, src: string) => Promise<void>,
  ): BookRenderer;
}
declare module 'foliate-js/fixed-layout.js' {
  export { createRenderer } from 'foliate-js/paginator.js';
}
declare module 'foliate-js/mobi.js' {
  import type { BookHeading, BookTarget } from 'foliate-js/epub.js';
  export interface MobiPublication {
    parser: DOMParser;
    sections: Array<{ size: number; createDocument(): Promise<Document> } | { linear: 'no' }>;
    dir?: string;
    rendition?: { layout: string };
    toc?: BookHeading[];
    resolveHref(href: string): BookTarget | Promise<BookTarget | undefined>;
    destroy(): void;
  }
  export class MOBI {
    constructor(options: { unzlib: (bytes: Uint8Array) => Uint8Array });
    headers: { mobi: { version: number } };
    open(file: Blob): Promise<MobiPublication>;
  }
}
declare module 'foliate-js/comic-book.js' {
  export interface ComicBook {
    metadata: { title: string };
    sections: Array<{ id: string; size: number }>;
    toc: Array<{ label: string; href: string }>;
    getCover(): Promise<Blob>;
    resolveHref(href: string): { index: number };
    destroy(): void;
  }
  export function makeComicBook(
    loader: {
      entries: Array<{ filename: string }>;
      loadBlob: (id: string) => Promise<Blob>;
      getSize: (id: string) => number;
    },
    file: { name: string },
  ): ComicBook;
}
declare module '*cbr-worker.ts?raw' {
  const script: string;
  export default script;
}
