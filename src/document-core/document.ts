import type { TFile } from 'obsidian';
import type {
  AnnotationEditor,
  AnnotationInteraction,
  TextSelection,
} from './annotation-interaction.js';
import type { AnnotationGeometry, AnnotationSink, DocumentAnnotation } from './annotations.js';
import type { Passage } from './passage.js';
import type { ReaderLayout, ReaderScale, ReadingAppearance } from './reading.js';

export type DocumentCapability =
  | 'reflow'
  | 'position-write'
  | 'text-write'
  | 'page-previews'
  | 'page-navigation'
  | 'zoom'
  | 'page-layout'
  | 'reading-colors'
  | 'outline'
  | 'text-search'
  | 'text-selection'
  | 'annotation-snapshots'
  | 'existing-annotations'
  | 'annotation-write'
  | 'ocr';

export interface DocumentDescriptor {
  readonly path: string;
  readonly name: string;
  readonly fingerprint: string;
  readonly pageCount: number;
}

export interface OutlineItem {
  readonly id: string;
  readonly label: string;
  readonly target: DocumentLocation | null;
  readonly children: readonly OutlineItem[];
}

import type { TextLocation } from './annotations.js';
export type { TextLocation };
export type DocumentLocation = TextLocation | PageLocation;
export type PageLocation =
  | {
      readonly coordinateSpace?: never;
      readonly pageIndex: number;
      readonly x?: never;
      readonly y?: never;
    }
  | {
      readonly coordinateSpace: 'page-points-top-left' | 'pdf-points-bottom-left';
      readonly pageIndex: number;
      readonly x?: number;
      readonly y?: number;
    };

export interface PdfPageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewportAnnotationSnapshot {
  readonly nativeId: string;
  readonly runtimeId?: string;
  readonly provisionalId?: string;
  readonly pageIndex: number;
  readonly type: DocumentAnnotation['type'];
  readonly rects: readonly PdfPageRect[];
  readonly authoritative?: boolean;
  readonly geometry?: AnnotationGeometry | undefined;
  readonly ink?: Extract<AnnotationGeometry, { kind: 'ink' }> | undefined;
  readonly selectedText?: string;
  readonly color?: string;
  readonly comment?: string;
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly writable?: boolean;
  readonly canComment?: boolean;
}

export type ViewportAnnotationChange =
  | { readonly operation: 'upsert'; readonly annotation: ViewportAnnotationSnapshot }
  | {
      readonly operation: 'remove';
      readonly nativeId: string;
      readonly provisionalId?: string;
    };

export interface PreviewMatchRange {
  readonly end: number;
  readonly start: number;
}

export interface SearchHit {
  readonly passage?: Passage;
  readonly id: string;
  readonly pageIndex?: number;
  readonly chapter?: string;
  readonly matchIndex: number;
  readonly preview: string;
  readonly previewMatches: readonly PreviewMatchRange[];
}

export interface SearchResultSet {
  readonly query: string;
  readonly hits: readonly SearchHit[];
  readonly complete: boolean;
  readonly failed?: boolean;
}

export type ViewportEvent =
  | { readonly type: 'reading-tap'; readonly count: 1 | 2 }
  | {
      readonly type: 'reader-shortcut';
      readonly action: 'search' | 'save' | 'undo-annotation' | 'redo-annotation';
    }
  | { readonly type: 'reading-progress'; readonly fraction: number; readonly chapter: string }
  | { readonly type: 'annotations-updated'; readonly annotations: readonly DocumentAnnotation[] }
  | { readonly type: 'reader-error'; readonly message: string; readonly cause: unknown }
  | { readonly type: 'page-change'; readonly pageIndex: number }
  | { readonly type: 'reading-position'; readonly location: DocumentLocation }
  | { readonly type: 'scale-change'; readonly scale: ReaderScale }
  | { readonly type: 'geometry-change'; readonly reason: 'layout' | 'refit' | 'scale' }
  | { readonly type: 'annotation-layer-rendered'; readonly pageIndex: number }
  | { readonly type: 'search-results'; readonly results: SearchResultSet }
  | { readonly type: 'annotation-change'; readonly change: ViewportAnnotationChange }
  | { readonly type: 'annotation-select'; readonly nativeId: string | null }
  | {
      readonly type: 'annotation-snapshot';
      readonly annotations: readonly ViewportAnnotationSnapshot[];
    }
  | {
      readonly type: 'annotation-mutation-error';
      readonly action:
        | 'change-style'
        | 'change-color'
        | 'delete-annotation'
        | 'delete-comment'
        | 'open-annotation'
        | 'save-comment';
      readonly cause: unknown;
    }
  | { readonly type: 'render-error'; readonly pageIndex: number; readonly cause: unknown };

export interface AnnotationTargets {
  readonly isDrawing?: () => boolean;
  readonly isInteractiveMark?: (element: Element, clientX: number, clientY: number) => boolean;
  readonly isSelectedEditor: (element: Element) => boolean;
  readonly isInactiveLayer: (element: Element) => boolean;
  readonly isFocusSink: (element: Element) => boolean;
}

