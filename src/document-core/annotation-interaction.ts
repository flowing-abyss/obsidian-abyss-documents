import type { ConvertibleAnnotationType, DocumentAnnotation, MarkupTool } from './annotations.js';
export interface SelectionRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface TextSelection {
  readonly token: string;
  readonly text: string;
  readonly pageIndex?: number;
  readonly clientRect: SelectionRect;
  readonly clientRects: readonly SelectionRect[];
  readonly input: 'pointer' | 'touch' | 'keyboard';
  readonly adjustable?: boolean;
  readonly preferredMarkup?: { readonly style: ConvertibleAnnotationType; readonly color: string };
}

export interface AnnotationFocusActivation {
  readonly kind: 'sidebar';
  readonly rowId: string;
}

export interface AnnotationFocus {
  readonly activation?: AnnotationFocusActivation | undefined;
  readonly annotations: readonly DocumentAnnotation[];
  readonly editable: boolean;
  readonly focusComment?: boolean | undefined;
  readonly lease?: AnnotationFocusLease | undefined;
  readonly position?: { readonly x: number; readonly y: number } | undefined;
}

export interface AnnotationFocusLease {
  release(): void;
}

export interface AnnotationUpdate {
  readonly textStyle?: ConvertibleAnnotationType;
  readonly annotations: readonly DocumentAnnotation[];
  readonly color?: string | undefined;
  readonly comment?: string | undefined;
}

export type AnnotationLogicalMode =
  'neutral' | 'one-shot' | 'quick-highlight' | 'ink' | 'freetext' | 'disabled';

export type AnnotationActivationResult = 'editable' | 'readonly' | 'cancelled';

export type AnnotationActivationSource = {
  readonly clientPosition?: { readonly x: number; readonly y: number } | undefined;
  readonly kind: 'root-click' | 'root-context' | 'sidebar';
  readonly preserveNativeSelection?: boolean | undefined;
  readonly rowId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
};

export interface ProjectedAnnotation {
  readonly aliases?: readonly string[];
  readonly annotation: DocumentAnnotation;
  readonly editorUid?: string;
  readonly stableId: string;
}

export type AnnotationResolver = (
  stableId: string,
  signal: AbortSignal,
) => Promise<DocumentAnnotation | null>;

export type SelectionAction =
  | {
      readonly kind: 'highlight';
      readonly color: string;
      readonly textStyle?: ConvertibleAnnotationType;
    }
  | {
      readonly kind: 'comment';
      readonly color: string;
      readonly seed: string;
      readonly textStyle?: ConvertibleAnnotationType;
    };

export interface AnnotationInteraction {
  readonly selectionStyles?: readonly ConvertibleAnnotationType[];
  /** An unfinished gesture or native edit that hasn't reached the mutation ledger. */
  readonly hasUncommittedInteraction?: boolean;
  waitForInteraction?(signal: AbortSignal): Promise<void>;
  abortInteraction?(message: string): Promise<void>;
  suspendInteractions?(): Promise<void>;
  commitNativeTextEdit?(): void;
  resumeInteractions?(): void;
  onColor(listener: (color: string) => void): () => void;
  onAnnotationFocus(listener: (focus: AnnotationFocus | null) => void): () => void;
  onSelection(listener: (selection: TextSelection | null) => void): () => void;
  onMode(listener: (mode: AnnotationLogicalMode) => void): () => void;
  commitSelection(
    token: string,
    action: SelectionAction,
    signal?: AbortSignal,
  ): Promise<DocumentAnnotation | 'dismissed'>;
  canDeleteWithoutActivation?(stableId: string): boolean;
  deleteAnnotations(annotations: readonly DocumentAnnotation[]): boolean;
  focusAnnotation(
    stableId: string,
    source: AnnotationActivationSource,
  ): Promise<AnnotationActivationResult>;
  requestNativeTextEdit?(stableId: string): Promise<boolean> | null;
  onNativeTextEdit?(listener: () => boolean): () => void;
  selectAnnotation?(stableId: string): boolean;
  clearAnnotationSelection?(): void;
  retainSelection?(token: string): boolean;
  releaseSelection?(token: string): boolean;
  resolveAnnotationAnchor?(stableId: string): DOMRect | null;
  resolveSelectionAnchor?(token: string): DOMRect | null;
  setQuickHighlight(state: { readonly enabled: boolean; readonly color: string }): Promise<void>;
  updateAnnotations(update: AnnotationUpdate): boolean;
}

export type AnnotationTool = MarkupTool | 'select' | 'highlight' | 'ink' | 'freetext';

export interface AnnotationEditor {
  readonly supportedTools?: ReadonlyArray<Exclude<AnnotationTool, 'select'>>;
  setMarkupColor?(color: string): void;
  setPenStyle?(thickness: number, opacity: number): Promise<void>;
  setInkEraser?(active: boolean): void;
  readonly erasingInk?: boolean;
  setTool(tool: AnnotationTool): Promise<void>;
  setParameter(
    parameter: 'highlight-color' | 'ink-color' | 'freetext-color',
    color: string,
  ): Promise<void>;
  setAnnotationProjection(annotations: readonly ProjectedAnnotation[]): void;
  setAnnotationResolver(resolver: AnnotationResolver | null): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
}
