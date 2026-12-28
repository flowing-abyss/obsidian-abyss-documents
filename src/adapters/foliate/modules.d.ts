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
  import type { BookTarget, EPUB } from 'foliate-js/epub.js';
  export interface BookRenderer extends HTMLElement {
    readonly atEnd?: boolean;
    readonly scrolled?: boolean;
    readonly end: number;
    readonly viewSize: number;
    pendingScroll?(): { index: number; range: Range } | null;
    open(book: EPUB): void;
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