export type NavigationTarget = { readonly label: string };

export interface AnnotationDragTarget {
  readonly continuationOf?: { readonly id: string; readonly pageIndex: number };
  readonly id: string;
  readonly pageIndex: number | null;
}

export type AnnotationDrag = (
  target: AnnotationDragTarget,
) => ((data: DataTransfer) => boolean) | null;

export interface DocumentViewport {
  readonly textEditor?: {
    readonly editing: boolean;
    readonly composing: boolean;
    setEditing(enabled: boolean): void;
    flush(): void;
  };
  turn?(direction: -1 | 1): Promise<void>;
  goToFraction?(fraction: number): Promise<void>;
  setAnnotationDrag?(prepare: AnnotationDrag): void;
  /** Exact re-entry point when the reading line includes a tolerance for outline tracking. */
  readonly resumeLocation?: DocumentLocation | null;
  readonly resumeIncludesScale?: boolean;
  /** Last position reached by the reader. Passive layout and restoration leave it unchanged. */
  readonly readingAnchor?: DocumentLocation | null;
  restoreReadingAnchor?(location: DocumentLocation): void;
  indicateAnnotation?(id: string): boolean;
  indicateLocation?(location: DocumentLocation, target: NavigationTarget): void;
  readonly selectionObserver?: {
    onSelection(listener: (selection: TextSelection | null) => void): () => void;
    retain?(token: string): boolean;
    release?(token: string): boolean;
    resolveAnchor?(token: string): DOMRect | null;
  };
  readonly annotationTargets?: AnnotationTargets;
  readonly annotationEditor?: AnnotationEditor | null;
  readonly annotationInteraction?: AnnotationInteraction | null;
  readonly pageCount: number;
  mount(host: HTMLElement, signal?: AbortSignal): Promise<void>;
  goTo(location: DocumentLocation, options?: { readonly passive: boolean }): Promise<void>;
  setScale?(scale: ReaderScale): void;
  stepScale?(direction: -1 | 1): void;
  setLayout?(layout: ReaderLayout): void;
  /** When available this reflects the effective raster polarity after theme processing. */
  imagesInverted?: boolean;
  resetImageInversion?(): void;
  setReadingColors?(appearance: ReadingAppearance): void;
  search?(query: string): void;
  setSearchVisible?(visible: boolean): void;
  searchAgain?(direction: 'next' | 'previous'): void;
  selectSearchHit?(hit: SearchHit, query: string): Promise<void>;
  onEvent(listener: (event: ViewportEvent) => void): () => void;
  focus(): void;
  destroy(): Promise<void>;
}

export interface DocumentTextCoverage {
  readonly total: number;
  readonly withText: number;
  readonly currentHasText: boolean;
}

export interface DocumentOcr {
  inspect(index: number, signal: AbortSignal): Promise<DocumentTextCoverage>;
  sample(index: number, canvas: HTMLCanvasElement, signal: AbortSignal): Promise<Uint8Array>;
  process(
    original: Uint8Array,
    recognize: (bytes: Uint8Array) => Promise<Uint8Array>,
    pageIndex: number | undefined,
    signal: AbortSignal,
  ): Promise<Uint8Array | null>;
}

export interface ReadingPositionPolicy {
  readonly idleMs: number;
  readonly maximumWaitMs: number;
  repeatInterval(verifiedDurationMs: number): number;
}

export interface DocumentSession {
  sectionLocation?(section: number): TextLocation | undefined;
  readonly readingDirection?: 'rtl' | 'ltr';
  readonly liveAnnotations?: boolean;
  readonly readingWarning?: string;
  readonly ocr?: DocumentOcr;
  readonly initialReadingPosition?: DocumentLocation | null;
  readonly readingPositionPolicy?: ReadingPositionPolicy;
  /** Revision of derived annotations. Reading preferences use the stable descriptor fingerprint. */
  readonly annotationCacheKey?: string;
  readonly annotationCapabilities?: {
    readonly canCopyText?: boolean;
    readonly readOnlyReason: { readonly message: string } | null;
  };
  readonly descriptor: DocumentDescriptor;
  readonly capabilities: ReadonlySet<DocumentCapability>;
  renderPagePreview?(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
  ): Promise<void>;
  renderAreaImage?(
    annotation: DocumentAnnotation,
    doc: Document,
    thumbnail?: boolean,
  ): Promise<Blob>;
  listAnnotations?(signal: AbortSignal, sink: AnnotationSink): Promise<void>;
  getOutline?(): Promise<readonly OutlineItem[]>;
  createViewport(): Promise<DocumentViewport>;
  close(): Promise<void>;
}

export interface DocumentAdapter {
  readonly id: string;
  supports(file: TFile): boolean;
  open(file: TFile, signal: AbortSignal): Promise<DocumentSession>;
}
