import { Notice, type TFile } from 'obsidian';
import { StaleAnnotationCacheReadError, type AnnotationCache } from '../annotation-cache.js';
import { decodeAnnotationComment } from '../annotation-tokens.js';
import { AutosaveScheduler, type SaveReason } from '../autosave-scheduler.js';
import type {
  AnnotationEditor,
  AnnotationInteraction,
  AnnotationLogicalMode,
  AnnotationTool,
  ProjectedAnnotation,
  TextSelection,
} from '../document-core/annotation-interaction.js';
import {
  isMarkupTool,
  type AnnotationExportRecord,
  type DocumentAnnotation,
} from '../document-core/annotations.js';
import type { DocumentAdapterRegistry } from '../document-core/document-adapter.js';
import type {
  AnnotationDragTarget,
  DocumentLocation,
  DocumentSession,
  DocumentViewport,
  PdfPageRect,
  SearchHit,
  ViewportEvent,
} from '../document-core/document.js';
import { DocumentCancelledError, DocumentOpenError } from '../document-core/errors.js';
import type { Passage } from '../document-core/passage.js';
import {
  DEFAULT_READER_LAYOUT,
  DEFAULT_TEXT_PREFERENCES,
  adjacentPage,
  isReaderLayout,
  isReadingProfileId,
  type ReaderLayout,
  type ReaderScale,
  type ReadingPreferences,
  type ReadingProfileId,
  type TextPreferences,
} from '../document-core/reading.js';
import {
  ReadingPositionDeferredError,
  SaveConflictError,
  hasRecoveryPreimage,
  isNativeRecoverySource,
  isNativeSaveRecoveryFailure,
  tokensEqual,
  type BaseToken,
  type DocumentSaveCoordinator,
  type NativeDocumentSaveRequest,
  type NativeEditableSaveSession,
  type NativeSaveRecoveryFailure,
  type VerifiedReloadListener,
  type VerifiedReloadSource,
} from '../document-core/save-coordinator.js';
import type { OcrContext } from '../ocr/ocr-job.js';
import {
  beginReaderTimedOperation,
  incrementReaderCounter,
  markReaderPerformance,
  markReaderPerformanceOnce,
  readerPerformanceSnapshot,
  recordSuccessfulAnnotationSave,
} from '../reader-performance.js';
import {
  ANNOTATION_TOOLS,
  DEFAULT_PALETTE,
  DEFAULT_TOOLS,
  isShape,
  type AnnotationPaletteEntry,
} from '../settings.js';
import type {
  AnnotationEditorCreation,
  AnnotationEditorUpdate,
} from './annotation-editor-popover.js';
import {
  AnnotationInteractionController,
  type AnnotationInteractionControllerOptions,
} from './annotation-interaction-controller.js';
import {
  AnnotationProjection,
  isProvisionalRow,
  projectionRowForIdentity,
  withoutViewportObservationIdentities,
  type AnnotationProjectionRow,
  type AnnotationProjectionViewportEvent,
  type AnnotationProjectionViewportObservation,
} from './annotation-projection.js';
import type { AnnotationToolbarIntent } from './annotation-toolbar.js';
import {
  applyAnnotationTransfer,
  isTransferableAnnotation,
  resolveAnnotationHref,
  type AnnotationHrefReference,
  type AnnotationTransferService,
  type AreaRenderer,
} from './annotation-transfer.js';
import {
  annotationLocation,
  annotationResolutionError,
  type AnnotationPanelActivation,
} from './annotations-panel.js';
import { revealDocumentHit } from './document-search.js';
import {
  canWriteAnnotations,
  hasAnnotationListing,
  readerFeatures,
  type AnnotationListingSession,
  type ReaderFeatures,
} from './reader-features.js';
import { ReaderShell, type ReaderShellIntent } from './reader-shell.js';
import { ReadingPositionTimer } from './reading-position-timer.js';
import {
  DEFAULT_CUSTOM_PROFILE,
  ReadingProfileService,
  type ObsidianTheme,
} from './reading-profiles.js';
import type { MergeAvailability, SaveConflictAction } from './save-conflict-modal.js';
import { SaveFailureNoticeBoundary } from './save-failure-boundary.js';
import type { TranslationService } from './selection-translation.js';
import type { ReaderSidebarCallbacks, ReaderSidebarTab } from './sidebar.js';

export interface ReaderLink extends AnnotationHrefReference {
  readonly hybridSearchSnippet?: string;
  readonly hybridSearchSection?: number;
  readonly hybridSearchPassage?: Passage;
  readonly hybridSearchPath?: string;
}

export type ShellFactory = (
  host: HTMLElement,
  onIntent: (intent: ReaderShellIntent) => void,
  options: { readonly sourcePath: string },
) => ReaderShell;

export interface ReaderProfileState extends ReadingPreferences {
  updateReflow?(pref: TextPreferences): Promise<void>;
  ensureLoaded?(): Promise<void>;
  readonly annotations?: {
    readonly tools?: readonly WritableAnnotationTool[];
    readonly palette: readonly AnnotationPaletteEntry[];
  };
  readonly reading: { readonly custom: typeof DEFAULT_CUSTOM_PROFILE };
  updateImageInversion?(enabled: boolean): Promise<void>;
  updateLayout(layout: ReaderLayout): void | Promise<void>;
  updateProfile(profile: ReadingProfileId): void | Promise<void>;
}

export interface AnnotationSaveLifecycleSnapshot {
  readonly activeSerializations: number;
  readonly activeWrites: number;
  readonly committedRevision: number;
  readonly failures: number;
  readonly inFlight: boolean;
  readonly isDirty: boolean;
  readonly newestGeneration: number;
  readonly paused: boolean;
  readonly pendingRevision: number;
  readonly recoveries: number;
  readonly savedGeneration: number;
  readonly saves: number;
}

/** Narrow test-only fault contract for annotation cache/extraction acceptance scenarios. */
export interface AnnotationLoadTestFault {
  readonly cacheRead?: 'fail';
  readonly extractionDelayMs?: number;
  readonly extractionFailure?: boolean;
}

/** Read-only test telemetry for deterministic annotation-load fault acceptance scenarios. */
export interface AnnotationLoadTestSnapshot {
  readonly cacheReadFaults: number;
  readonly extractionFaults: number;
  readonly loadsFailed: number;
  readonly loadsSettled: number;
  readonly loadsStarted: number;
}

interface MutableAnnotationLoadTestSnapshot {
  cacheReadFaults: number;
  extractionFaults: number;
  loadsFailed: number;
  loadsSettled: number;
  loadsStarted: number;
}

function emptyAnnotationLoadTestSnapshot(): MutableAnnotationLoadTestSnapshot {
  return {
    cacheReadFaults: 0,
    extractionFaults: 0,
    loadsFailed: 0,
    loadsSettled: 0,
    loadsStarted: 0,
  };
}

const DEFAULT_PROFILE_STATE: ReaderProfileState = {
  reading: { custom: DEFAULT_CUSTOM_PROFILE },
  profile: 'default',
  layout: DEFAULT_READER_LAYOUT,
  invertImages: 'auto',
  updateLayout: () => undefined,
  updateProfile: () => undefined,
};

interface ReaderControllerServices {
  readonly openOcr?: (context: OcrContext) => void;
  readonly translation?: TranslationService;
  readonly editPreferences?: (
    section: 'tools' | 'palette' | 'custom' | 'annotationFormat' | 'translation',
    available: readonly WritableAnnotationTool[],
  ) => Promise<boolean>;
  readonly annotationCache?: AnnotationCache;
  readonly profileService?: ReadingProfileService;
  readonly saveCoordinator?: Pick<DocumentSaveCoordinator, 'save'> &
    Partial<
      Pick<
        DocumentSaveCoordinator,
        'inspectRecovery' | 'recover' | 'register' | 'whenIdle' | 'hasBusyPeer'
      >
    >;
  readonly resolveSaveConflict?: (
    path: string,
    rebase?: MergeAvailability,
  ) => Promise<SaveConflictAction>;
  readonly saveTextCopy?: (path: string, bytes: Uint8Array) => Promise<void>;
  readonly offerTextCopy?: (host: HTMLElement, path: string, bytes: Uint8Array) => Promise<void>;
  readonly offerRecoveryCopy?: (
    host: HTMLElement,
    path: string,
    source: Uint8Array,
    token: BaseToken,
  ) => void;
  readonly confirmSaveRecovery?: (path: string, current: BaseToken) => Promise<boolean>;
  readonly saveFailureBoundary?: SaveFailureNoticeBoundary;
  readonly annotationTransfer?: Pick<
    AnnotationTransferService,
    | 'build'
    | 'copyAnnotation'
    | 'copyAnnotationQuote'
    | 'copyAnnotationLink'
    | 'insertAnnotationIntoActiveMarkdown'
  > &
    Partial<Pick<AnnotationTransferService, 'transferAreaImage' | 'deferDrop'>>;
  readonly annotationExporter?: {
    run(
      source: TFile,
      records: readonly AnnotationExportRecord[],
      renderArea?: AreaRenderer,
    ): Promise<TFile | null>;
  };
}

interface NativeEditableSessionFactory extends DocumentSession {
  createNativeEditableSession(
    onRevision: (revision: number) => void,
  ): NativeEditableSaveSession | null;
}

interface NativeRevisionWrite {
  readonly native: NativeEditableSaveSession;
  readonly reason: SaveReason;
  readonly revision: number;
  readonly session: DocumentSession;
}

interface AnnotationSelectionProjectionViewport extends DocumentViewport {
  projectSelectionRects(selection: TextSelection): readonly PdfPageRect[];
}

interface AnnotationToolRequest {
  readonly erase: boolean;
  readonly color: string | null;
  readonly editor: AnnotationEditor;
  readonly previous: AnnotationTool;
  readonly revision: number;
  readonly shell: ReaderShell;
  readonly tool: AnnotationTool;
  readonly viewport: DocumentViewport;
}

interface AnnotationSelectionRetryRequest {
  readonly nativeId: string;
}

interface NavigationOptions {
  readonly passive?: boolean;
  readonly annotationSelectionRetry?: AnnotationSelectionRetryRequest;
  readonly onArrive?: () => void;
  readonly onFailure?: () => void;
  readonly retainAnnotationActivation?: boolean;
}

interface NavigationFailureContext {
  readonly cause: unknown;
  readonly onFailure: (() => void) | undefined;
  readonly revision: number;
  readonly shell: ReaderShell;
  readonly target: number;
  readonly viewport: DocumentViewport;
}

interface PendingAnnotationSelectionRetry {
  attempts: number;
  readonly nativeId: string;
  readonly pageIndex: number;
  readonly shell: ReaderShell;
  timeoutId: number;
  readonly viewport: DocumentViewport;
}

type ContextViewportEvent = Extract<
  ViewportEvent,
  {
    readonly type:
      'annotation-layer-rendered' | 'annotation-select' | 'geometry-change' | 'reading-position';
  }
>;

type WritableAnnotationTool = Exclude<AnnotationTool, 'select'>;

const ANNOTATION_SELECTION_RETRY_LIMIT = 3;
const ANNOTATION_SELECTION_RETRY_TIMEOUT_MS = 2_000;

interface ReaderResumeState {
  readonly editing: boolean | undefined;
  readonly readingMode: boolean;
  readonly location: DocumentLocation;
  readonly scale: ReaderScale;
  readonly tab: ReaderSidebarTab | undefined;
  readonly query: string;
  readonly focused: boolean;
}

interface FileChange {
  readonly path: string;
  readonly token: BaseToken | undefined;
  readonly inactive: boolean;
  readonly movement: number;
  readonly overlapping: boolean;
  verified?: BaseToken;
}

function metadataMatches(file: TFile, token: BaseToken | undefined): token is BaseToken {
  return token?.mtime === file.stat.mtime && token.byteSize === file.stat.size;
}

function verifyPeerCandidate(file: TFile, candidate: DocumentSession, token: BaseToken): void {
  if (!metadataMatches(file, token) || candidate.descriptor.fingerprint !== token.sha256)
    throw new Error('The book changed again before this view could reload it.');
}

interface CleanPeerReloadContext {
  readonly file: TFile;
  readonly host: HTMLElement;
  readonly inactive: boolean;
  readonly lifecycleGeneration: number;
  readonly native: NativeEditableSaveSession;
  readonly scheduler: AutosaveScheduler;
  readonly session: DocumentSession;
  readonly token: BaseToken;
}

interface OwnVerifiedReloadContext {
  readonly native: NativeEditableSaveSession;
  readonly revision: number;
  readonly session: DocumentSession;
  readonly source: VerifiedReloadSource;
  readonly token: BaseToken;
}

interface VerifiedAnnotationMarker {
  readonly file: TFile;
  readonly projectionRevision: number;
  readonly revision: number;
  readonly session: DocumentSession & AnnotationListingSession;
  readonly shell: ReaderShell;
  readonly source: VerifiedReloadSource;
  readonly token: BaseToken;
}

interface VerifiedAnnotationRefresh {
  readonly abort: AbortController;
  readonly marker: VerifiedAnnotationMarker;
}

type AnnotationExportPreparationStage = 'save' | 'annotation-load' | 'verified-refresh';

class AnnotationExportPreparationError extends Error {
  constructor(
    readonly path: string,
    readonly stage: AnnotationExportPreparationStage,
    readonly cause: unknown,
  ) {
    super(`Could not prepare PDF annotations for export during ${stage}.`);
    this.name = 'AnnotationExportPreparationError';
  }
}

class SaveDiscardedError extends SaveConflictError {
  constructor(conflict: SaveConflictError) {
    super(conflict.path, conflict.expected, conflict.actual);
  }
}

class AutomaticSaveDeferredError extends Error {
  constructor() {
    super('Automatic PDF annotation saving yielded to an open annotation editor.');
    this.name = 'AutomaticSaveDeferredError';
  }
}

function supportsNativeSave(session: DocumentSession): boolean {
  return (
    canWriteAnnotations(session) ||
    session.capabilities.has('position-write') ||
    session.capabilities.has('text-write')
  );
}

function failedDuringPreRead(cause: unknown): boolean {
  return isNativeSaveRecoveryFailure(cause) && 'stage' in cause && cause.stage === 'pre-read';
}

function needsPositionRecovery(cause: unknown): boolean {
  if (!isNativeSaveRecoveryFailure(cause) || cause.restored) return false;
  return !('stage' in cause && (cause.stage === 'pre-read' || cause.stage === 'pre-write'));
}

// All views share the vault's TFile. Track only a token, so a hidden tab's
// older timer cannot overwrite newer movement or keep a closed view alive.
const lastReadingView = new WeakMap<TFile, symbol>();
const READING_POSITION_IDLE_MS = 30_000;

export class ReaderController {
  private queue: Promise<void> = Promise.resolve();
  private activeOpen: AbortController | null = null;
  private lifecycleRequestGeneration = 0;
  private session: DocumentSession | null = null;
  private viewport: DocumentViewport | null = null;
  private shell: ReaderShell | null = null;
  private unsubscribeViewport: (() => void) | null = null;
  private currentPageIndex = 0;
  private readingPosition: DocumentLocation = { pageIndex: 0 };
  private navigationPageIndex = 0;
  private pendingNavigationPageIndex: number | null = null;
  private navigationRequestRevision = 0;
  private activeNavigation: number | null = null;
  private linkRequest = 0;
  private currentProfile: ReadingProfileId = 'default';
  private textScale = 1;
  private currentLayout: ReaderLayout = DEFAULT_READER_LAYOUT;
  private outlineLoadedFor: DocumentSession | null = null;
  private outlineLoadingFor: DocumentSession | null = null;
  private currentSearchQuery = '';
  private annotationAbort: AbortController | null = null;
  private annotationIntentFor: DocumentSession | null = null;
  private annotationProjectionRevision = 0;
  private readonly annotationProjection = new AnnotationProjection();
  private readonly activationDescriptors = new WeakMap<
    AnnotationProjectionRow,
    ProjectedAnnotation
  >();
  private annotationProjectionFrame: number | null = null;
  private annotationProjectionFrameWindow: Window | null = null;
  private annotationProjectionEvents: AnnotationProjectionViewportObservation[] = [];
  private annotationLiveRevision = 0;
  private annotationsLoadedFor: DocumentSession | null = null;
  private annotationsLoadingFor: DocumentSession | null = null;
  private annotationListing: Promise<void> | null = null;
  private currentAnnotations: readonly DocumentAnnotation[] = [];
  private verifiedAnnotationAbort: AbortController | null = null;
  private verifiedAnnotationFailureCause: unknown = null;
  private verifiedAnnotationFailedMarker: VerifiedAnnotationMarker | null = null;
  private verifiedAnnotationInvalidation: Promise<void> | null = null;
  private verifiedAnnotationInvalidationFor: DocumentSession | null = null;
  private verifiedAnnotationMarker: VerifiedAnnotationMarker | null = null;
  private verifiedAnnotationRefresh: Promise<void> | null = null;
  private verifiedAnnotationRefreshFor: DocumentSession | null = null;
  private readonly annotationCache: AnnotationCache | null;
  private readonly profileService: ReadingProfileService;
  private readonly saveCoordinator: ReaderControllerServices['saveCoordinator'];
  private readonly saveFailureBoundary: SaveFailureNoticeBoundary;
  private readonly readingView = Symbol('reading-view');
  private observedAnchor: DocumentLocation | null = null;
  private movement = 0;
  private reloadingPositionFor: TFile | null = null;
  private positionCheckpointPending = false;
  private cancelPositionTimer: (() => void) | null = null;
  private positionTimer: ReadingPositionTimer | null = null;
  private nativeSaveSession: NativeEditableSaveSession | null = null;
  private autosave: AutosaveScheduler | null = null;
  private ocrAbort?: AbortController;
  private positionPausedForOcr: AbortSignal | null = null;
  private saveAbort: AbortController | null = null;
  private recoveryAbort: AbortController | null = null;
  private unregisterSaveBroadcast: (() => void) | null = null;
  private unregisterAnnotationEditorClose: (() => void) | null = null;
  private lastAutosaveFailureKey: string | null = null;
  private lastAnnotationFailureKey: string | null = null;
  private lastAnnotationExportPreparationFailureKey: string | null = null;
  private annotationToolRequestRevision = 0;
  private annotationInteractionController: AnnotationInteractionController | null = null;
  private readonly deletingRows = new Set<string>();
  private deletionQueue: Promise<void> = Promise.resolve();
  private lastDeleteFailed = false;
  private annotationActivationAbort: AbortController | null = null;
  private pendingAnnotationSelectionRetry: PendingAnnotationSelectionRetry | null = null;
  private selectedAnnotationNativeId: string | null = null;
  private currentAnnotationTool: AnnotationTool = 'select';
  private annotationToolColors = annotationToolColorDefaults(
    DEFAULT_PALETTE[0]?.color ?? '#ffd400',
  );
  private readonly saveFailureOwner = {};
  private currentFile: TFile | null = null;
  private readingActive = true;
  private fileChange: FileChange | null = null;
  private refreshAfterEditor = false;
  private refreshWait: AbortController | null = null;
  private currentHost: HTMLElement | null = null;
  private lifecycleFlushActive = false;
  private manualSaveOverrideDepth = 0;
  private editorCheckpointRevision: number | null = null;
  private readonly automaticSaveWakeListeners = new Set<() => void>();
  private annotationLoadTestFault: AnnotationLoadTestFault | null = null;
  private annotationLoadTestSnapshotState: MutableAnnotationLoadTestSnapshot =
    emptyAnnotationLoadTestSnapshot();

  constructor(
    private readonly registry: DocumentAdapterRegistry,
    private readonly createShell: ShellFactory = (host, onIntent) =>
      new ReaderShell(host, onIntent),
    private readonly profileState: ReaderProfileState = DEFAULT_PROFILE_STATE,
    private readonly services: ReaderControllerServices = {},
  ) {
    this.annotationCache = services.annotationCache ?? null;
    this.profileService = services.profileService ?? new ReadingProfileService();
    this.saveCoordinator = services.saveCoordinator;
    this.saveFailureBoundary = services.saveFailureBoundary ?? new SaveFailureNoticeBoundary();
  }

  open(file: TFile, host: HTMLElement): Promise<void> {
    markReaderPerformanceOnce('first-reader-intent');
    markReaderPerformance('reader-intent');
    return this.requestOpen(file, host, false);
  }

  private requestOpen(file: TFile, host: HTMLElement, discardCurrent: boolean): Promise<void> {
    this.fileChange = null;
    this.cancelOcr();
    this.clearTranslation();
    this.lifecycleRequestGeneration += 1;
    this.activeOpen?.abort();
    const abortController = new AbortController();
    this.activeOpen = abortController;
    return this.enqueue(() => this.openOnce(file, host, abortController, discardCurrent));
  }

  async close(): Promise<void> {
    this.fileChange = null;
    this.cancelOcr();
    this.clearTranslation();
    // Capture a pending scroll while the host can still be measured.
    const ownsPosition = this.ownsReadingPosition();
    if (ownsPosition) this.cancelPositionTimer?.();
    const peer = this.reloadingPositionFor ?? (ownsPosition ? this.busyPositionPeer() : null);
    if (peer !== null) {
      // The writer can be waiting for our reload. Keep the lifecycle queue
      // available until the new PDF is mounted and safe to write against.
      const generation = this.lifecycleRequestGeneration;
      this.positionCheckpointPending = true;
      await this.saveCoordinator?.whenIdle?.(peer.path);
      if (generation !== this.lifecycleRequestGeneration) return;
    }
    this.lifecycleRequestGeneration += 1;
    this.activeOpen?.abort();
    this.activeOpen = null;
    await this.enqueue(async () => {
      try {
        await this.releaseCurrent();
      } catch (cause) {
        await this.recoverClosingText(cause);
      }
    });
  }

  private async recoverClosingText(cause: unknown): Promise<void> {
    const host = this.currentHost;
    const native = this.nativeSaveSession;
    const path = this.session?.descriptor.path;
    const offer = this.services.offerTextCopy;
    if (
      !this.editsText() ||
      host === null ||
      native === null ||
      path === undefined ||
      offer === undefined
    )
      throw cause;
    const wasInert = host.inert;
    host.inert = true;
    try {
      // Blur can deliver a final IME transaction while the copy is in flight.
      this.flushText();
      let revision: number;
      do {
        revision = native.pendingRevision;
        const bytes = native.recoveryBytes;
        if (bytes === undefined) throw cause;
        await offer(host, path, bytes);
        this.flushText();
      } while (revision !== native.pendingRevision);
      await this.releaseCurrent(true);
    } finally {
      host.inert = wasInert;
    }
  }

  annotationSaveLifecycleSnapshot(): AnnotationSaveLifecycleSnapshot | null {
    const native = this.nativeSaveSession;
    const scheduler = this.autosave;
    if (native === null || scheduler === null) return null;
    const autosave = scheduler.lifecycleSnapshot();
    const performance = readerPerformanceSnapshot();
    return {
      activeSerializations: performance.activeAnnotationOperations.serializations,
      activeWrites: performance.activeAnnotationOperations.writes,
      committedRevision: native.committedRevision ?? Number.NaN,
      failures: performance.counters.annotationSaveFailures,
      inFlight: autosave.inFlight,
      isDirty: native.isDirty,
      newestGeneration: autosave.newestGeneration,
      paused: autosave.paused,
      pendingRevision: native.pendingRevision,
      recoveries: performance.counters.annotationSaveRecoveries,
      savedGeneration: autosave.savedGeneration,
      saves: performance.counters.annotationSaves,
    };
  }

  supportsTab(tab: ReaderSidebarTab): boolean {
    return this.session !== null && this.shell?.features.tabs.includes(tab) === true;
  }

  #translationActive = true;

  private clearTranslation(): void {
    this.shell?.translation.clear();
  }

  setTranslationActive(active: boolean): void {
    this.#translationActive = active;
    this.shell?.translation.setActive(active);
  }

  setReadingMode(enabled: boolean): void {
    this.shell?.setReadingMode(enabled);
  }

  showOutline(): void {
    this.openSidebar('outline');
  }

  searchDocument(): void {
    this.openSidebar('search');
  }

  private syncReadingPreference(
    field: keyof ReadingPreferences | 'translation',
    viewport: DocumentViewport,
    shell: ReaderShell,
  ): void {
    if (field === 'translation') {
      shell.translation.refresh();
      return;
    }
    if (field === 'layout' || field === 'reflow') {
      this.syncLayout(field, shell.features);
      return;
    }
    if (!shell.features.appearance) return;
    if (field === 'profile' && this.profileState.profile !== this.currentProfile)
      this.setProfile(this.profileState.profile, false);
    if (field === 'invertImages') {
      this.applyImageInversion(viewport);
      shell.toolbar.imagesInverted = viewport.imagesInverted;
    }
  }

  private syncLayout(field: 'layout' | 'reflow', features: ReaderFeatures): void {
    if (!features.layout || (field === 'reflow') !== (features.reflow === true)) return;
    const text = this.profileState.reflow ?? DEFAULT_TEXT_PREFERENCES;
    const layout = field === 'reflow' ? text.layout : this.profileState.layout;
    if (
      layout.pages !== this.currentLayout.pages ||
      layout.scrolling !== this.currentLayout.scrolling
    )
      this.setLayout(layout, false);
    if (field === 'reflow' && text.scale !== this.textScale) {
      this.textScale = text.scale;
      this.setScale(text.scale);
    }
  }
  private applyImageInversion(viewport: DocumentViewport): void {
    const saved = this.profileState.invertImages;
    if (viewport.imagesInverted === undefined) return;
    if (saved === 'auto') viewport.resetImageInversion?.();
    else viewport.imagesInverted = saved;
  }

  refreshReadingSettings(field?: keyof ReadingPreferences | 'translation'): void {
    const viewport = this.viewport;
    const shell = this.shell;
    const session = this.session;
    if (viewport === null || shell === null || session === null) return;
    try {
      if (field !== undefined) {
        this.syncReadingPreference(field, viewport, shell);
        return;
      }
      if (shell.features.appearance && this.currentProfile === 'custom')
        this.applyReadingColors(viewport, shell);
      this.configurePreferences(shell);
      shell.toolbar.setProfile(this.currentProfile);
      if (shell.features.annotationTools) this.refreshAnnotationToolbar(session, viewport, shell);
      shell.sidebar?.updateColorLabels(annotationColorLabels(this.annotationPalette()));
    } catch (cause) {
      console.error('[abyss-documents] Failed to refresh PDF reading settings', {
        profile: this.currentProfile,
        cause,
      });
    }
  }

  private flushText(): void {
    this.viewport?.textEditor?.flush();
  }

  private composingText(): boolean {
    return this.viewport?.textEditor?.composing === true;
  }

  private textEditing(): boolean | undefined {
    return this.viewport?.textEditor?.editing;
  }

  editsText(): boolean {
    return this.shell?.features.textEdit === true;
  }

  savesPositionOnly(): boolean {
    return (
      this.session?.capabilities.has('position-write') === true &&
      !this.session.capabilities.has('annotation-write')
    );
  }

  canSaveDocument(): boolean {
    return (
      this.session !== null &&
      this.session.annotationCapabilities?.readOnlyReason == null &&
      supportsNativeSave(this.session) &&
      this.nativeSaveSession !== null
    );
  }

  private commitTextEdit(): void {
    if (this.shell?.features.writable === true)
      annotationInteractionOf(this.viewport)?.commitNativeTextEdit?.();
  }

  async saveDocument(includePosition = true, source?: 'view'): Promise<void> {
    if (!this.canSaveDocument()) return;
    this.flushText();
    if (this.deletingRows.size > 0) await this.deletionQueue;
    this.manualSaveOverrideDepth += 1;
    this.wakeDeferredAutomaticSave();
    try {
      this.commitTextEdit();
      if ((await this.shell?.flushAnnotationEditor()) === false)
        throw new DOMException(
          'The annotation editor still has changes that could not be persisted.',
          'InvalidStateError',
        );
      if (includePosition) {
        this.positionTimer?.retryFailedMotion();
        this.queueReadingPosition();
      }
      await this.flushManualSave(source);
    } finally {
      this.manualSaveOverrideDepth -= 1;
    }
  }

  private async flushManualSave(source?: 'view'): Promise<void> {
    const scheduler = this.autosave;
    if (scheduler === null) return;
    const write = this.editsText() && scheduler.isPaused ? scheduler.retry() : scheduler.flush();
    // The scheduler reports failed writes. Programmatic callers still need the rejection.
    if (source === 'view') await write.catch(() => undefined);
    else await write;
  }

  setAnnotationLoadTestFault(fault: AnnotationLoadTestFault | null): void {
    this.annotationLoadTestSnapshotState = emptyAnnotationLoadTestSnapshot();
    if (fault === null) {
      this.annotationLoadTestFault = null;
      return;
    }
    const delay = fault.extractionDelayMs ?? 0;
    if (!Number.isFinite(delay) || delay < 0 || delay > 5_000)
      throw new RangeError('Annotation extraction test delay must be between 0 and 5000 ms.');
    this.annotationLoadTestFault = Object.freeze({
      ...(fault.cacheRead === undefined ? {} : { cacheRead: fault.cacheRead }),
      ...(delay === 0 ? {} : { extractionDelayMs: delay }),
      ...(fault.extractionFailure === true ? { extractionFailure: true } : {}),
    });
  }

  annotationLoadTestSnapshot(): AnnotationLoadTestSnapshot {
    return { ...this.annotationLoadTestSnapshotState };
  }

  private followReaderLink(reference: ReaderLink, session: DocumentSession): boolean {
    const passage = reference.hybridSearchPassage;
    if (passage !== undefined && reference.page === undefined) {
      this.navigateSearchResult({
        id: 'passage',
        matchIndex: 0,
        preview: passage.exact,
        previewMatches: [],
        passage,
      });
      return true;
    }
    if (reference.hybridSearchSection !== undefined) {
      const location = session.sectionLocation?.(reference.hybridSearchSection);
      if (location === undefined) return false;
      this.navigateToLocation(location);
    } else if (reference.page !== undefined)
      this.navigateTo(reference.page - 1, reference.hybridSearchSnippet ?? passage?.exact, passage);
    return true;
  }

  async resolveAnnotationLink(reference: ReaderLink): Promise<boolean> {
    const shell = this.shell;
    const session = this.session;
    if (shell === null || session === null) return false;
    if (reference.id === undefined) return this.followReaderLink(reference, session);
    if (!shell.features.tabs.includes('annotations') || !hasAnnotationListing(session))
      return false;
    const link = ++this.linkRequest;
    const annotations = await this.ensureAnnotationsLoaded(session, shell);
    if (this.session !== session || this.shell !== shell || this.linkRequest !== link) return false;
    return this.followAnnotationLink(reference, annotations, session, shell);
  }

  private followAnnotationLink(
    reference: AnnotationHrefReference,
    annotations: readonly DocumentAnnotation[],
    session: DocumentSession,
    shell: ReaderShell,
  ): boolean {
    const resolution = resolveAnnotationHref(reference, annotations);
    if (resolution.status !== 'resolved') {
      this.selectedAnnotationNativeId = null;
      shell.sidebar?.annotationsPanel?.clearSelection();
      if (reference.page !== undefined) this.navigateToLocation({ pageIndex: reference.page - 1 });
      this.reportAnnotationResolutionFailure(shell, session, reference, resolution);
      return false;
    }
    const id = annotationIdentity(resolution.annotation);
    const location = annotationLocation(resolution.annotation);
    if (location === null) return false;
    shell.sidebar?.annotationsPanel?.selectAnnotation(id, false);
    this.selectAndNavigateToAnnotation(id, location);
    return true;
  }

  private selectAndNavigateToAnnotation(nativeId: string, location: DocumentLocation): void {
    this.selectedAnnotationNativeId = nativeId;
    const selected =
      this.annotationInteractionController?.selectAnnotation(nativeId) ??
      this.viewport?.indicateAnnotation?.(nativeId) ??
      false;
    this.navigateToLocation(location, selected ? {} : { annotationSelectionRetry: { nativeId } });
  }

  private reportAnnotationResolutionFailure(
    shell: ReaderShell,
    session: DocumentSession,
    reference: AnnotationHrefReference,
    resolution: Exclude<ReturnType<typeof resolveAnnotationHref>, { readonly status: 'resolved' }>,
  ): void {
    const sidebar = shell.sidebar;
    if (sidebar?.isOpen === true && sidebar.activeTab === 'annotations')
      sidebar.annotationsPanel?.setResolutionError(resolution.status, session.descriptor.path);
    else new Notice(annotationResolutionError(resolution.status, session.descriptor.path));
    const candidates =
      resolution.status === 'ambiguous' ? resolution.candidates.map(annotationIdentity) : undefined;
    console.error('[abyss-documents] Could not resolve PDF annotation link', {
      path: session.descriptor.path,
      reference,
      status: resolution.status,
      ...(candidates === undefined ? {} : { candidates }),
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async openOnce(
    file: TFile,
    host: HTMLElement,
    abortController: AbortController,
    discardCurrent: boolean,
  ): Promise<void> {
    try {
      await this.releaseCurrent(discardCurrent);
      this.throwIfCancelled(file, abortController.signal);
      if (this.profileState.ensureLoaded !== undefined) {
        await this.profileState.ensureLoaded();
        this.throwIfCancelled(file, abortController.signal);
      }
      await this.mountCurrent(file, host, abortController.signal);
      const position = this.session?.initialReadingPosition;
      if (!discardCurrent && position != null) this.viewport?.restoreReadingAnchor?.(position);
    } finally {
      if (this.activeOpen === abortController) this.activeOpen = null;
    }
  }

  private async mountCurrent(
    file: TFile,
    host: HTMLElement,
    signal: AbortSignal,
    prepared?: DocumentSession,
  ): Promise<void> {
    const shell = this.createShell(
      host,
      (intent) => {
        this.handleToolbarIntent(intent);
      },
      { sourcePath: file.path },
    );
    this.shell = shell;
    shell.root.setAttribute('aria-busy', 'true');
    let session: DocumentSession | null = null;
    let viewport: DocumentViewport | null = null;
    let unsubscribeViewport: (() => void) | null = null;
    try {
      session = prepared ?? (await this.registry.open(file, signal));
      this.throwIfCancelled(file, signal);
      viewport = await session.createViewport();
      this.throwIfCancelled(file, signal);
      await viewport.mount(shell.documentHost, signal);
      this.throwIfCancelled(file, signal);
      unsubscribeViewport = this.activate(session, viewport, shell);
      shell.root.removeAttribute('aria-busy');
      this.currentFile = file;
      this.currentHost = host;
      delete host.dataset['saveConflict'];
      this.saveFailureBoundary.clear(this.saveFailureOwner, file.path);
    } catch (cause) {
      const cleanupFailure = await this.cleanupFailedMount(
        shell,
        session,
        viewport,
        unsubscribeViewport,
      );
      this.reportPartialCleanupFailure(file.path, cleanupFailure);
      this.throwOpenFailure(file, signal, cause);
    }
  }

  private async cleanupFailedMount(
    shell: ReaderShell,
    session: DocumentSession | null,
    viewport: DocumentViewport | null,
    unsubscribeViewport: (() => void) | null,
  ): Promise<Error | undefined> {
    const annotationInteraction = this.annotationInteractionController;
    if (this.session === session) {
      this.session = null;
      this.viewport = null;
      this.shell = null;
      this.unsubscribeViewport = null;
      this.annotationInteractionController = null;
      this.resetReaderState();
      this.releaseSaveLifecycle();
    }
    let failure = this.tryCleanup(() => {
      this.destroyAnnotationInteraction(annotationInteraction);
    });
    failure ??= this.tryCleanup(unsubscribeViewport);
    failure ??= await this.releasePartial(viewport, session);
    try {
      shell.destroy();
    } catch (cause) {
      failure ??= this.asError(cause);
    }
    return failure;
  }

  private activate(
    session: DocumentSession,
    viewport: DocumentViewport,
    shell: ReaderShell,
  ): () => void {
    this.cancelPendingAnnotationSelectionRetry();
    this.selectedAnnotationNativeId = null;
    this.currentPageIndex = 0;
    this.navigationPageIndex = 0;
    this.pendingNavigationPageIndex = null;
    this.navigationRequestRevision += 1;
    this.activeNavigation = null;
    this.currentSearchQuery = '';
    this.resetAnnotationProjectionState();
    const features = readerFeatures(
      session,
      viewport,
      this.services.annotationExporter !== undefined,
    );
    shell.configureSurface(features, viewport.annotationTargets);

    this.configurePreferences(shell);
    this.configureReading(session, viewport, shell, features);
    if (session.readingWarning !== undefined) new Notice(session.readingWarning);
    const unsubscribeViewport = viewport.onEvent((event) => {
      this.handleViewportEvent(viewport, shell, event);
    });
    try {
      shell.onThemeChange((theme) => {
        this.handleThemeChange(viewport, shell, theme);
      });
    } catch (cause) {
      this.reportPartialCleanupFailure(
        session.descriptor.path,
        this.tryCleanup(unsubscribeViewport),
      );
      throw cause;
    }
    this.session = session;
    this.viewport = viewport;
    this.unsubscribeViewport = unsubscribeViewport;
    if (this.services.annotationTransfer !== undefined && hasAnnotationListing(session))
      viewport.setAnnotationDrag?.((target) => this.preparePageDrag(target, session, shell));
    if (features.writable) this.activateAnnotationInteraction(session, viewport, shell);
    this.activateTranslation(viewport, shell);
    if (supportsNativeSave(session)) this.activateNativeSave(session, shell);
    this.initializeTextEditor(viewport, shell);
    this.observeEditorClose(session, shell);
    return unsubscribeViewport;
  }

  private initializeTextEditor(viewport: DocumentViewport, shell: ReaderShell): void {
    if (viewport.textEditor === undefined) return;
    if (!this.editsText() || this.nativeSaveSession === null)
      throw new Error('Text saving is unavailable.');
    shell.root.dataset['textEditor'] = '';
    shell.toolbar.setEditing(viewport.textEditor.editing);
  }

  private activateTranslation(viewport: DocumentViewport, shell: ReaderShell): void {
    const service = this.services.translation;
    if (shell.features.translation !== true || service === undefined) return;
    shell.translation.service = service;
    shell.translation.setActive(this.#translationActive);
    if (this.annotationInteractionController === null && viewport.selectionObserver !== undefined)
      shell.observeReadOnlySelection(viewport.selectionObserver);
  }

  private configurePreferences(shell: ReaderShell): void {
    if (this.services.editPreferences !== undefined)
      shell.toolbar.setPreferences(this.profileState.reading.custom, this.annotationPalette());
  }

  private configureReading(
    session: DocumentSession,
    viewport: DocumentViewport,
    shell: ReaderShell,
    features: ReaderFeatures,
  ): void {
    this.currentProfile = features.appearance ? this.initialProfile() : 'default';
    this.currentLayout = features.layout ? this.initialLayout() : DEFAULT_READER_LAYOUT;
    if (usesBookLayout(features)) {
      const pref = this.profileState.reflow ?? DEFAULT_TEXT_PREFERENCES;
      this.currentLayout = pref.layout;
      this.textScale = pref.scale;
      viewport.setScale?.(pref.scale);
      shell.toolbar.setScale(pref.scale);
    }
    if (features.appearance) {
      this.applyImageInversion(viewport);
      this.applyReadingColors(viewport, shell);
    }
    if (features.layout) viewport.setLayout?.(this.currentLayout);
    shell.toolbar.setPageCount(viewport.pageCount);
    shell.toolbar.setCurrentPage(this.currentPageIndex);
    shell.toolbar.setProfile(this.currentProfile);
    shell.setLayout(this.currentLayout);
    if (features.annotationTools) this.configureAnnotationToolbar(session, viewport, shell);
    shell.root.dataset['readingProfile'] = this.currentProfile;
  }

  private resetAnnotationProjectionState(): void {
    this.cancelAnnotationProjectionBatch();
    this.annotationAbort?.abort();
    this.annotationAbort = null;
    this.verifiedAnnotationAbort?.abort();
    this.verifiedAnnotationAbort = null;
    this.verifiedAnnotationFailureCause = null;
    this.verifiedAnnotationFailedMarker = null;
    this.verifiedAnnotationInvalidation = null;
    this.verifiedAnnotationInvalidationFor = null;
    this.verifiedAnnotationMarker = null;
    this.verifiedAnnotationRefresh = null;
    this.verifiedAnnotationRefreshFor = null;
    this.annotationIntentFor = null;
    this.annotationListing = null;
    this.annotationsLoadedFor = null;
    this.annotationsLoadingFor = null;
    this.currentAnnotations = [];
    this.annotationProjection.reset();
    this.annotationLiveRevision = 0;
    this.lastAnnotationExportPreparationFailureKey = null;
  }

  private activateNativeSave(session: DocumentSession, shell: ReaderShell): void {
    if (this.saveCoordinator === undefined || !isNativeEditableSessionFactory(session)) return;
    let scheduler: AutosaveScheduler | null = null;
    const native = session.createNativeEditableSession((revision) => {
      scheduler?.markDirty(revision);
    });
    if (native === null) return;
    const owner = shell.root.win;
    if (session.readingPositionPolicy !== undefined)
      this.positionTimer = new ReadingPositionTimer(session.readingPositionPolicy, owner);
    scheduler = new AutosaveScheduler(
      async (revision, reason) => this.saveNativeRevision(session, native, revision, reason),
      {
        window: owner,
        onFailure: (cause, _generation, reason) => {
          if (cause instanceof SaveDiscardedError) return;
          if (this.editsText() && this.lifecycleFlushActive) return;
          this.reportSaveFailure(session.descriptor.path, cause, reason);
        },
        shouldDeferAutomaticSave: () => this.deferAutomaticSave() || this.composingText(),
      },
    );
    this.nativeSaveSession = native;
    this.autosave = scheduler;
    this.registerNativeSaveBroadcast(session, native, scheduler);
  }

  private ownsReadingPosition(): boolean {
    const file = this.currentFile;
    const anchor = this.viewport?.readingAnchor ?? this.observedAnchor;
    if (file === null || anchor == null) return false;
    if (this.observedAnchor !== anchor) {
      this.observedAnchor = anchor;
      this.movement += 1;
      this.positionTimer?.moved();
      lastReadingView.set(file, this.readingView);
    }
    return lastReadingView.get(file) === this.readingView;
  }

  private scheduleReadingPosition(shell: ReaderShell, delay?: number): void {
    if (
      this.nativeSaveSession?.queueReadingPosition === undefined ||
      this.lifecycleFlushActive ||
      !this.ownsReadingPosition()
    )
      return;
    const wait =
      delay ?? (this.positionTimer === null ? READING_POSITION_IDLE_MS : this.positionTimer.delay);
    if (wait === null) return;
    this.cancelPositionTimer?.();
    const owner = shell.root.win;
    const timeout = owner.setTimeout(() => {
      this.cancelPositionTimer = null;
      this.checkpointPosition();
    }, wait);
    this.cancelPositionTimer = () => {
      owner.clearTimeout(timeout);
    };
  }

  checkpointReadingPosition(): void {
    const shell = this.shell;
    const scheduler = this.autosave;
    if (scheduler === null || shell?.annotationEditorOpen !== true || this.editsText()) {
      this.checkpointPosition();
      return;
    }
    if (!this.canCheckpointEditor(scheduler)) return;
    this.checkpointEditor(shell, scheduler).catch((cause: unknown) => {
      if (shell === this.shell) this.reportAnnotationFailure('save annotation comment', cause, {});
    });
  }

  private canCheckpointEditor(scheduler: AutosaveScheduler): boolean {
    return (
      !scheduler.isPaused &&
      !this.lifecycleFlushActive &&
      this.positionPausedForOcr === null &&
      !this.automaticSaveBlocked(true)
    );
  }

  private async checkpointEditor(shell: ReaderShell, scheduler: AutosaveScheduler): Promise<void> {
    const current = (): boolean =>
      shell === this.shell && scheduler === this.autosave && this.canCheckpointEditor(scheduler);
    const save = this.saveAbort;
    const interaction = annotationInteractionOf(this.viewport);
    const flushed = await shell.flushAnnotationEditor(async () => {
      // Serialization can temporarily detach the native editor backing the open comment.
      if (
        save === null ||
        interaction?.hasUncommittedInteraction !== true ||
        interaction.waitForInteraction === undefined ||
        !current()
      )
        return false;
      await interaction.waitForInteraction(save.signal);
      return !save.signal.aborted && current();
    });
    if (!flushed || !current()) return;
    this.queueReadingPosition();
    const revision = this.nativeSaveSession?.pendingRevision;
    if (revision === undefined) return;
    this.editorCheckpointRevision = revision;
    this.wakeDeferredAutomaticSave();
    await scheduler.resumeAutomaticSave().catch(() => undefined);
    if (scheduler === this.autosave && this.editorCheckpointRevision === revision)
      this.editorCheckpointRevision = null;
  }

  private checkpointPosition(): void {
    const scheduler = this.autosave;
    if (this.lifecycleFlushActive) return;
    if (this.editsText()) this.flushText();
    if (scheduler === null) {
      // A switch can land between unmount and mount during a peer refresh.
      this.positionCheckpointPending = true;
      return;
    }
    if (this.positionPausedForOcr !== null || this.automaticSaveBlocked()) {
      if (this.shell !== null) this.scheduleReadingPosition(this.shell, READING_POSITION_IDLE_MS);
      return;
    }
    this.queueReadingPosition();
    void scheduler.resumeAutomaticSave().catch(() => undefined);
  }

  private queueReadingPosition(): void {
    if (!this.ownsReadingPosition()) return;
    this.cancelPositionTimer?.();
    this.cancelPositionTimer = null;
    const peer = this.busyPositionPeer();
    if (peer !== null) {
      this.deferPositionCheckpoint(peer);
      return;
    }
    this.positionCheckpointPending = false;
    if (this.positionTimer?.take() === false) return;
    this.nativeSaveSession?.queueReadingPosition?.(this.observedAnchor ?? undefined);
  }

  private busyPositionPeer(): TFile | null {
    // A metadata-only save must never invalidate another tab's pending edits.
    const file = this.currentFile;
    const native = this.nativeSaveSession;
    if (file === null || native === null) return null;
    return this.saveCoordinator?.hasBusyPeer?.(file.path, native) === true ? file : null;
  }

  private deferPositionCheckpoint(file: TFile): void {
    if (this.positionCheckpointPending || this.lifecycleFlushActive) return;
    this.positionCheckpointPending = true;
    const shell = this.shell;
    // Do not block a verified broadcast on its own writer. Retry once after
    // all sibling reloads and the writer's scheduler have settled.
    this.saveCoordinator
      ?.whenIdle?.(file.path)
      .then(() => {
        if (shell !== null && shell === this.shell && this.positionCheckpointPending)
          this.scheduleReadingPosition(shell, 0);
      })
      .catch((cause: unknown) => {
        console.error('[abyss-documents] Failed to resume PDF position save', {
          path: file.path,
          cause,
        });
      });
  }

  private observeEditorClose(session: DocumentSession, shell: ReaderShell): void {
    this.unregisterAnnotationEditorClose?.();
    this.unregisterAnnotationEditorClose = shell.onAnnotationEditorClose(() => {
      this.resumeAfterEditor(session).catch((cause: unknown) => {
        if (this.session === session)
          this.reportAnnotationFailure('resume after closing annotation', cause, {});
      });
    });
  }

  private async resumeAfterEditor(session: DocumentSession): Promise<void> {
    await this.annotationInteractionController?.waitForNativeEditorNeutralization();
    if (this.session !== session) return;
    if (this.refreshAfterEditor && this.currentFile !== null) {
      this.refreshAfterEditor = false;
      await this.refreshChangedFile(this.currentFile);
    }
    if (this.session === session) await this.autosave?.resumeAutomaticSave().catch(() => undefined);
  }

  private activateAnnotationInteraction(
    session: DocumentSession,
    viewport: DocumentViewport,
    shell: ReaderShell,
  ): void {
    const editor = annotationEditorOf(viewport);
    const interaction = annotationInteractionOf(viewport);
    if (interaction === null || annotationReadOnlyReason(session, editor) !== null) return;
    const palette = this.annotationPalette();
    this.annotationInteractionController = new AnnotationInteractionController(
      interaction,
      shell,
      palette,
      this.annotationInteractionOptions(viewport, shell),
    );
    editor?.setAnnotationProjection([]);
    editor?.setAnnotationResolver(async (stableId, signal) => {
      if (this.annotationActivationIsStale(session, shell, signal)) return null;
      if (hasAnnotationListing(session)) await this.ensureAnnotationsLoaded(session, shell);
      if (this.annotationActivationIsStale(session, shell, signal)) return null;
      return this.projectedAnnotationForStableId(stableId);
    });
  }

  private annotationInteractionOptions(
    viewport: DocumentViewport,
    shell: ReaderShell,
  ): AnnotationInteractionControllerOptions {
    return {
      color: this.annotationToolColors.highlight,
      isFocusSink: viewport.annotationTargets?.isFocusSink,
      onColorChange: (color) => {
        this.annotationToolColors.highlight = color;
      },
      onFailure: (action, cause, context) => {
        this.reportAnnotationFailure(action, cause, context);
      },
      onModeChange: (mode) => {
        if (this.viewport !== viewport || this.shell !== shell) return;
        const tool = annotationToolForMode(mode);
        this.currentAnnotationTool = tool;
        if (tool !== 'ink') viewport.annotationEditor?.setInkEraser?.(false);
        shell.annotationToolbar?.setTool(tool, viewport.annotationEditor?.erasingInk);
      },
      onToolColorChange: (tool, color) => {
        if (this.viewport !== viewport || this.shell !== shell) return;
        this.annotationToolColors[tool] = color;
        shell.annotationToolbar?.setColor(tool, color);
      },
      onCopyImage: this.copyImageAction(),
      onAnnotationPreview: (update) => {
        this.projectAnnotationPreview(viewport, shell, update);
      },
      onAnnotationDelete: (annotations) => {
        this.projectAnnotationDelete(viewport, shell, annotations);
      },
      onAnnotationUpdate: (update) => {
        this.projectAnnotationUpdate(viewport, shell, update);
      },
      onSelectionCreateCommit: (creation, annotation) => {
        this.commitProjectedSelection(viewport, shell, creation, annotation);
      },
      onSelectionCreateDiscard: (creation) => {
        this.discardProjectedSelection(viewport, shell, creation);
      },
      onSelectionCreatePreview: (creation) => {
        this.projectSelectionCreation(viewport, shell, creation);
      },
      onSelectionCreateStart: (creation) => {
        this.projectSelectionCreation(viewport, shell, creation);
      },
    };
  }

  private annotationActivationIsStale(
    session: DocumentSession,
    shell: ReaderShell,
    signal: AbortSignal,
  ): boolean {
    return signal.aborted || this.session !== session || this.shell !== shell;
  }

  private projectAnnotationDelete(
    viewport: DocumentViewport,
    shell: ReaderShell,
    annotations: readonly DocumentAnnotation[],
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    const revision = this.annotationMutationRevision();
    this.invalidateQueuedAnnotationObservations(annotations.map(annotationIdentity));
    const changed = annotations.reduce((removed, annotation) => {
      const id = annotationIdentity(annotation);
      return this.annotationProjection.deleteOptimistically(id, undefined, revision) || removed;
    }, false);
    if (changed) this.renderAnnotationProjection(shell);
  }

  private commitProjectedSelection(
    viewport: DocumentViewport,
    shell: ReaderShell,
    creation: AnnotationEditorCreation,
    annotation: DocumentAnnotation,
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    const id = annotationIdentity(annotation);
    this.selectedAnnotationNativeId = id;
    this.invalidateQueuedAnnotationObservations([creation.selection.token, id]);
    if (
      !this.annotationProjection.bindCommittedSelection(
        creation.selection.token,
        annotation,
        this.annotationMutationRevision(),
      )
    )
      return;
    this.annotationLiveRevision += 1;
    this.renderAnnotationProjection(shell);
  }

  private discardProjectedSelection(
    viewport: DocumentViewport,
    shell: ReaderShell,
    creation: AnnotationEditorCreation,
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    this.invalidateQueuedAnnotationObservations([creation.selection.token]);
    if (
      this.annotationProjection.remove(
        creation.selection.token,
        creation.selection.token,
        this.annotationMutationRevision(),
      )
    )
      this.renderAnnotationProjection(shell);
  }

  private projectAnnotationUpdate(
    viewport: DocumentViewport,
    shell: ReaderShell,
    update: AnnotationEditorUpdate,
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    this.invalidateQueuedAnnotationObservations(update.annotations.map(annotationIdentity));
    if (!this.annotationProjection.applyEditorUpdate(update, this.annotationMutationRevision()))
      return;
    this.annotationLiveRevision += 1;
    this.renderAnnotationProjection(shell);
  }

  private projectAnnotationPreview(
    viewport: DocumentViewport,
    shell: ReaderShell,
    update: AnnotationEditorUpdate,
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    this.invalidateQueuedAnnotationObservations(update.annotations.map(annotationIdentity));
    if (!this.annotationProjection.applyEditorPreview(update)) return;
    this.renderAnnotationProjection(shell);
  }

  private projectSelectionCreation(
    viewport: DocumentViewport,
    shell: ReaderShell,
    creation: AnnotationEditorCreation,
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    const projector = annotationSelectionProjectionOf(viewport);
    if (projector === null) return;
    const selection = creation.selection;
    if (selection.pageIndex === undefined) return;
    this.invalidateQueuedAnnotationObservations([selection.token]);
    const decoded = decodeAnnotationComment(creation.comment);
    if (
      !this.annotationProjection.upsert(
        {
          nativeId: selection.token,
          provisionalId: selection.token,
          pageIndex: selection.pageIndex,
          type: creation.textStyle ?? 'highlight',
          rects: projector.projectSelectionRects(selection),
          selectedText: selection.text,
          color: creation.color,
          comment: creation.comment,
          tags: decoded.tags,
          links: decoded.links,
          writable: true,
        },
        this.annotationMutationRevision(),
      )
    )
      return;
    this.annotationLiveRevision += 1;
    this.renderAnnotationProjection(shell);
  }

  private async saveNativeRevision(
    session: DocumentSession,
    native: NativeEditableSaveSession,
    revision: number,
    reason: SaveReason,
  ): Promise<void> {
    const finishSave = beginReaderTimedOperation('annotation-save');
    const timer = this.positionWriteTimer(native, revision);
    timer?.beginWrite();
    const abort = new AbortController();
    let verified = false;
    this.saveAbort = abort;
    try {
      await this.writeNativeRevision({ native, reason, revision, session }, abort.signal);
      verified = true;
      recordSuccessfulAnnotationSave();
      if (revision >= native.pendingRevision) {
        this.markAnnotationSaveRecovered();
        this.saveFailureBoundary.clear(this.saveFailureOwner, session.descriptor.path);
      }
    } catch (cause) {
      if (native.isReadingPositionOnly?.(revision) !== true) throw cause;
      this.positionFailure(native, session, revision, cause);
    } finally {
      if (this.saveAbort === abort) this.saveAbort = null;
      finishSave(verified);
      this.finishPositionWrite(timer, verified);
    }
  }

  private positionWriteTimer(
    native: NativeEditableSaveSession,
    revision: number,
  ): ReadingPositionTimer | null {
    if (this.positionTimer === null || native.isReadingPositionOnly?.(revision) !== true)
      return null;
    return this.positionTimer;
  }

  private finishPositionWrite(timer: ReadingPositionTimer | null, verified: boolean): void {
    if (timer === null || this.positionTimer !== timer) return;
    // Queue one fresh anchor before the scheduler decides whether it has drained.
    if (timer.finishWrite(verified)) this.queueReadingPosition();
    else if (timer.pending && this.shell !== null) this.scheduleReadingPosition(this.shell);
  }

  private positionFailure(
    native: NativeEditableSaveSession,
    session: DocumentSession,
    revision: number,
    cause: unknown,
  ): void {
    const recovery = needsPositionRecovery(cause);
    if (recovery && native.recoveryBytes === undefined) throw cause;
    native.discardReadingPosition?.(revision);
    if (cause instanceof ReadingPositionDeferredError) return;
    const { path, name } = session.descriptor;
    console.error('[abyss-documents] Failed to save reading position', { path, cause });
    const offer = this.services.offerRecoveryCopy;
    if (
      (recovery || cause instanceof SaveConflictError) &&
      native.recoveryBytes !== undefined &&
      offer !== undefined &&
      this.currentHost !== null
    ) {
      offer(this.currentHost, path, native.recoveryBytes, native.baseToken);
      return;
    }
    new Notice(`Could not save reading position in ${name}.`);
  }

  private async writeNativeRevision(
    write: NativeRevisionWrite,
    signal: AbortSignal,
  ): Promise<void> {
    const { native, reason, revision, session } = write;
    const request: NativeDocumentSaveRequest = {
      path: session.descriptor.path,
      beforeWrite: (path) => {
        if (path !== session.descriptor.path || !supportsNativeSave(session))
          throw new Error('Document moved during save. Please retry.');
      },
      baseToken: native.baseToken,
      revision,
      source: native,
      ...(isAutomaticSaveReason(reason)
        ? {
            beforePrepare: () => {
              this.requireAutomaticSaveWindow();
            },
          }
        : {}),
    };
    try {
      await this.saveCoordinator?.save(request, signal);
    } catch (cause) {
      if (cause instanceof AutomaticSaveDeferredError) {
        await this.awaitAutomaticSaveWindow(signal);
        await this.writeNativeRevision(write, signal);
        return;
      }
      if (native.isReadingPositionOnly?.(revision) === true) throw cause;
      if (await this.retryVerifiedFile(write, request, signal, cause)) return;
      await this.resolveNativeSaveConflict(request, cause, reason, signal);
    }
  }

  private async retryVerifiedFile(
    { native, reason, revision, session }: NativeRevisionWrite,
    request: NativeDocumentSaveRequest,
    signal: AbortSignal,
    cause: unknown,
  ): Promise<boolean> {
    if (native.reconcileSave === undefined || signal.aborted) return false;
    if (request.path === session.descriptor.path && !isNativeSaveRecoveryFailure(cause))
      return false;
    const path = session.descriptor.path;
    try {
      if (!(await native.reconcileSave(revision, signal))) return false;
      try {
        await this.saveCoordinator?.save({ ...request, path, baseToken: native.baseToken }, signal);
      } catch (retryError) {
        // A concurrent edit can invalidate the retry's read before the
        // coordinator can compare tokens. Check for a conflict, never write again.
        if (failedDuringPreRead(retryError)) await native.reconcileSave(revision, signal);
        throw retryError;
      }
    } catch (failure) {
      await this.resolveNativeSaveConflict({ ...request, path }, failure, reason, signal);
    }
    return true;
  }

  private requireAutomaticSaveWindow(): void {
    if (this.manualSaveOverrideDepth > 0 || !this.deferAutomaticSave()) return;
    throw new AutomaticSaveDeferredError();
  }

  private deferAutomaticSave(): boolean {
    // Typing can resume before the previous checkpoint finishes writing.
    const checkpoint = this.editorCheckpointRevision;
    return this.automaticSaveBlocked(
      checkpoint !== null && checkpoint === this.nativeSaveSession?.pendingRevision,
    );
  }

  private automaticSaveBlocked(allowOpenEditor = false): boolean {
    if (this.editsText()) return false;
    return (
      this.deletingRows.size > 0 ||
      (!allowOpenEditor && this.shell?.annotationEditorOpen === true) ||
      this.annotationActivationAbort !== null
    );
  }

  private async awaitAutomaticSaveWindow(signal: AbortSignal): Promise<void> {
    const shell = this.shell;
    if (shell === null) return;
    while (
      this.manualSaveOverrideDepth === 0 &&
      this.shell === shell &&
      this.deferAutomaticSave()
    ) {
      await this.waitForAutomaticSaveWake(shell, signal);
    }
  }

  private waitForAutomaticSaveWake(shell: ReaderShell, signal: AbortSignal): Promise<void> {
    return waitForAnnotationEditorCloseOrWake(shell, signal, this.automaticSaveWakeListeners);
  }

  private wakeDeferredAutomaticSave(): void {
    for (const listener of [...this.automaticSaveWakeListeners]) listener();
  }

  private resumeAutomaticSaveAfterInteraction(): void {
    this.wakeDeferredAutomaticSave();
    const scheduler = this.autosave;
    if (scheduler === null) return;
    void scheduler.resumeAutomaticSave().catch(() => undefined);
  }

  private textConflict(cause: unknown): SaveConflictError {
    // A third-party edit between writing and verification makes the
    // rollback itself a conflict. Preserve that file and our draft.
    const conflict = isNativeSaveRecoveryFailure(cause) ? cause.restoreCause : cause;
    if (!(conflict instanceof SaveConflictError)) throw cause;
    return conflict;
  }

  private async resolveNativeSaveConflict(
    request: NativeDocumentSaveRequest,
    cause: unknown,
    reason: SaveReason,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.editsText())
      return this.resolveTextConflict(request, this.textConflict(cause), signal);
    if (!(cause instanceof SaveConflictError)) throw cause;
    const action = await this.chooseConflictAction(request, reason, signal);
    if (action === 'rebase') return this.retryMergedSave(request, signal);
    if (action === 'overwrite') {
      await this.saveCoordinator?.save({ ...request, overwrite: cause.actual }, signal);
      return;
    }
    if (action === 'reload-discard') {
      if (!this.lifecycleFlushActive) await this.reloadCurrentAfterConflict();
      throw new SaveDiscardedError(cause);
    }
    throw cause;
  }

  private async resolveTextConflict(
    request: NativeDocumentSaveRequest,
    cause: SaveConflictError,
    signal: AbortSignal,
  ): Promise<void> {
    const native = this.nativeSaveSession;
    if (native === null || !this.canRecoverText()) throw cause;
    const revision = native.pendingRevision;
    const bytes = native.recoveryBytes;
    if (bytes === undefined || this.services.saveTextCopy === undefined) throw cause;
    signal.throwIfAborted();
    await this.services.saveTextCopy(request.path, bytes);
    if (native.pendingRevision !== revision || this.composingText()) throw cause;
    if (this.canRecoverText()) await this.reloadCurrentAfterConflict();
    throw new SaveDiscardedError(cause);
  }

  private canRecoverText(): boolean {
    return !this.lifecycleFlushActive && !this.composingText();
  }

  private async chooseConflictAction(
    request: NativeDocumentSaveRequest,
    reason: SaveReason,
    signal: AbortSignal,
  ): Promise<SaveConflictAction> {
    const resolver = this.services.resolveSaveConflict;
    const background = (): boolean => isAutomaticSaveReason(reason) && this.inactiveReader();
    if (resolver === undefined || background()) return 'cancel';
    if (request.source.rebase === undefined) return resolver(request.path);
    const canMerge = await request.source.canRebase?.(signal);
    signal.throwIfAborted();
    if (background()) return 'cancel';
    return resolver(request.path, canMerge === true ? 'compatible' : 'incompatible');
  }

  private async retryMergedSave(
    request: NativeDocumentSaveRequest,
    signal: AbortSignal,
  ): Promise<void> {
    if (request.source.rebase === undefined) throw new Error('Incompatible document.');
    const baseToken = await request.source.rebase(signal);
    // A merge keeps the position on disk. A later idle or close checkpoint
    // must not replay the fallback from before the merge.
    if (Object.is(this.nativeSaveSession, request.source)) this.observedAnchor = null;
    await this.saveCoordinator?.save({ ...request, baseToken }, signal);
  }
  private applyReadingColors(
    viewport: DocumentViewport,
    shell: ReaderShell,
    theme: ObsidianTheme = shell.obsidianTheme,
  ): void {
    this.profileService.setCustom(this.profileState.reading.custom);
    viewport.setReadingColors?.(this.profileService.resolve(this.currentProfile, theme));
    shell.toolbar.imagesInverted = viewport.imagesInverted;
  }

  fileRenamed(file: TFile): void {
    if (
      this.currentFile !== file ||
      this.session?.descriptor.path !== file.path ||
      this.nativeSaveSession === null ||
      this.autosave === null
    )
      return;
    this.unregisterSaveBroadcast?.();
    this.registerNativeSaveBroadcast(this.session, this.nativeSaveSession, this.autosave);
  }
  private registerNativeSaveBroadcast(
    session: DocumentSession,
    native: NativeEditableSaveSession,
    scheduler: AutosaveScheduler,
  ): void {
    const coordinator = this.saveCoordinator as Partial<Pick<DocumentSaveCoordinator, 'register'>>;
    if (typeof coordinator.register !== 'function') return;
    const listener: VerifiedReloadListener = async (token, revision, source) => {
      if (
        this.session !== session ||
        this.nativeSaveSession !== native ||
        this.autosave !== scheduler
      )
        return;
      // Only one preceding notification can safely be treated as an echo.
      // A second one may follow the readback snapshot but precede verification.
      const change = this.fileChange;
      if (change !== null && !change.overlapping && change.token !== token) change.verified = token;
      if (this.isOwnVerifiedReloadSource(source, native)) {
        this.acceptOwnVerifiedReload({ native, revision, session, source, token });
        return;
      }
      await this.acceptPeerVerifiedReload(session, native, scheduler, token);
    };
    try {
      this.unregisterSaveBroadcast = coordinator.register(
        session.descriptor.path,
        listener,
        (source) => source === native || (!this.hasLocalWork() && !this.automaticSaveBlocked()),
      );
    } catch (cause) {
      this.nativeSaveSession = null;
      this.autosave = null;
      scheduler.destroy();
      try {
        native.destroy();
      } catch (cleanupCause) {
        this.reportPartialCleanupFailure(session.descriptor.path, this.asError(cleanupCause));
      }
      throw cause;
    }
  }

  private isOwnVerifiedReloadSource(
    source: VerifiedReloadSource,
    native: NativeEditableSaveSession,
  ): boolean {
    return source === native || (isNativeRecoverySource(source) && source.origin === native);
  }

  private acceptOwnVerifiedReload(context: OwnVerifiedReloadContext): void {
    const { native, revision, session, source, token } = context;
    if (this.nativeSaveSession !== native || native.acceptVerifiedReload === undefined) return;
    native.acceptVerifiedReload(token);
    if (!isNativeRecoverySource(source) && native.isReadingPositionOnly?.(revision) !== true)
      this.markVerifiedAnnotationsStale(session, token, revision, source);
  }

  private hasPendingPosition(native: NativeEditableSaveSession): boolean {
    return native.isDirty && native.isReadingPositionOnly?.(native.pendingRevision) === true;
  }

  private hasPendingText(native: NativeEditableSaveSession): boolean {
    // Leave the text writer scheduled. Once this broadcast releases the
    // file queue, the stale base token will trigger an automatic draft copy.
    return this.composingText() || (this.editsText() && native.isDirty);
  }

  private async acceptPeerVerifiedReload(
    session: DocumentSession,
    native: NativeEditableSaveSession,
    scheduler: AutosaveScheduler,
    token: BaseToken,
  ): Promise<void> {
    if (this.hasPendingPosition(native) && !scheduler.isPaused) {
      // A verified edit wins over a pending bookmark. The queued writer
      // must be allowed to drain before this view can accept the new file.
      if (scheduler.lifecycleSnapshot().inFlight) return;
      const pending = native.pendingRevision;
      scheduler.discardPending(pending);
      native.discardReadingPosition?.(pending);
    }
    if (this.hasPendingText(native)) return;
    if (native.isDirty || this.shell?.annotationEditorPendingChanges === true) {
      scheduler.pauseForFailure(
        new SaveConflictError(session.descriptor.path, native.baseToken, token),
        native.pendingRevision,
      );
      return;
    }
    // Never queue a reload behind a close that may be draining this same writer.
    if (this.lifecycleFlushActive) return;
    await this.reloadCleanPeerAfterVerifiedSave(session, native, scheduler, token);
  }

  private markVerifiedAnnotationsStale(
    session: DocumentSession,
    token: BaseToken,
    revision: number,
    source: VerifiedReloadSource,
  ): void {
    const context = this.annotationContextFor(session);
    if (context === null || !hasAnnotationListing(session)) return;
    const { file, shell } = context;
    const marker: VerifiedAnnotationMarker = Object.freeze({
      file,
      projectionRevision: ++this.annotationProjectionRevision,
      revision,
      session,
      shell,
      source,
      token,
    });
    this.verifiedAnnotationMarker = marker;
    this.verifiedAnnotationFailureCause = null;
    this.verifiedAnnotationFailedMarker = null;
    this.annotationAbort?.abort(
      new DOMException('The saved PDF superseded the live annotation index.', 'AbortError'),
    );
    this.annotationAbort = null;
    this.verifiedAnnotationAbort?.abort(
      new DOMException('A newer verified PDF superseded this annotation refresh.', 'AbortError'),
    );
    this.annotationsLoadedFor = null;
    this.annotationsLoadingFor = null;
    if (this.hasAnnotationIntent(session) && this.currentAnnotations.length === 0)
      shell.sidebar?.annotationsPanel?.setLoading();
    this.startVerifiedAnnotationInvalidation(marker);
  }

  private startVerifiedAnnotationInvalidation(marker: VerifiedAnnotationMarker): void {
    const path = marker.session.descriptor.path;
    const task = Promise.resolve()
      .then(async () => {
        try {
          await this.annotationCache?.invalidate(path);
        } catch (cause) {
          console.error('[abyss-documents] Annotation cache invalidation failed', { path, cause });
        }
      })
      .then(() => {
        if (!this.isCurrentAnnotationMarker(marker) || !this.hasAnnotationIntent(marker.session))
          return;
        this.verifiedAnnotationRefresh = this.scheduleVerifiedAnnotationRefresh(marker.session);
      })
      .finally(() => {
        if (this.verifiedAnnotationInvalidation !== task) return;
        this.verifiedAnnotationInvalidation = null;
        this.verifiedAnnotationInvalidationFor = null;
      });
    this.verifiedAnnotationInvalidation = task;
    this.verifiedAnnotationInvalidationFor = marker.session;
  }

  private scheduleVerifiedAnnotationRefresh(session: DocumentSession): Promise<void> {
    const existing = this.verifiedAnnotationRefresh;
    if (existing !== null && Object.is(this.verifiedAnnotationRefreshFor, session)) return existing;
    let attemptedMarker: VerifiedAnnotationMarker | null = null;
    const extraction = Promise.resolve().then(async () => {
      const marker = this.verifiedAnnotationMarker;
      if (
        marker === null ||
        !Object.is(marker.session, session) ||
        !this.isCurrentAnnotationMarker(marker)
      )
        return;
      attemptedMarker = marker;
      const abort = new AbortController();
      this.verifiedAnnotationAbort = abort;
      const refresh = { abort, marker } satisfies VerifiedAnnotationRefresh;
      try {
        const annotations = await this.reextractVerifiedAnnotations(refresh);
        if (!this.isCurrentAnnotationRefresh(refresh)) return;
        this.verifiedAnnotationMarker = null;
        this.verifiedAnnotationFailureCause = null;
        this.annotationsLoadedFor = session;
        this.annotationsLoadingFor = null;
        this.acceptVerifiedAnnotations(annotations, marker.shell, marker.revision);
      } finally {
        if (this.verifiedAnnotationAbort === abort) this.verifiedAnnotationAbort = null;
      }
    });
    const promise = extraction
      .catch((cause: unknown) => {
        if (attemptedMarker === null || this.verifiedAnnotationMarker !== attemptedMarker) return;
        this.reportVerifiedAnnotationRefreshFailure(attemptedMarker, cause);
        if (!isAbortFailure(cause)) {
          this.verifiedAnnotationFailureCause = cause;
          this.verifiedAnnotationFailedMarker = attemptedMarker;
        }
      })
      .finally(() => {
        if (this.verifiedAnnotationRefresh !== promise) return;
        this.verifiedAnnotationRefresh = null;
        this.verifiedAnnotationRefreshFor = null;
        if (
          this.hasPendingVerifiedAnnotations(session) &&
          this.hasAnnotationIntent(session) &&
          this.verifiedAnnotationFailedMarker !== this.verifiedAnnotationMarker
        )
          this.verifiedAnnotationRefresh = this.scheduleVerifiedAnnotationRefresh(session);
      });
    this.verifiedAnnotationRefresh = promise;
    this.verifiedAnnotationRefreshFor = session;
    return promise;
  }

  private async awaitVerifiedAnnotationRefresh(session: DocumentSession): Promise<void> {
    const invalidation = this.verifiedAnnotationInvalidation;
    if (invalidation !== null && Object.is(this.verifiedAnnotationInvalidationFor, session))
      await invalidation;
    while (
      this.hasPendingVerifiedAnnotations(session) &&
      this.verifiedAnnotationFailedMarker !== this.verifiedAnnotationMarker
    ) {
      try {
        await this.scheduleVerifiedAnnotationRefresh(session);
      } catch (cause) {
        if (!isAbortFailure(cause)) throw cause;
      }
    }
    this.throwIfVerifiedAnnotationRefreshFailed();
  }

  private throwIfVerifiedAnnotationRefreshFailed(): void {
    const failed = this.verifiedAnnotationFailedMarker;
    if (failed !== null && failed === this.verifiedAnnotationMarker)
      throw new AnnotationExportPreparationError(
        failed.session.descriptor.path,
        'verified-refresh',
        this.verifiedAnnotationFailureCause,
      );
  }

  private async reextractVerifiedAnnotations(
    refresh: VerifiedAnnotationRefresh,
  ): Promise<readonly DocumentAnnotation[]> {
    const { abort, marker } = refresh;
    const reopened = await this.registry.open(marker.file, abort.signal);
    try {
      if (!hasAnnotationListing(reopened))
        throw new Error('The reopened document cannot list annotations.');
      return await this.loadAnnotationData(reopened, abort.signal);
    } finally {
      await this.closeAnnotationRefreshSession(reopened, marker.session.descriptor.path);
    }
  }

  private isCurrentAnnotationMarker(marker: VerifiedAnnotationMarker): boolean {
    return (
      this.verifiedAnnotationMarker === marker &&
      marker.projectionRevision === this.annotationProjectionRevision &&
      Object.is(this.session, marker.session) &&
      Object.is(this.shell, marker.shell)
    );
  }

  private annotationContextFor(
    session: DocumentSession,
  ): { readonly file: TFile; readonly shell: ReaderShell } | null {
    if (!Object.is(this.session, session) || this.currentFile === null || this.shell === null)
      return null;
    return { file: this.currentFile, shell: this.shell };
  }

  private hasAnnotationIntent(session: DocumentSession): boolean {
    return Object.is(this.annotationIntentFor, session);
  }

  private hasPendingVerifiedAnnotations(session: DocumentSession): boolean {
    return Object.is(this.verifiedAnnotationMarker?.session, session);
  }

  private isCurrentAnnotationRefresh(refresh: VerifiedAnnotationRefresh): boolean {
    return !refresh.abort.signal.aborted && this.isCurrentAnnotationMarker(refresh.marker);
  }

  private reportVerifiedAnnotationRefreshFailure(
    marker: VerifiedAnnotationMarker,
    cause: unknown,
  ): void {
    if (isAbortFailure(cause)) return;
    marker.shell.sidebar?.annotationsPanel?.setUnavailable();
    console.error('[abyss-documents] Failed to refresh verified PDF annotations', {
      path: marker.session.descriptor.path,
      revision: marker.revision,
      token: marker.token,
      cause,
    });
  }

  private async closeAnnotationRefreshSession(
    session: DocumentSession,
    path: string,
  ): Promise<void> {
    try {
      await session.close();
    } catch (cause) {
      console.error('[abyss-documents] Failed to close verified annotation refresh', {
        path,
        cause,
      });
    }
  }

  private async reloadCurrentAfterConflict(): Promise<void> {
    const file = this.currentFile;
    const host = this.currentHost;
    if (file === null || host === null) return;
    await this.reloadExternalFile(file, host);
  }

  setReadingActive(active: boolean): void {
    this.readingActive = active;
  }

  private inactiveReader(): boolean {
    return !this.readingActive || (this.currentHost ?? this.shell?.root)?.doc.hidden === true;
  }

  private noteFileChange(file: TFile): FileChange {
    this.fileChange = {
      path: file.path,
      token: this.nativeSaveSession?.baseToken,
      inactive: this.inactiveReader(),
      movement: this.movement,
      overlapping: this.fileChange?.path === file.path,
    };
    return this.fileChange;
  }

  // Capture activity and invalidate a previous read before the view debounces this event.
  prepareFileRefresh(file: TFile): () => Promise<void> {
    const change = this.noteFileChange(file);
    return () => this.refreshChangedFile(file, change);
  }

  // Wait outside the lifecycle queue. A writer may itself be waiting for
  // a verified peer reload on this queue.
  async refreshChangedFile(file: TFile, change = this.noteFileChange(file)): Promise<void> {
    const generation = this.lifecycleRequestGeneration;
    await this.saveCoordinator?.whenIdle?.(file.path);
    await this.enqueue(async () => {
      if (generation !== this.lifecycleRequestGeneration || this.currentFile !== file) return;
      const host = this.currentHost;
      if (host === null || !this.canRefreshFile(file, change)) return;
      const abort = new AbortController();
      this.activeOpen = abort;
      try {
        await this.replaceChangedFile(file, host, abort.signal, change);
      } catch (cause) {
        if (!abort.signal.aborted && this.fileChange === change)
          this.reportExternalReloadFailure(file, host, cause);
      } finally {
        if (this.activeOpen === abort) this.activeOpen = null;
      }
    });
    if (this.fileChange === change) this.fileChange = null;
  }

  private positionChanged(change: FileChange): boolean {
    return (
      this.positionTimer !== null &&
      (change.movement !== this.movement ||
        (this.positionTimer.hasLocalMotion && this.ownsReadingPosition()))
    );
  }

  private needsRefresh(file: TFile, change: FileChange): boolean {
    if (this.fileChange !== change || change.path !== file.path) return false;
    const token = this.nativeSaveSession?.baseToken;
    if (!this.preflightPeer()) return !metadataMatches(file, token);
    if (this.positionChanged(change)) return false;
    return (
      change.verified === undefined ||
      !metadataMatches(file, token) ||
      !tokensEqual(token, change.verified)
    );
  }

  private canRefreshFile(file: TFile, change: FileChange): boolean {
    if (!this.needsRefresh(file, change)) return false;
    if (this.shell?.annotationEditorOpen === true) {
      this.refreshAfterEditor = true;
      return false;
    }
    const interaction = annotationInteractionOf(this.viewport);
    if (interaction?.hasUncommittedInteraction === true) this.deferRefresh(file, interaction);
    return !this.hasLocalWork();
  }

  private deferRefresh(file: TFile, interaction: AnnotationInteraction): void {
    if (this.refreshWait !== null || interaction.waitForInteraction === undefined) return;
    const abort = new AbortController();
    this.refreshWait = abort;
    interaction
      .waitForInteraction(abort.signal)
      .then(async () => {
        if (abort.signal.aborted) return;
        this.refreshWait = null;
        await this.refreshChangedFile(file);
      })
      .catch((cause: unknown) => {
        if (abort.signal.aborted) return;
        if (this.refreshWait === abort) this.refreshWait = null;
        if (this.currentHost !== null && this.currentFile === file)
          this.reportExternalReloadFailure(file, this.currentHost, cause);
      });
  }

  private hasLocalWork(): boolean {
    return (
      this.deletingRows.size > 0 ||
      this.composingText() ||
      this.nativeSaveSession?.isDirty === true ||
      this.autosave?.lifecycleSnapshot().inFlight === true ||
      this.shell?.annotationEditorPendingChanges === true ||
      annotationInteractionOf(this.viewport)?.hasUncommittedInteraction === true
    );
  }

  private shouldFollowExternalPosition(change: FileChange): boolean {
    if (!change.inactive || change.movement !== this.movement) return false;
    // The viewport can observe a scroll before its event reaches the controller.
    const anchor = this.viewport?.readingAnchor;
    if (anchor != null && anchor !== this.observedAnchor) return false;
    return this.pendingPositionAnchor() === null;
  }

  private shouldFollowPeerPosition(inactive: boolean, anchor: DocumentLocation | null): boolean {
    return inactive && anchor === null && this.positionTimer !== null;
  }

  private resumeAfterChange(state: ReaderResumeState, followIncoming: boolean): ReaderResumeState {
    const incoming = this.session?.initialReadingPosition;
    if (followIncoming && incoming != null) return { ...state, location: incoming };
    return state;
  }

  private canAdoptChange(
    file: TFile,
    change: FileChange,
    candidate: DocumentSession,
    before: Pick<TFile['stat'], 'mtime' | 'size'>,
  ): boolean {
    if (
      before.mtime !== file.stat.mtime ||
      before.size !== file.stat.size ||
      !this.needsRefresh(file, change)
    )
      return false;
    const mounted = this.nativeSaveSession?.baseToken;
    return !metadataMatches(file, mounted) || candidate.descriptor.fingerprint !== mounted.sha256;
  }

  private async replaceChangedFile(
    file: TFile,
    host: HTMLElement,
    signal: AbortSignal,
    change: FileChange,
  ): Promise<void> {
    // Parse the incoming copy while the last usable version is still mounted.
    // A sync provider can deliver a partial file or another revision mid-read.
    const { mtime, size } = file.stat;
    const candidate = await this.registry.open(file, signal);
    let adopted = false;
    try {
      if (signal.aborted || !this.canAdoptChange(file, change, candidate, { mtime, size })) return;
      const previous = this.captureResumeState();
      // Reading resumeLocation can itself capture a scroll before its DOM event.
      if (!this.canRefreshFile(file, change)) return;
      this.throwIfCancelled(file, signal);
      const followIncoming = this.shouldFollowExternalPosition(change);
      const old = this.shell?.root;
      const dispose = this.detachCurrent();
      try {
        const visible = retainVisibleReader(old);
        adopted = true;
        await this.mountCurrent(file, host, signal, candidate);
        const state = this.resumeAfterChange(previous, followIncoming);
        this.restoreReader(state);
        if (visible && state.location.coordinateSpace !== 'text')
          await this.waitForReplacement(state.location.pageIndex, host, signal);
      } finally {
        old?.remove();
        await dispose();
      }
    } finally {
      if (!adopted) await candidate.close();
    }
  }

  // PDF.js clears its canvases on destroy, before the next mount has painted.
  private waitForReplacement(index: number, host: HTMLElement, signal: AbortSignal): Promise<void> {
    const viewport = this.viewport;
    if (signal.aborted || viewport === null) return Promise.resolve();
    const page = Math.min(index, viewport.pageCount - 1);
    return new Promise((resolve) => {
      const finish = (): void => {
        host.win.clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        unsubscribe();
        resolve();
      };
      const unsubscribe = viewport.onEvent((event) => {
        if (
          (event.type === 'annotation-layer-rendered' || event.type === 'render-error') &&
          event.pageIndex === page
        )
          finish();
      });
      // Some formats and disabled layers never announce an annotation paint.
      const timer = host.win.setTimeout(finish, 1200);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  private captureResumeState(): ReaderResumeState {
    const shell = this.shell;
    if (shell === null) throw new Error('Cannot resume an unmounted reader.');
    const sidebar = shell.sidebar;
    return {
      editing: this.textEditing(),
      readingMode: shell.root.hasAttribute('popover'),
      location: this.viewport?.resumeLocation ?? this.readingPosition,
      scale: shell.toolbar.scale,
      tab: sidebar?.isOpen === true ? sidebar.activeTab : undefined,
      query: sidebar?.searchPanel?.input.value ?? '',
      focused: shell.root.contains(shell.root.doc.activeElement),
    };
  }

  private restoreReader(state: ReaderResumeState): void {
    this.setTextEditing(state.editing);
    if (state.readingMode) this.setReadingMode(true);
    if (state.tab !== undefined) this.openSidebar(state.tab, state.focused, state.location);
    if (state.query.length > 0) this.shell?.sidebar?.searchPanel?.restoreQuery(state.query);
    if (state.focused && state.tab === undefined) this.viewport?.focus();
    this.restorePosition(state);
  }

  private restorePosition(state: ReaderResumeState): void {
    const features = this.shell?.features;
    if (features === undefined) return;
    if (
      features.zoom &&
      state.scale !== 'page-width' &&
      this.viewport?.resumeIncludesScale !== true
    )
      this.setScale(state.scale);
    if (features.pages || features.reflow === true)
      this.navigateToLocation(state.location, { passive: true });
  }

  private pendingPositionAnchor(): DocumentLocation | null {
    const pending =
      this.positionCheckpointPending ||
      this.cancelPositionTimer !== null ||
      this.positionTimer?.hasLocalMotion === true;
    return pending && this.ownsReadingPosition() ? this.observedAnchor : null;
  }

  private resumePeerPosition(
    file: TFile,
    anchor: DocumentLocation | null,
    due: boolean,
    timer: ReadingPositionTimer | null = null,
  ): void {
    // The new viewport restores passively. Only carry real motion across the
    // remount, and never take ownership back from a more recent reader.
    if (anchor === null || this.shell === null || lastReadingView.get(file) !== this.readingView)
      return;
    this.observedAnchor = anchor;
    if (this.positionTimer !== null && timer !== null) this.positionTimer = timer;
    const checkpoint = due || this.positionCheckpointPending;
    this.positionCheckpointPending = false;
    if (checkpoint) this.deferPositionCheckpoint(file);
    else this.scheduleReadingPosition(this.shell);
  }

  private async reloadCleanPeerAfterVerifiedSave(
    session: DocumentSession,
    native: NativeEditableSaveSession,
    scheduler: AutosaveScheduler,
    token: BaseToken,
  ): Promise<void> {
    const file = this.currentFile;
    const host = this.currentHost;
    if (file === null || host === null) return;
    await this.reloadPeer({
      file,
      host,
      inactive: this.fileChange?.inactive ?? this.inactiveReader(),
      lifecycleGeneration: this.lifecycleRequestGeneration,
      native,
      scheduler,
      session,
      token,
    });
  }

  private async reloadPeer(context: CleanPeerReloadContext, retry = false): Promise<void> {
    const { file, host, lifecycleGeneration } = context;
    await this.enqueue(async () => {
      if (!this.isCleanPeerReloadCurrent(context)) return;
      const abortController = new AbortController();
      this.activeOpen = abortController;
      try {
        await this.remountCleanPeer(context, abortController, retry);
      } catch (cause) {
        if (
          this.lifecycleRequestGeneration !== lifecycleGeneration ||
          abortController.signal.aborted
        )
          return;
        const timer = this.positionTimer;
        if (timer !== null && this.pendingPositionAnchor() !== null) timer.holdFailedMotion();
        this.reportExternalReloadFailure(
          file,
          host,
          cause,
          timer === null ? undefined : () => this.reloadPeer(context, true),
        );
      } finally {
        if (this.activeOpen === abortController) this.activeOpen = null;
        this.reloadingPositionFor = null;
      }
    });
  }

  private preflightPeer(): boolean {
    return this.positionTimer !== null || this.editsText();
  }

  private async remountCleanPeer(
    context: CleanPeerReloadContext,
    abort: AbortController,
    retry: boolean,
  ): Promise<void> {
    const { file, host, inactive, token } = context;
    const timer = this.positionTimer;
    // Keep the old viewport live through parsing. A peer can scroll while
    // the file is being read, or sync can replace the verified bytes.
    const candidate = this.preflightPeer() ? await this.registry.open(file, abort.signal) : null;
    let adopted = false;
    try {
      if (!this.isCleanPeerReloadCurrent(context)) return;
      const state = this.captureResumeState();
      const due = this.positionCheckpointPending;
      const anchor = this.pendingPositionAnchor();
      this.reloadingPositionFor = anchor === null ? null : file;
      if (candidate === null) await this.openOnce(file, host, abort, true);
      else {
        verifyPeerCandidate(file, candidate, token);
        await this.releaseCurrent(true);
        this.throwIfCancelled(file, abort.signal);
        adopted = true;
        await this.mountCurrent(file, host, abort.signal, candidate);
      }
      const followIncoming = this.shouldFollowPeerPosition(inactive, anchor);
      this.restoreReader(this.resumeAfterChange(state, followIncoming));
      if (retry) timer?.retryFailedMotion();
      this.resumePeerPosition(file, anchor, due, timer);
    } finally {
      if (!adopted) await candidate?.close();
    }
  }

  private isCleanPeerReloadCurrent(context: CleanPeerReloadContext): boolean {
    const { file, host, lifecycleGeneration, native, scheduler, session } = context;
    return (
      this.lifecycleRequestGeneration === lifecycleGeneration &&
      this.session === session &&
      this.nativeSaveSession === native &&
      this.autosave === scheduler &&
      this.currentFile === file &&
      this.currentHost === host &&
      !this.hasLocalWork()
    );
  }

  private async reloadExternalFile(file: TFile, host: HTMLElement): Promise<void> {
    const reload = this.requestOpen(file, host, true);
    const expectedGeneration = this.lifecycleRequestGeneration;
    try {
      await reload;
    } catch (cause) {
      if (this.lifecycleRequestGeneration !== expectedGeneration) return;
      this.reportExternalReloadFailure(file, host, cause);
    }
  }

  private reportExternalReloadFailure(
    file: TFile,
    host: HTMLElement,
    cause: unknown,
    retryReload?: () => Promise<void>,
  ): void {
    host.dataset['saveConflict'] = 'true';
    const reason = this.reason(cause);
    this.saveFailureBoundary.report({
      ownerId: this.saveFailureOwner,
      host,
      path: file.path,
      reason,
      retryAction: () => {
        const retry =
          retryReload?.() ??
          (this.currentFile === file
            ? this.refreshChangedFile(file)
            : this.reloadExternalFile(file, host));
        retry.catch((retryCause: unknown) => {
          console.error('[abyss-documents] Failed to retry updated PDF reload', {
            path: file.path,
            cause: retryCause,
          });
        });
      },
      label:
        file.extension.toLowerCase() !== 'pdf'
          ? 'Could not reload updated book'
          : 'Could not reload updated PDF',
    });
    console.error('[abyss-documents] Failed to reload externally modified PDF', {
      path: file.path,
      cause,
    });
  }

  private readonly copyTextDraft = (): void => {
    const path = this.session?.descriptor.path;
    if (path === undefined || !this.editsText()) return;
    this.flushText();
    const bytes = this.nativeSaveSession?.recoveryBytes;
    const save = this.services.saveTextCopy;
    if (bytes === undefined || save === undefined) return;
    void save(path, bytes).catch((cause: unknown) => {
      console.error('[abyss-documents] Could not save text copy', { path, cause });
      new Notice('Could not save a separate copy. Your edits are still open.');
    });
  };

  private reportSaveFailure(path: string, cause: unknown, reason: SaveReason): void {
    const text = this.editsText();
    const failureReason = text
      ? 'Your edits are still open. Retry to save them.'
      : this.reason(cause);
    const key = `${path}\u0000${failureReason}`;
    if (key !== this.lastAutosaveFailureKey) {
      incrementReaderCounter('annotationSaveFailures');
      const recovery = this.recoveryFailure(cause);
      if (recovery !== null) {
        this.reportRecoveryNotice(path, failureReason, recovery);
      } else {
        this.saveFailureBoundary.report({
          ownerId: this.saveFailureOwner,
          host: this.currentHost ?? activeDocument.body,
          path,
          reason: failureReason,
          retryAction: () => {
            const retrying = this.autosave?.retry();
            if (retrying !== undefined) void retrying.catch(() => undefined);
          },
          ...(text
            ? { label: 'Could not save text', copyAction: this.copyTextDraft }
            : saveLabel(path, reason)),
        });
      }
      this.lastAutosaveFailureKey = key;
    }
    const action = reason === 'manual' ? 'save' : 'autosave';
    const target = text ? 'text' : 'PDF annotations';
    console.error(`[abyss-documents] Failed to ${action} ${target}`, { path, cause });
  }

  private markAnnotationSaveRecovered(): void {
    if (this.lastAutosaveFailureKey !== null) incrementReaderCounter('annotationSaveRecoveries');
    this.lastAutosaveFailureKey = null;
  }

  private reportRecoveryNotice(
    path: string,
    failureReason: string,
    recovery: NativeSaveRecoveryFailure,
  ): void {
    if (this.currentHost !== null) this.currentHost.dataset['saveConflict'] = 'true';
    this.saveFailureBoundary.report({
      ownerId: this.saveFailureOwner,
      host: this.currentHost ?? activeDocument.body,
      path,
      reason: failureReason,
      retryAction: () => {
        void this.restoreLastVerifiedCopy(recovery).catch(() => undefined);
      },
      label: !path.toLowerCase().endsWith('.pdf')
        ? 'Book save could not be verified'
        : 'PDF save could not be verified',
      actionLabel: 'Restore last verified copy',
    });
  }

  private recoveryFailure(cause: unknown): NativeSaveRecoveryFailure | null {
    const coordinator = this.saveCoordinator;
    if (
      this.editsText() ||
      !isNativeSaveRecoveryFailure(cause) ||
      cause.restored ||
      !hasRecoveryPreimage(cause) ||
      coordinator?.inspectRecovery === undefined ||
      coordinator.recover === undefined ||
      this.services.confirmSaveRecovery === undefined
    )
      return null;
    return this.unsafeRecovery(cause) ? null : cause;
  }
  private unsafeRecovery(failure: NativeSaveRecoveryFailure): boolean {
    return (
      this.nativeSaveSession?.rebase !== undefined &&
      failure.restoreCause instanceof SaveConflictError
    );
  }

  private async restoreLastVerifiedCopy(failure: NativeSaveRecoveryFailure): Promise<void> {
    const coordinator = this.saveCoordinator;
    const confirm = this.services.confirmSaveRecovery;
    if (
      coordinator?.inspectRecovery === undefined ||
      coordinator.recover === undefined ||
      confirm === undefined
    )
      return;
    this.recoveryAbort?.abort(new DOMException('A newer PDF recovery started.', 'AbortError'));
    const abort = new AbortController();
    this.recoveryAbort = abort;
    try {
      const current = await coordinator.inspectRecovery(failure, abort.signal);
      if (!(await confirm(failure.path, current))) return;
      await coordinator.recover(failure, current, abort.signal);
      await this.finishRecovery(failure.path);
    } catch (cause) {
      this.reportRecoveryFailure(failure.path, cause, abort.signal);
      throw cause;
    } finally {
      if (this.recoveryAbort === abort) this.recoveryAbort = null;
    }
  }

  private async finishRecovery(path: string): Promise<void> {
    this.lastAutosaveFailureKey = null;
    this.saveFailureBoundary.clear(this.saveFailureOwner, path);
    if (this.currentHost !== null) delete this.currentHost.dataset['saveConflict'];
    await this.reloadCurrentAfterConflict();
  }

  private reportRecoveryFailure(path: string, cause: unknown, signal: AbortSignal): void {
    if (signal.aborted) return;
    console.error('[abyss-documents] Failed to restore the last verified PDF copy', {
      path,
      cause,
    });
  }

  private reportPartialCleanupFailure(path: string, cause: Error | undefined): void {
    if (cause === undefined) return;
    console.error('[abyss-documents] Failed to clean up a partial reader session', {
      path,
      cause,
    });
  }

  private throwOpenFailure(file: TFile, signal: AbortSignal, cause: unknown): never {
    if (signal.aborted) throw this.cancelled(file, cause);
    if (cause instanceof DocumentOpenError) throw cause;
    throw new DocumentOpenError(file.path, 'Could not open this document view. Try again.', cause);
  }

  private async releaseCurrent(discardCurrent = false): Promise<void> {
    if (!discardCurrent) await this.flushBeforeRelease();
    const dispose = this.detachCurrent();
    await dispose();
  }

  private detachCurrent(): () => Promise<void> {
    this.cancelOcr();
    const viewport = this.viewport;
    const session = this.session;
    const shell = this.shell;
    const unsubscribeViewport = this.unsubscribeViewport;
    const annotationInteraction = this.annotationInteractionController;
    this.closeAnnotationEditorForRelease(shell);
    this.viewport = null;
    this.session = null;
    this.shell = null;
    this.unsubscribeViewport = null;
    this.annotationInteractionController = null;
    this.resetReaderState();
    this.releaseSaveLifecycle();

    let failure = this.tryCleanup(() => {
      this.destroyAnnotationInteraction(annotationInteraction);
    });
    failure ??= this.tryCleanup(unsubscribeViewport);
    return async () => {
      const lifecycleFailure = await this.releasePartial(viewport, session);
      failure ??= lifecycleFailure;
      try {
        shell?.destroy();
      } catch (cause) {
        failure ??= this.asError(cause);
      }
      if (failure !== undefined) throw failure;
    };
  }

  private closeAnnotationEditorForRelease(shell: ReaderShell | null): void {
    if (shell?.closeAnnotationEditor() !== false) return;
    throw new DOMException(
      'The annotation editor still has changes that could not be persisted.',
      'InvalidStateError',
    );
  }

  private destroyAnnotationInteraction(interaction: AnnotationInteractionController | null): void {
    if (interaction?.destroy() !== false) return;
    throw new DOMException(
      'The annotation editor still has changes that could not be persisted.',
      'InvalidStateError',
    );
  }

  private async flushBeforeRelease(): Promise<void> {
    this.lifecycleFlushActive = true;
    const interaction = annotationInteractionOf(this.viewport);
    const host = this.currentHost;
    const hostWasInert = host?.inert ?? false;
    try {
      this.flushText();
      await this.prepareInteractionForRelease(interaction, host);
      this.queueReadingPosition();
      await this.autosave?.flush();
    } catch (cause) {
      if (!(cause instanceof SaveDiscardedError)) {
        interaction?.resumeInteractions?.();
        throw cause;
      }
    } finally {
      if (host !== null) host.inert = hostWasInert;
      this.lifecycleFlushActive = false;
    }
  }

  private async prepareInteractionForRelease(
    interaction: AnnotationInteraction | null,
    host: HTMLElement | null,
  ): Promise<void> {
    const shell = this.shell;
    if ((await shell?.flushAnnotationEditor()) === false)
      throw new DOMException(
        'The annotation editor still has changes that could not be persisted.',
        'InvalidStateError',
      );
    if (this.deletingRows.size > 0) await this.deletionQueue;
    this.closeAnnotationEditorForRelease(shell);
    if (host !== null) host.inert = true;
    await interaction?.suspendInteractions?.();
    await this.annotationInteractionController?.waitForNativeEditorNeutralization();
  }

  private resetReaderState(): void {
    this.readingPosition = { pageIndex: 0 };
    this.observedAnchor = null;
    this.positionCheckpointPending = false;
    this.cancelAnnotationActivation(false);
    this.cancelPendingAnnotationSelectionRetry();
    this.selectedAnnotationNativeId = null;
    this.outlineLoadedFor = null;
    this.outlineLoadingFor = null;
    this.resetAnnotationProjectionState();
    this.currentSearchQuery = '';
    this.navigationPageIndex = 0;
    this.pendingNavigationPageIndex = null;
    this.navigationRequestRevision += 1;
    this.activeNavigation = null;
    this.annotationToolRequestRevision += 1;
    this.annotationProjectionRevision += 1;
    this.currentAnnotationTool = 'select';
    this.refreshAfterEditor = false;
    this.currentFile = null;
    this.currentHost = null;
  }

  private releaseSaveLifecycle(): void {
    this.refreshWait?.abort();
    this.refreshWait = null;
    this.unregisterAnnotationEditorClose?.();
    this.unregisterAnnotationEditorClose = null;
    this.cancelPositionTimer?.();
    this.cancelPositionTimer = null;
    this.positionTimer = null;
    this.autosave?.destroy();
    this.autosave = null;
    this.editorCheckpointRevision = null;
    this.saveAbort?.abort(new DOMException('The PDF view was closed.', 'AbortError'));
    this.saveAbort = null;
    this.recoveryAbort?.abort(new DOMException('The PDF view was closed.', 'AbortError'));
    this.recoveryAbort = null;
    this.unregisterSaveBroadcast?.();
    this.unregisterSaveBroadcast = null;
    this.nativeSaveSession?.destroy();
    this.nativeSaveSession = null;
    this.lastAutosaveFailureKey = null;
    this.saveFailureBoundary.release(this.saveFailureOwner);
  }

  private async releasePartial(
    viewport: DocumentViewport | null,
    session: DocumentSession | null,
  ): Promise<Error | undefined> {
    let failure: Error | undefined;
    if (viewport !== null) {
      try {
        await viewport.destroy();
      } catch (cause) {
        failure = this.asError(cause);
      }
    }
    if (session !== null) {
      try {
        await session.close();
      } catch (cause) {
        failure ??= this.asError(cause);
      }
    }
    return failure;
  }

  private setTextEditing(enabled: boolean | undefined): void {
    if (enabled === undefined) return;
    const editor = this.viewport?.textEditor;
    if (editor === undefined || !this.editsText() || editor.editing === enabled) return;
    if (!enabled) editor.flush();
    editor.setEditing(enabled);
    this.shell?.toolbar.setEditing(editor.editing);
    if (!enabled) this.checkpointPosition();
  }

  private toggleTextEditing(): void {
    if (!this.editsText()) return;
    this.setTextEditing(this.textEditing() !== true);
    if (this.textEditing() === true) this.viewport?.focus();
  }

  private handleToolbarIntent(intent: ReaderShellIntent): void {
    const features = this.shell?.features;
    if (features === undefined || this.session === null) return;
    if (isAnnotationToolbarIntent(intent)) {
      this.handleAnnotationToolbarIntent(intent, features.writable);
      return;
    }

    if (intent.type === 'edit-preferences') {
      this.editPreferences(intent.section, features);
      return;
    }
    const allowed = {
      'text-edit': features.textEdit === true,
      ocr: features.ocr === true,
      'export-annotations': features.exportAnnotations,
      'toggle-image-inversion': features.appearance,
      'toggle-sidebar': true,
      'open-sidebar': true,
      'go-to-page': features.pages,
      'go-to-fraction': features.reflow === true,
      'previous-page': canTurn(features),
      'next-page': canTurn(features),
      'zoom-step': features.zoom,
      'set-scale': features.zoom,
      'set-profile': features.appearance,
      'set-layout': features.layout,
    };
    if (!allowed[intent.type]) return;
    if (intent.type === 'ocr') {
      this.openOcr();
      return;
    }
    if (intent.type === 'export-annotations') {
      this.exportAnnotations();
      return;
    }
    if (intent.type === 'toggle-image-inversion') {
      this.toggleImageInversion().catch((cause: unknown) => {
        new Notice(`Could not update image inversion. ${this.reason(cause)}`);
        console.error('[abyss-documents] Failed to update image inversion', { cause });
      });
      return;
    }

    this.handleReaderToolbarIntent(intent);
  }

  private handleReaderToolbarIntent(
    intent: Exclude<
      ReaderShellIntent,
      | AnnotationToolbarIntent
      | {
          readonly type:
            'ocr' | 'export-annotations' | 'edit-preferences' | 'toggle-image-inversion';
        }
    >,
  ): void {
    if (isNavigationInput(intent)) {
      this.navigateToInput(intent);
      return;
    }
    this.applyReaderIntent(intent);
  }
  private applyReaderIntent(
    intent: Extract<
      ReaderShellIntent,
      {
        type:
          | 'text-edit'
          | 'toggle-sidebar'
          | 'open-sidebar'
          | 'previous-page'
          | 'next-page'
          | 'set-scale'
          | 'zoom-step'
          | 'set-layout'
          | 'set-profile';
      }
    >,
  ): void {
    switch (intent.type) {
      case 'text-edit':
        this.toggleTextEditing();
        return;
      case 'toggle-sidebar':
        this.toggleSidebar(intent.focus);
        return;
      case 'open-sidebar':
        this.openSidebar(intent.tab);
        return;

      case 'previous-page':
        this.navigateRelative(-1);
        return;
      case 'next-page':
        this.navigateRelative(1);
        return;
      case 'set-scale':
        this.setScale(intent.scale);
        return;
      case 'zoom-step':
        this.stepScale(intent.direction);
        return;
      case 'set-layout':
        this.setLayout(intent.layout);
        return;
      case 'set-profile':
        this.setProfile(intent.profile);
        return;
    }
  }

  private cancelOcr(): void {
    this.ocrAbort?.abort();
  }

  private openOcr(): void {
    const file = this.currentFile;
    const native = this.nativeSaveSession;
    const engine = this.session?.ocr;
    if (file === null || native === null || engine === undefined || !this.canSaveDocument()) return;
    this.cancelOcr();
    const state = this.captureResumeState();
    let pendingAnchor: DocumentLocation | null = null;
    const { signal } = (this.ocrAbort = new AbortController());
    this.services.openOcr?.({
      file,
      engine,
      signal,
      pageIndex: this.currentPageIndex,
      ready: () => this.nativeSaveSession === native && !this.hasLocalWork(),
      flush: async () => {
        signal.throwIfAborted();
        pendingAnchor =
          this.cancelPositionTimer !== null || this.positionCheckpointPending
            ? this.observedAnchor
            : null;
        this.positionPausedForOcr = signal;
        await this.saveDocument(false);
        if (this.shell?.annotationEditorOpen === true) this.shell.closeAnnotationEditor();
        return native.baseToken;
      },
      finish: () => {
        if (this.positionPausedForOcr === signal) this.positionPausedForOcr = null;
      },
      offerRecovery: (failure) => {
        this.reportRecoveryNotice(failure.path, 'The OCR write could not be verified.', failure);
      },
      resumeCopy: (copy, token) => {
        const current = this.nativeSaveSession;
        if (this.currentFile !== copy || current === null || !tokensEqual(current.baseToken, token))
          throw new Error('Could not open the verified OCR copy.');
        this.restoreReader(state);
      },
      refresh: async (token) => {
        await this.refreshChangedFile(file);
        const current = this.nativeSaveSession;
        if (current === null || this.currentFile !== file || !tokensEqual(current.baseToken, token))
          throw new Error('The saved PDF could not be reloaded.');
        this.resumePeerPosition(file, pendingAnchor, false);
      },
    });
  }

  private editPreferences(
    section: 'tools' | 'custom' | 'palette' | 'annotationFormat' | 'translation',
    features: ReaderFeatures,
  ): void {
    const available = {
      custom: features.appearance,
      palette: features.writable,
      tools: features.writable && features.customizeTools !== false,
      annotationFormat: features.writable || features.exportAnnotations,
      translation: features.translation === true,
    };
    if (!available[section]) return;
    const session = this.session;
    this.services
      .editPreferences?.(section, availableTools(annotationEditorOf(this.viewport)))
      .then((saved) => {
        if (this.session !== session) return;
        this.shell?.toolbar.restoreOptionsFocus();
        if (saved && section === 'custom' && this.currentProfile !== 'custom')
          this.setProfile('custom');
      })
      .catch((cause: unknown) => {
        new Notice('Could not open reader preferences.');
        console.error('[abyss-documents] Failed to open reader preferences', { section, cause });
      });
  }

  private exportAnnotations(): void {
    const file = this.currentFile;
    const session = this.session;
    const shell = this.shell;
    const exporter = this.services.annotationExporter;
    if (file === null || shell === null || session === null || exporter === undefined) return;
    void this.exportAnnotationsFromSession(file, session, shell, exporter).catch(
      (cause: unknown) => {
        if (isAbortFailure(cause)) return;
        if (Object.is(this.session, session) && Object.is(this.shell, shell)) {
          this.annotationsLoadingFor = null;
          shell.sidebar?.annotationsPanel?.setUnavailable();
        }
        this.reportAnnotationExportPreparationFailure(file, cause);
      },
    );
  }

  private async exportAnnotationsFromSession(
    file: TFile,
    session: DocumentSession,
    shell: ReaderShell,
    exporter: NonNullable<ReaderControllerServices['annotationExporter']>,
  ): Promise<void> {
    try {
      await this.saveDocument();
    } catch (cause) {
      if (isAbortFailure(cause)) throw cause;
      throw new AnnotationExportPreparationError(file.path, 'save', cause);
    }
    if (!hasAnnotationListing(session)) return;
    let annotations: readonly DocumentAnnotation[];
    try {
      annotations = await this.ensureAnnotationsLoaded(session, shell);
    } catch (cause) {
      if (isAbortFailure(cause) || cause instanceof AnnotationExportPreparationError) throw cause;
      throw new AnnotationExportPreparationError(file.path, 'annotation-load', cause);
    }
    if (this.session !== session || this.currentFile !== file) return;
    const records: AnnotationExportRecord[] = annotations.map((annotation) => ({
      documentPath: file.path,
      documentFingerprint: session.descriptor.fingerprint,
      annotation: transferableAnnotation(session, annotation),
    }));
    this.lastAnnotationExportPreparationFailureKey = null;
    const renderArea = this.areaRenderer(session);
    if (renderArea === undefined) await exporter.run(file, records);
    else await exporter.run(file, records, renderArea);
  }

  private reportAnnotationExportPreparationFailure(file: TFile, cause: unknown): void {
    const failure =
      cause instanceof AnnotationExportPreparationError
        ? cause
        : new AnnotationExportPreparationError(file.path, 'annotation-load', cause);
    const reason = this.reason(failure.cause);
    const key = `${file.path}\u0000${failure.stage}\u0000${reason}`;
    if (failure.stage !== 'save' && key !== this.lastAnnotationExportPreparationFailureKey) {
      this.lastAnnotationExportPreparationFailureKey = key;
      new Notice(`Could not prepare annotations for export. ${reason}`);
    }
    console.error('[abyss-documents] Failed to prepare PDF annotations for export', {
      path: file.path,
      stage: failure.stage,
      cause: failure,
    });
  }

  private hasTool(tool: AnnotationTool): boolean {
    return this.shell?.annotationToolbar?.hasTool(tool) === true;
  }

  private handleAnnotationToolbarIntent(intent: AnnotationToolbarIntent, writable: boolean): void {
    if (!writable) return;
    if ('tool' in intent && !this.hasTool(intent.tool)) return;
    switch (intent.type) {
      case 'set-pen-style':
        this.applyPenStyle(intent.thickness, intent.opacity);
        return;
      case 'set-annotation-tool':
        this.setAnnotationTool(
          intent.tool,
          'color' in intent ? intent.color : undefined,
          'erase' in intent,
        );
        return;
      case 'set-annotation-color':
        this.containAnnotationAction(this.setAnnotationColor(intent.tool, intent.color));
        return;
      case 'undo-annotation':
        this.containAnnotationAction(this.runAnnotationHistory('undo'));
        return;
      case 'redo-annotation':
        this.containAnnotationAction(this.runAnnotationHistory('redo'));
        return;
    }
  }

  private applyPenStyle(thickness: number, opacity: number): void {
    const editor = annotationEditorOf(this.viewport);
    const toolbar = this.shell?.annotationToolbar;
    if (editor?.setPenStyle === undefined || toolbar == null) return;
    const previous = toolbar.penStyle;
    toolbar.setPenStyle(thickness, opacity);
    editor.setPenStyle(thickness, opacity).catch((cause: unknown) => {
      if (annotationEditorOf(this.viewport) !== editor) return;
      const current = this.shell?.annotationToolbar;
      if (current?.penStyle.thickness === thickness && current.penStyle.opacity === opacity)
        current.setPenStyle(previous.thickness, previous.opacity);
      this.reportAnnotationFailure('set pen style', cause, { thickness, opacity });
    });
  }

  private visibleTools(editor: AnnotationEditor | null): readonly WritableAnnotationTool[] {
    const pinned = this.profileState.annotations?.tools ?? DEFAULT_TOOLS;
    if (editor === null) return pinned.filter((tool) => !isMarkupTool(tool));
    const available = availableTools(editor);
    if (available.length <= 1) return available;
    const shapes = available.filter(isShape);
    const firstShape = pinned.find((tool) => isShape(tool) && available.includes(tool));
    return pinned.flatMap((tool) => {
      if (!available.includes(tool)) return [];
      if (tool === firstShape) return shapes;
      return isShape(tool) ? [] : [tool];
    });
  }

  private configureAnnotationToolbar(
    session: DocumentSession,
    viewport: DocumentViewport,
    shell: ReaderShell,
  ): void {
    const annotationEditor = annotationEditorOf(viewport);
    const palette = this.annotationPalette();
    this.currentAnnotationTool = 'select';
    this.annotationToolColors = annotationToolColorDefaults(palette[0]?.color ?? '#ffd400');
    shell.configureAnnotationToolbar(
      palette,
      annotationReadOnlyReason(session, annotationEditor),
      {
        eraser: annotationEditor?.setInkEraser !== undefined,
        penStyle: annotationEditor?.setPenStyle !== undefined,
      },
      this.visibleTools(annotationEditor),
    );
  }

  private annotationPalette(): readonly AnnotationPaletteEntry[] {
    const seen = new Set<string>();
    const palette = this.profileState.annotations?.palette ?? DEFAULT_PALETTE;
    return palette.filter(({ color }) => {
      const key = color.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private reconcileToolColors(palette: readonly AnnotationPaletteEntry[]): void {
    const fallbackColor = palette[0]?.color ?? '#ffd400';
    for (const tool of writableAnnotationTools()) {
      // Changing defaults must not recolor a native ink stroke or text editor.
      if (tool === this.currentAnnotationTool && tool !== 'highlight') continue;
      if (
        !palette.some(
          ({ color }) =>
            color.toLocaleLowerCase() === this.annotationToolColors[tool].toLocaleLowerCase(),
        )
      )
        this.annotationToolColors[tool] = fallbackColor;
    }
  }

  private refreshAnnotationToolbar(
    session: DocumentSession,
    viewport: DocumentViewport,
    shell: ReaderShell,
  ): void {
    const editor = annotationEditorOf(viewport);
    const palette = this.annotationPalette();
    this.reconcileToolColors(palette);
    const toolbar = shell.configureAnnotationToolbar(
      palette,
      annotationReadOnlyReason(session, editor),
      { eraser: editor?.setInkEraser !== undefined, penStyle: editor?.setPenStyle !== undefined },
      this.visibleTools(editor),
    );
    for (const tool of writableAnnotationTools())
      toolbar.setColor(tool, this.annotationToolColors[tool]);
    if (!toolbar.hasTool(this.currentAnnotationTool)) this.setAnnotationTool('select');
    toolbar.setTool(this.currentAnnotationTool, editor?.erasingInk);
    const interactionController = this.annotationInteractionController;
    if (interactionController !== null) {
      interactionController.updatePalette(palette);
      this.annotationToolColors.highlight = interactionController.color;
      toolbar.setColor('highlight', interactionController.color);
    }
  }

  private reflectQuickTool(tool: AnnotationTool): void {
    if (tool === 'select') this.shell?.annotationToolbar?.setTool('select');
  }

  private setAnnotationTool(tool: AnnotationTool, requestedColor?: string, erase = false): void {
    const color = this.annotationToolRequestColor(tool, requestedColor);
    if (this.annotationInteractionController?.requestTool(tool, color ?? undefined) === true) {
      this.annotationToolRequestRevision += 1;
      this.currentAnnotationTool = tool;
      this.reflectQuickTool(tool);
      return;
    }
    const editor = annotationEditorOf(this.viewport);
    const shell = this.shell;
    const viewport = this.viewport;
    if (editor === null || shell === null || viewport === null) return;
    const previous = this.currentAnnotationTool;
    const revision = ++this.annotationToolRequestRevision;
    this.commitAnnotationTool({
      color,
      editor,
      previous,
      revision,
      shell,
      tool,
      viewport,
      erase,
    }).catch((cause: unknown) => {
      console.error('[abyss-documents] Unexpected annotation tool transaction failure', {
        cause,
      });
    });
  }

  private annotationToolRequestColor(tool: AnnotationTool, requestedColor?: string): string | null {
    if (tool === 'select') return null;
    const color = requestedColor ?? this.annotationToolColors[tool];
    this.annotationToolColors[tool] = color;
    return color;
  }

  private async setAnnotationColor(tool: WritableAnnotationTool, color: string): Promise<void> {
    if (tool === 'highlight' && this.annotationInteractionController?.selectColor(color) === true) {
      this.annotationToolColors.highlight = color;
      this.lastAnnotationFailureKey = null;
      return;
    }
    const editor = annotationEditorOf(this.viewport);
    const toolbar = this.shell?.annotationToolbar;
    if (toolbar == null) return;
    if (editor === null || tool !== this.currentAnnotationTool) {
      this.annotationToolColors[tool] = color;
      toolbar.setColor(tool, color);
      return;
    }
    try {
      await setToolColor(editor, tool, color);
      if (annotationEditorOf(this.viewport) === editor) this.commitToolColor(editor, tool, color);
    } catch (cause) {
      this.reportAnnotationFailure('change annotation color', cause, { color, tool });
    }
  }

  private commitToolColor(
    editor: AnnotationEditor,
    tool: WritableAnnotationTool,
    color: string,
  ): void {
    const toolbar = this.shell?.annotationToolbar;
    if (tool === 'ink' && editor.erasingInk === true) {
      editor.setInkEraser?.(false);
      toolbar?.setTool(tool);
    }
    this.annotationToolColors[tool] = color;
    toolbar?.setColor(tool, color);
    this.lastAnnotationFailureKey = null;
  }

  private async commitAnnotationTool(request: AnnotationToolRequest): Promise<void> {
    const { editor, tool } = request;
    let nativeModeChanged = false;
    try {
      await editor.setTool(tool);
      nativeModeChanged = true;
      await this.finishAnnotationTool(request);
    } catch (cause) {
      await this.rejectAnnotationTool(request, cause, nativeModeChanged);
    }
  }

  private toolRequestAvailable({ viewport, revision, tool }: AnnotationToolRequest): boolean {
    if (!this.isCurrentAnnotationRequest(viewport, revision)) return false;
    if (tool === 'select' || this.hasTool(tool)) return true;
    this.setAnnotationTool('select');
    return false;
  }

  private async finishAnnotationTool(request: AnnotationToolRequest): Promise<void> {
    const { color, editor, shell, tool } = request;
    if (!this.toolRequestAvailable(request)) return;
    if (!request.erase && tool !== 'select' && color !== null)
      await setToolColor(editor, tool, color);
    if (!this.toolRequestAvailable(request)) return;
    this.currentAnnotationTool = tool;
    editor.setInkEraser?.(request.erase);
    shell.annotationToolbar?.setTool(tool, request.erase);
    this.lastAnnotationFailureKey = null;
  }

  private async rejectAnnotationTool(
    request: AnnotationToolRequest,
    cause: unknown,
    nativeModeChanged: boolean,
  ): Promise<void> {
    const { editor, previous, revision, shell, tool, viewport } = request;
    if (isAbortFailure(cause) || !this.isCurrentAnnotationRequest(viewport, revision)) return;
    if (nativeModeChanged) await this.rollbackAnnotationTool(editor, previous);
    if (!this.isCurrentAnnotationRequest(viewport, revision)) return;
    shell.annotationToolbar?.setTool(previous, editor.erasingInk);
    this.reportAnnotationFailure('change annotation tool', cause, { tool });
  }

  private async rollbackAnnotationTool(
    editor: AnnotationEditor,
    previous: AnnotationTool,
  ): Promise<void> {
    try {
      await editor.setTool(previous);
    } catch (rollbackCause) {
      console.error('[abyss-documents] Failed to roll back PDF annotation tool', {
        previous,
        rollbackCause,
      });
    }
  }

  private isCurrentAnnotationRequest(viewport: DocumentViewport, revision: number): boolean {
    return this.viewport === viewport && this.annotationToolRequestRevision === revision;
  }

  private runAnnotationHistory(action: 'redo' | 'undo'): Promise<void> {
    if (this.deletingRows.size === 0) return this.applyAnnotationHistory(action);
    const viewport = this.viewport;
    this.deletionQueue = this.deletionQueue.then(async () => {
      if (this.viewport === viewport && !this.lastDeleteFailed)
        await this.applyAnnotationHistory(action);
    });
    return this.deletionQueue;
  }

  private async applyAnnotationHistory(action: 'redo' | 'undo'): Promise<void> {
    if (this.shell?.annotationEditorOpen === true && !this.shell.closeAnnotationEditor()) return;
    const editor = annotationEditorOf(this.viewport);
    if (editor === null) return;
    try {
      await editor[action]();
      if (annotationEditorOf(this.viewport) === editor) this.lastAnnotationFailureKey = null;
    } catch (cause) {
      this.reportAnnotationFailure(`${action} PDF annotation`, cause, { action });
    }
  }

  private containAnnotationAction(operation: Promise<void>): void {
    operation.catch(console.error);
  }

  private reportAnnotationFailure(
    action: string,
    cause: unknown,
    context: Readonly<Record<string, unknown>>,
  ): void {
    const path = this.session?.descriptor.path ?? '';
    const reason = this.reason(cause);
    const key = `${path}\u0000${action}\u0000${reason}`;
    if (key !== this.lastAnnotationFailureKey) {
      new Notice(`Could not ${action}. ${reason}`);
      this.lastAnnotationFailureKey = key;
    }
    console.error('[abyss-documents] Failed to edit PDF annotation', {
      action,
      path,
      ...context,
      cause,
    });
  }

  private toggleSidebar(focus = true): void {
    const shell = this.shell;
    if (shell === null) return;
    if (shell.sidebar?.isOpen === true) shell.closeSidebar();
    else {
      const tab = shell.sidebar?.activeTab ?? shell.features.tabs[0];
      if (tab !== undefined) this.openSidebar(tab, focus);
    }
  }

  private copyImageAction(): ((annotation: DocumentAnnotation) => void) | undefined {
    if (this.session === null) return undefined;
    const action = this.areaImageCallbacks(this.session).onAreaImage;
    if (action === undefined) return undefined;
    return (annotation) => {
      action(annotation, 'copy');
    };
  }

  private areaImageCallbacks(session: DocumentSession): Partial<ReaderSidebarCallbacks> {
    const transfer = this.services.annotationTransfer;
    const doc = this.shell?.root.ownerDocument;
    if (
      doc === undefined ||
      session.annotationCapabilities?.canCopyText !== true ||
      session.renderAreaImage === undefined ||
      transfer?.transferAreaImage === undefined
    )
      return {};
    const render = session.renderAreaImage.bind(session);
    return {
      renderAreaThumbnail: (annotation) => render(annotation, doc, true),
      onAreaImage: (annotation, action) => {
        const file = this.currentFile;
        if (this.session !== session || file === null) return;
        transfer
          .transferAreaImage?.(annotation, file, action, {
            doc,
            render: () => render(annotation, doc),
          })
          .then((result) => {
            this.lastAnnotationFailureKey = null;
            if (result !== null)
              new Notice(
                action === 'insert' ? `Inserted image into ${result.path}` : `Saved ${result.path}`,
              );
          })
          .catch((cause: unknown) => {
            this.reportAnnotationFailure(`${action} image`, cause, {
              annotation: annotationIdentity(annotation),
            });
          });
      },
    };
  }

  private areaRenderer(session: DocumentSession): AreaRenderer | undefined {
    const doc = this.shell?.root.ownerDocument;
    if (
      doc === undefined ||
      session.annotationCapabilities?.canCopyText !== true ||
      session.renderAreaImage === undefined
    )
      return undefined;
    const render = session.renderAreaImage.bind(session);
    return async (annotation) => {
      if (this.session !== session) throw new Error('The PDF changed.');
      const blob = await render(annotation, doc);
      if (!Object.is(this.session, session)) throw new Error('The PDF changed.');
      return blob;
    };
  }

  private savedMark({
    id,
    pageIndex,
    continuationOf,
  }: AnnotationDragTarget): DocumentAnnotation | null {
    const rows = this.visibleAnnotationRows().filter(
      ({ annotation: { anchor } }) =>
        pageIndex === null || (anchor.kind === 'fixed-page' && anchor.pageIndex === pageIndex),
    );
    const row = projectionRowForIdentity(rows, id);
    // Incomplete spans have individual rows. Prefer that row if it exists.
    if (
      row === undefined &&
      continuationOf !== undefined &&
      this.annotationsLoadedFor === this.session
    )
      return this.savedMark(continuationOf);
    return row !== undefined && !isProvisionalRow(row) && isTransferableAnnotation(row.annotation)
      ? row.annotation
      : null;
  }

  private preparePageDrag(
    target: AnnotationDragTarget,
    session: DocumentSession & AnnotationListingSession,
    shell: ReaderShell,
  ): ((data: DataTransfer) => boolean) | null {
    if (this.session !== session || this.currentAnnotationTool !== 'select') return null;
    if (this.annotationsLoadedFor !== session && this.annotationsLoadingFor !== session)
      this.loadAnnotations(session, shell);
    return (data) => {
      if (this.session !== session || this.shell !== shell) return false;
      const mark = this.savedMark(target);
      if (mark === null) return this.deferPageDrag(target, session, shell, data);
      const actions = this.annotationTransferCallbacks(session);
      try {
        actions.onAnnotationTransfer?.(mark, data);
        return true;
      } catch (cause) {
        actions.onAnnotationTransferFailure?.(mark, cause);
        return false;
      }
    };
  }

  private deferPageDrag(
    target: AnnotationDragTarget,
    session: DocumentSession & AnnotationListingSession,
    shell: ReaderShell,
    data: DataTransfer,
  ): boolean {
    const transfer = this.services.annotationTransfer;
    const file = this.currentFile;
    if (file === null || transfer?.deferDrop === undefined) return false;
    data.setData('text/plain', '');
    transfer.deferDrop(data, shell.root.ownerDocument, {
      file,
      resolve: async () => {
        await this.annotationListing;
        if (this.session !== session) throw new Error('The PDF changed.');
        await this.ensureAnnotationsLoaded(session, shell);
        const mark = this.savedMark(target);
        if (mark === null) throw new Error('Save the PDF annotation before dragging it.');
        return transferableAnnotation(session, mark);
      },
      renderArea: this.areaRenderer(session),
    });
    return true;
  }

  private annotationTransferCallbacks(session: DocumentSession): Partial<ReaderSidebarCallbacks> {
    const transfer = this.services.annotationTransfer;
    const file = this.currentFile;
    if (transfer === undefined || file === null) return {};
    return {
      ...this.areaImageCallbacks(session),
      canCopyText: session.annotationCapabilities?.canCopyText === true,
      onAnnotationCopy: (annotation, kind) => {
        if (
          this.session !== session ||
          (kind === 'quote' && session.annotationCapabilities?.canCopyText !== true)
        )
          return;
        const safe = transferableAnnotation(session, annotation);
        const area = annotation.type === 'area' ? this.areaRenderer(session) : undefined;
        const extra: [AreaRenderer] | [] = area === undefined ? [] : [area];
        if (kind === 'insert') {
          transfer.insertAnnotationIntoActiveMarkdown(
            safe,
            file,
            this.shell?.root.ownerDocument,
            ...extra,
          );
          return;
        }
        const doc = this.shell?.root.ownerDocument;
        const copy = {
          annotation: () => transfer.copyAnnotation(safe, file, doc, ...extra),
          quote: () => transfer.copyAnnotationQuote(safe, file, doc),
          link: () => transfer.copyAnnotationLink(safe, file, doc),
        }[kind]();
        copy.catch((cause: unknown) => {
          this.reportAnnotationFailure('copy annotation', cause, {
            annotation: annotationIdentity(annotation),
          });
        });
      },
      onAnnotationTransfer: (annotation, dataTransfer) => {
        if (this.session !== session) return;
        const safe = transferableAnnotation(session, annotation);
        applyAnnotationTransfer(dataTransfer, transfer.build(safe, file));
        const doc = this.shell?.root.ownerDocument;
        if (doc !== undefined && annotation.type === 'area') {
          transfer.deferDrop?.(dataTransfer, doc, {
            file,
            resolve: async () => safe,
            renderArea: this.areaRenderer(session),
          });
        }
      },
      onAnnotationTransferFailure: (annotation, cause) => {
        this.reportAnnotationFailure('drag PDF annotation', cause, {
          annotation: annotationIdentity(annotation),
        });
      },
    };
  }

  private previewOptions(
    session: DocumentSession,
    shell: ReaderShell,
    resume?: DocumentLocation,
  ): ReaderSidebarCallbacks['previews'] {
    if (!shell.features.tabs.includes('previews') || session.renderPagePreview === undefined)
      return undefined;
    return {
      count: session.descriptor.pageCount,
      initialPage:
        resume === undefined
          ? this.currentPageIndex
          : destinationFor(resume, session.descriptor.pageCount).target,
      render: session.renderPagePreview.bind(session),
      navigate: (pageIndex) => {
        if (
          this.session === session &&
          this.shell === shell &&
          shell.features.tabs.includes('previews')
        )
          this.navigateToLocation({ pageIndex });
      },
    };
  }

  private openSidebar(tab: ReaderSidebarTab, focus = true, resume?: DocumentLocation): void {
    const shell = this.shell;
    const session = this.session;
    const viewport = this.viewport;
    if (shell === null || session === null || viewport === null) return;
    if (!shell.features.tabs.includes(tab)) return;
    const callbacks: ReaderSidebarCallbacks = {
      previews: this.previewOptions(session, shell, resume),
      annotationReadOnly: this.annotationInteractionController === null,
      ...annotationColorLabels(this.annotationPalette()),
      onClose: () => {
        viewport.setSearchVisible?.(false);
        this.cancelAnnotationActivation();
      },
      onAnnotationNavigate: (location) => {
        this.navigateToLocation(location);
      },
      beforeAnnotationSelect: () => {
        this.cancelAnnotationActivation();
        return shell.closeAnnotationEditor();
      },
      onAnnotationSelect: (activation) => {
        this.selectAndNavigateToAnnotation(activation.nativeId, activation.location);
      },
      onAnnotationActivate: (activation) => {
        if (activation.action === 'delete') {
          this.queueAnnotationDeletion(viewport, shell, activation);
          return;
        }
        this.selectedAnnotationNativeId = activation.nativeId;
        this.activateAnnotation(viewport, activation);
      },
      ...this.annotationTransferCallbacks(session),
      onTabChange: (nextTab) => {
        viewport.setSearchVisible?.(nextTab === 'search');
        if (nextTab !== 'annotations') this.cancelAnnotationActivation();
        if (nextTab === 'outline' && this.session === session && this.shell === shell)
          this.loadOutline(session, shell);
        if (nextTab === 'annotations' && this.session === session && this.shell === shell)
          this.loadAnnotations(session, shell);
      },
      onOutlineNavigate: (location, label) => {
        this.navigateToLocation(location, {
          onArrive: () => {
            viewport.indicateLocation?.(location, { label });
            this.updateReadingPosition(shell, location);
          },
        });
      },
      searchPath: () =>
        this.session === session && this.viewport === viewport
          ? session.descriptor.path
          : undefined,
      onSearchNavigate: (hit) => {
        if (shell.sidebar?.documentSearch?.active === true) {
          if (this.session === session && this.viewport === viewport)
            this.navigateDocumentHit(hit, shell);
          return;
        }
        this.navigateSearchResult(hit);
      },
      onSearchQuery: (query) => {
        if (this.viewport !== viewport) return;
        this.currentSearchQuery = query.trim();
        viewport.search?.(this.currentSearchQuery);
      },
    };
    shell.openSidebar(tab, callbacks, focus);
    viewport.setSearchVisible?.(tab === 'search');
    this.syncSidebar(shell, session, tab);
  }

  private syncSidebar(shell: ReaderShell, session: DocumentSession, tab: ReaderSidebarTab): void {
    shell.sidebar?.outlinePanel?.setCurrentLocation(this.readingPosition);
    if (tab === 'outline') this.loadOutline(session, shell);
    if (tab === 'annotations') {
      this.loadAnnotations(session, shell);
      this.applyAnnotationSelection(shell);
    }
  }

  private showAnnotationLoading(shell: ReaderShell): void {
    if (this.annotationProjection.snapshot().length === 0)
      shell.sidebar?.annotationsPanel?.setLoading();
  }

  private loadAnnotations(session: DocumentSession, shell: ReaderShell): void {
    const panel = shell.sidebar?.annotationsPanel;
    if (!hasAnnotationListing(session)) {
      panel?.setProjectedAnnotations(this.visibleAnnotationRows());
      return;
    }
    this.annotationIntentFor = session;
    if (this.annotationProjection.snapshot().length > 0) this.renderAnnotationProjection(shell);
    if (this.requestPendingVerifiedAnnotations(session, shell)) return;
    if (this.hydrateLoadedAnnotations(session, shell)) return;
    if (Object.is(this.annotationsLoadingFor, session)) return;
    this.startAnnotationLoad(session, shell);
  }

  private startAnnotationLoad(
    session: DocumentSession & AnnotationListingSession,
    shell: ReaderShell,
  ): void {
    this.annotationAbort?.abort();
    const abort = new AbortController();
    this.annotationAbort = abort;
    this.annotationsLoadingFor = session;
    this.showAnnotationLoading(shell);
    const confirmedRevision = this.confirmedAnnotationRevision();
    this.annotationListing = this.loadAnnotationData(session, abort.signal)
      .then((annotations) => {
        if (this.session !== session || this.shell !== shell || abort.signal.aborted) return;
        this.annotationsLoadingFor = null;
        this.annotationsLoadedFor = session;
        this.acceptVerifiedAnnotations(annotations, shell, confirmedRevision);
      })
      .catch((cause: unknown) => {
        if (
          abort.signal.aborted ||
          isAbortFailure(cause) ||
          this.session !== session ||
          this.shell !== shell
        )
          return;
        this.annotationsLoadingFor = null;
        shell.sidebar?.annotationsPanel?.setUnavailable();
        console.error('[abyss-documents] Failed to extract PDF annotations', {
          path: session.descriptor.path,
          page: annotationFailurePage(cause) ?? this.currentPageIndex + 1,
          cause,
        });
      });
  }

  private async ensureAnnotationsLoaded(
    session: DocumentSession & AnnotationListingSession,
    shell: ReaderShell,
  ): Promise<readonly DocumentAnnotation[]> {
    this.annotationIntentFor = session;
    const refreshed = await this.waitForPendingVerifiedAnnotations(session, shell);
    if (refreshed !== null) return refreshed;
    if (Object.is(this.annotationsLoadedFor, session)) return this.currentAnnotations;
    return this.loadCurrentAnnotationData(session, shell);
  }

  private async loadCurrentAnnotationData(
    session: DocumentSession & AnnotationListingSession,
    shell: ReaderShell,
  ): Promise<readonly DocumentAnnotation[]> {
    this.annotationAbort?.abort();
    const abort = new AbortController();
    this.annotationAbort = abort;
    this.annotationsLoadingFor = session;
    this.showAnnotationLoading(shell);
    const confirmedRevision = this.confirmedAnnotationRevision();
    let annotations: readonly DocumentAnnotation[];
    try {
      annotations = await this.loadAnnotationData(session, abort.signal);
    } catch (cause) {
      if (this.annotationAbort === abort && !abort.signal.aborted) {
        this.annotationsLoadingFor = null;
        shell.sidebar?.annotationsPanel?.setUnavailable();
      }
      throw cause;
    }
    if (this.session !== session || this.shell !== shell || abort.signal.aborted)
      throw new DOMException('Annotation link resolution was superseded.', 'AbortError');
    this.annotationsLoadingFor = null;
    this.annotationsLoadedFor = session;
    return this.acceptVerifiedAnnotations(annotations, shell, confirmedRevision);
  }

  private requestPendingVerifiedAnnotations(session: DocumentSession, shell: ReaderShell): boolean {
    if (!this.hasPendingVerifiedAnnotations(session)) return false;
    this.verifiedAnnotationFailureCause = null;
    this.verifiedAnnotationFailedMarker = null;
    this.showAnnotationLoading(shell);
    void this.awaitVerifiedAnnotationRefresh(session).catch((cause: unknown) => {
      const marker = this.verifiedAnnotationMarker;
      if (marker !== null) this.reportVerifiedAnnotationRefreshFailure(marker, cause);
    });
    return true;
  }

  private hydrateLoadedAnnotations(session: DocumentSession, shell: ReaderShell): boolean {
    if (!Object.is(this.annotationsLoadedFor, session)) return false;
    shell.sidebar?.annotationsPanel?.setProjectedAnnotations(this.visibleAnnotationRows());
    shell.sidebar?.annotationsPanel?.setCurrentPage(this.currentPageIndex);
    this.applyAnnotationSelection(shell);
    return true;
  }

  private async waitForPendingVerifiedAnnotations(
    session: DocumentSession,
    shell: ReaderShell,
  ): Promise<readonly DocumentAnnotation[] | null> {
    if (!this.hasPendingVerifiedAnnotations(session)) return null;
    this.verifiedAnnotationFailureCause = null;
    this.verifiedAnnotationFailedMarker = null;
    this.showAnnotationLoading(shell);
    await this.awaitVerifiedAnnotationRefresh(session);
    if (!Object.is(this.session, session) || !Object.is(this.shell, shell))
      throw new DOMException('Annotation link resolution was superseded.', 'AbortError');
    return this.currentAnnotations;
  }

  private async loadAnnotationData(
    session: DocumentSession & AnnotationListingSession,
    signal: AbortSignal,
  ): Promise<readonly DocumentAnnotation[]> {
    if (session.liveAnnotations === true) {
      const live: DocumentAnnotation[] = [];
      await session.listAnnotations(signal, (batch) => {
        live.push(...batch);
      });
      return live;
    }
    return this.loadCachedAnnotations(session, signal);
  }
  private async loadCachedAnnotations(
    session: DocumentSession & AnnotationListingSession,
    signal: AbortSignal,
  ): Promise<readonly DocumentAnnotation[]> {
    const trackingTestFault = this.annotationLoadTestFault !== null;
    if (trackingTestFault) this.annotationLoadTestSnapshotState.loadsStarted += 1;
    try {
      const path = session.descriptor.path;
      const fingerprint = session.annotationCacheKey ?? session.descriptor.fingerprint;
      const { annotations: cached, generation: cacheGeneration } = await this.readAnnotationCache(
        path,
        fingerprint,
        signal,
      );
      this.throwIfAnnotationCancelled(signal);
      if (cached !== null && cached !== undefined) return cached;
      await this.applyAnnotationExtractionTestFault(signal);
      const annotations: DocumentAnnotation[] = [];
      await session.listAnnotations(signal, (batch) => {
        annotations.push(...batch);
      });
      this.throwIfAnnotationCancelled(signal);
      try {
        await this.annotationCache?.write(
          {
            documentPath: path,
            fingerprint,
            annotations,
          },
          cacheGeneration,
        );
      } catch (cause) {
        console.error('[abyss-documents] Annotation cache write failed', { path, cause });
      }
      return annotations;
    } catch (cause) {
      if (trackingTestFault) this.annotationLoadTestSnapshotState.loadsFailed += 1;
      throw cause;
    } finally {
      if (trackingTestFault) this.annotationLoadTestSnapshotState.loadsSettled += 1;
    }
  }

  private async readAnnotationCache(
    path: string,
    fingerprint: string,
    signal: AbortSignal,
  ): Promise<{
    readonly annotations: readonly DocumentAnnotation[] | null | undefined;
    readonly generation: number | undefined;
  }> {
    let generation = this.annotationCache?.generation(path);
    try {
      if (this.annotationLoadTestFault?.cacheRead === 'fail') {
        this.annotationLoadTestSnapshotState.cacheReadFaults += 1;
        throw new Error('Injected annotation cache read failure.');
      }
      return {
        annotations: await this.annotationCache?.read(path, fingerprint, generation),
        generation,
      };
    } catch (cause) {
      if (cause instanceof StaleAnnotationCacheReadError) {
        this.throwIfAnnotationCancelled(signal);
        generation = this.annotationCache?.generation(path);
      } else console.error('[abyss-documents] Annotation cache read failed', { path, cause });
      return { annotations: null, generation };
    }
  }

  private throwIfAnnotationCancelled(signal: AbortSignal): void {
    if (signal.aborted) throw new DOMException('Annotation loading was cancelled.', 'AbortError');
  }

  private async applyAnnotationExtractionTestFault(signal: AbortSignal): Promise<void> {
    const fault = this.annotationLoadTestFault;
    if (fault === null) return;
    const delay = fault.extractionDelayMs ?? 0;
    if (delay > 0) await abortableDelay(delay, signal);
    this.throwIfAnnotationCancelled(signal);
    if (fault.extractionFailure === true) {
      this.annotationLoadTestSnapshotState.extractionFaults += 1;
      throw new Error('Injected annotation extraction failure.');
    }
  }

  private loadOutline(session: DocumentSession, shell: ReaderShell): void {
    if (session.getOutline === undefined) return;
    if (this.outlineLoadedFor === session || this.outlineLoadingFor === session) return;
    this.outlineLoadingFor = session;
    void session
      .getOutline()
      .then((items) => {
        if (this.session !== session || this.shell !== shell) return;
        this.outlineLoadingFor = null;
        this.outlineLoadedFor = session;
        shell.sidebar?.outlinePanel?.render(items);
        shell.sidebar?.outlinePanel?.setCurrentLocation(this.readingPosition);
      })
      .catch((cause: unknown) => {
        if (this.session !== session || this.shell !== shell) return;
        this.outlineLoadingFor = null;
        shell.sidebar?.outlinePanel?.render([]);
        new Notice(`Could not load document outline. ${this.reason(cause)}`);
        console.error('[abyss-documents] Failed to load PDF outline', {
          path: session.descriptor.path,
          cause,
        });
      });
  }

  private navigateDocumentHit(hit: SearchHit, shell: ReaderShell): void {
    const pageIndex = hit.pageIndex;
    if (pageIndex === undefined) {
      const annotation = hit.passage?.annotation;
      if (annotation === undefined) this.navigateSearchResult(hit);
      else
        this.resolveAnnotationLink({ id: annotation }).catch((cause: unknown) => {
          this.navigationError(cause);
        });
      return;
    }
    const id = shell.sidebar?.documentSearch?.annotation(hit.id) ?? hit.passage?.annotation;
    if (id === undefined) {
      this.navigateTo(pageIndex, hit.preview, hit.passage);
      return;
    }
    void this.resolveAnnotationLink({ page: pageIndex + 1, id }).catch(() => {
      if (this.shell === shell) this.navigateToLocation({ pageIndex });
    });
  }

  private navigateSearchResult(hit: SearchHit): void {
    const viewport = this.viewport;
    if (viewport === null) return;
    this.beginNavigation();
    this.pendingNavigationPageIndex = null;
    this.navigationPageIndex = this.currentPageIndex;
    this.selectSearchResult(viewport, hit).catch((cause: unknown) => {
      console.error('[abyss-documents] Failed to contain PDF search selection', { cause });
    });
  }

  private async selectSearchResult(viewport: DocumentViewport, hit: SearchHit): Promise<void> {
    const revision = this.navigationRequestRevision;
    try {
      await viewport.selectSearchHit?.(hit, this.currentSearchQuery);
    } catch (cause) {
      if (
        this.viewport !== viewport ||
        revision !== this.navigationRequestRevision ||
        isAbortFailure(cause)
      )
        return;
      new Notice(`Could not select search result. ${this.reason(cause)}`);
      console.error('[abyss-documents] Failed to select PDF search result', {
        hitId: hit.id,
        cause,
      });
    } finally {
      this.finishNavigation(revision);
    }
  }

  private navigateToInput(
    intent: Extract<ReaderShellIntent, { type: 'go-to-page' | 'go-to-fraction' }>,
  ): void {
    if (intent.type === 'go-to-page') this.navigateTo(intent.pageIndex);
    else this.navigatePassage('fraction', intent.fraction);
  }
  private navigateTo(pageIndex: number, snippet?: string, passage?: Passage): void {
    this.navigateToLocation(
      { pageIndex },
      {
        onArrive: () => {
          if (snippet !== undefined && snippet.trim().length > 0 && this.shell !== null)
            revealDocumentHit(this.shell.documentHost, pageIndex + 1, snippet, passage);
        },
      },
    );
  }

  private navigatePassage(action: 'fraction' | 'turn', value: number): void {
    const direction = value === 1 ? 1 : -1;
    const pending =
      action === 'fraction'
        ? this.viewport?.goToFraction?.(value)
        : this.viewport?.turn?.(direction);
    void Promise.resolve(pending).catch((cause: unknown) => {
      this.navigationError(cause);
    });
  }
  private navigationError(cause: unknown): void {
    if (isAbortFailure(cause)) return;
    console.error('[abyss-documents] Book navigation failed', { cause });
    new Notice('Could not open that passage.');
  }
  private navigateRelative(direction: -1 | 1): void {
    if (this.viewport?.turn !== undefined) {
      this.navigatePassage('turn', direction);
      return;
    }
    const target = adjacentPage(
      this.currentLayout,
      this.navigationPageIndex,
      direction,
      this.viewport?.pageCount ?? 0,
    );
    if (target !== null) this.navigateTo(target);
  }

  private visibleAnnotationRows(): readonly AnnotationProjectionRow[] {
    const rows = this.annotationProjection.snapshot();
    return this.deletingRows.size === 0
      ? rows
      : rows.filter((row) => !this.deletingRows.has(row.key));
  }

  private queueAnnotationDeletion(
    viewport: DocumentViewport,
    shell: ReaderShell,
    activation: AnnotationPanelActivation,
  ): void {
    const { rowId } = activation;
    if (this.viewport !== viewport || this.deletingRows.has(rowId)) return;
    // Keep the full projection available to the adapter while hiding pending rows from the list.
    this.deletingRows.add(rowId);
    shell.sidebar?.annotationsPanel?.setProjectedAnnotations(this.visibleAnnotationRows());
    this.deletionQueue = this.deletionQueue
      .then(() => {
        this.lastDeleteFailed = false;
        return this.performAnnotationDeletion(viewport, activation);
      })
      .catch((cause: unknown) => {
        this.lastDeleteFailed = true;
        if (this.viewport === viewport)
          this.reportAnnotationFailure('delete PDF annotation', cause, {
            annotation: activation.nativeId,
          });
      })
      .finally(() => {
        this.deletingRows.delete(rowId);
        if (this.viewport !== viewport) return;
        shell.sidebar?.annotationsPanel?.setProjectedAnnotations(this.visibleAnnotationRows());
        this.resumeAutomaticSaveAfterInteraction();
      });
  }

  private deletableRow(rowId: string): AnnotationProjectionRow {
    const row = this.annotationProjection.snapshot().find((candidate) => candidate.key === rowId);
    if (row === undefined || !row.writable || !row.annotation.capabilities.deletion.available)
      throw new Error('The annotation is no longer editable.');
    return row;
  }

  private async performAnnotationDeletion(
    viewport: DocumentViewport,
    activation: AnnotationPanelActivation,
  ): Promise<void> {
    const controller = this.annotationInteractionController;
    const interaction = annotationInteractionOf(viewport);
    if (controller === null || interaction === null || this.viewport !== viewport) return;
    if (interaction.hasUncommittedInteraction === true)
      await interaction.waitForInteraction?.(new AbortController().signal);
    // Saving can replace a temporary editor ID with a PDF object reference. The row key survives.
    const row = this.deletableRow(activation.rowId);
    // During a mode switch an editor on the current page can temporarily have no visible bounds.
    if (
      activation.location.pageIndex !== this.currentPageIndex &&
      interaction.resolveAnnotationAnchor?.(row.nativeId) == null
    )
      await new Promise<void>((resolve, reject) => {
        this.navigateToLocation(activation.location, {
          onArrive: resolve,
          onFailure: () => {
            reject(new Error('Could not reach the annotation page.'));
          },
          retainAnnotationActivation: true,
        });
      });
    // A closing tab has no layout. Keep the original card position as the native focus fallback.
    const source = {
      kind: 'sidebar',
      rowId: row.key,
      clientPosition: activation.clientPosition,
    } as const;
    if (!(await controller.deleteFromSidebar(row.nativeId, source, row.annotation)))
      throw new Error('The annotation could not be removed. Try again.');
    this.lastAnnotationFailureKey = null;
  }

  private activateAnnotation(
    viewport: DocumentViewport,
    activation: AnnotationPanelActivation,
  ): void {
    const shell = this.shell;
    if (shell === null) return;
    this.cancelAnnotationActivation();
    const abort = new AbortController();
    this.annotationActivationAbort = abort;
    this.navigateToAnnotation(activation, {
      onArrive: () => {
        const interactionController =
          this.viewport === viewport && this.shell === shell
            ? this.annotationInteractionController
            : null;
        if (abort.signal.aborted) {
          this.finishAnnotationActivation(abort);
          return;
        }
        if (interactionController === null) {
          viewport.indicateAnnotation?.(activation.nativeId);
          this.openReadOnlyAnnotationActivation(shell, activation, abort);
          return;
        }
        interactionController.selectAnnotation(activation.nativeId);
        const resolved = shell.resolveAnnotationActivation(activation.rowId);
        void interactionController
          .activateAnnotation(activation.nativeId, {
            clientPosition: resolved?.clientPosition,
            kind: 'sidebar',
            rowId: resolved?.rowId,
            signal: abort.signal,
          })
          .then((result) => {
            if (
              result === 'editable' &&
              !abort.signal.aborted &&
              this.shell === shell &&
              activation.action !== undefined
            )
              shell.applySidebarAction(activation.rowId, activation.action);
          })
          .catch((cause: unknown) => {
            if (!abort.signal.aborted && !isAbortFailure(cause))
              this.reportAnnotationFailure('open PDF annotation', cause, {
                annotation: annotationIdentity(activation.annotation),
              });
            return 'cancelled' as const;
          })
          .finally(() => {
            this.finishAnnotationActivation(abort);
          });
      },
      onFailure: () => {
        this.finishAnnotationActivation(abort);
      },
      retainAnnotationActivation: true,
    });
  }

  private openReadOnlyAnnotationActivation(
    shell: ReaderShell,
    activation: AnnotationPanelActivation,
    abort: AbortController,
  ): void {
    if (abort.signal.aborted || this.shell !== shell) {
      this.finishAnnotationActivation(abort);
      return;
    }
    const resolved = shell.resolveAnnotationActivation(activation.rowId);
    if (resolved === null) {
      this.finishAnnotationActivation(abort);
      return;
    }
    if (!sameDocumentLocation(activation.location, resolved.location)) {
      this.finishAnnotationActivation(abort);
      return;
    }
    const { annotation, clientPosition: position } = resolved;
    shell.openAnnotationEditor(
      {
        target: { kind: 'readonly', annotation },
        palette: this.annotationPalette(),
        color: annotation.color ?? undefined,
        position,
        onCreate: () => 'dismissed',
        onUpdate: () => false,
        onDelete: () => false,
        onClose: () => undefined,
      },
      { preserveResolvedRow: true, sidebarInvokerRowId: resolved.rowId },
    );
    this.finishAnnotationActivation(abort);
  }

  private cancelAnnotationActivation(resumeAutomaticSave = true): void {
    // A native delete also clears selection. Only a pending activation owns a save
    // barrier here. Otherwise editor close resumes saving after its paint frames.
    if (this.annotationActivationAbort === null) return;
    this.annotationActivationAbort.abort();
    this.annotationActivationAbort = null;
    if (resumeAutomaticSave) this.resumeAutomaticSaveAfterInteraction();
  }

  private finishAnnotationActivation(abort: AbortController): void {
    if (this.annotationActivationAbort !== abort) return;
    this.annotationActivationAbort = null;
    this.resumeAutomaticSaveAfterInteraction();
  }

  private navigateToAnnotation(
    activation: AnnotationPanelActivation,
    options: NavigationOptions,
  ): void {
    const host = this.shell?.documentHost;
    const rect = annotationInteractionOf(this.viewport)?.resolveAnnotationAnchor?.(
      activation.nativeId,
    );
    if (
      this.activeNavigation === null &&
      this.pendingNavigationPageIndex === null &&
      isFullyVisible(rect, host)
    ) {
      this.linkRequest++;
      this.cancelPendingAnnotationSelectionRetry();
      options.onArrive?.();
      return;
    }
    this.navigateToLocation(activation.location, options);
  }

  private finishNavigation(revision: number): void {
    if (this.activeNavigation === revision) this.activeNavigation = null;
  }

  private beginNavigation(options: NavigationOptions = {}): number {
    const revision = ++this.navigationRequestRevision;
    this.linkRequest++;
    this.activeNavigation = revision;
    this.cancelPendingAnnotationSelectionRetry();
    if (options.retainAnnotationActivation !== true) {
      this.cancelAnnotationActivation();
      this.annotationInteractionController?.invalidate('navigation');
    }
    return revision;
  }

  private navigateToLocation(location: DocumentLocation, options: NavigationOptions = {}): void {
    const { annotationSelectionRetry, onArrive, onFailure } = options;
    const revision = this.beginNavigation(options);
    const viewport = this.viewport;
    const shell = this.shell;
    if (viewport === null || shell === null || cannotNavigate(location, viewport.pageCount)) {
      this.activeNavigation = null;
      onFailure?.();
      return;
    }
    const { target, destination } = destinationFor(location, viewport.pageCount);
    this.navigationPageIndex = target;
    this.pendingNavigationPageIndex = target === this.currentPageIndex ? null : target;
    if (annotationSelectionRetry !== undefined) {
      this.startPendingAnnotationSelectionRetry(
        viewport,
        shell,
        target,
        annotationSelectionRetry.nativeId,
      );
    }
    const navigation =
      options.passive === true && viewport.restoreReadingAnchor !== undefined
        ? viewport.goTo(destination, { passive: true })
        : viewport.goTo(destination);
    void navigation
      .then(() => {
        this.finishNavigation(revision);
        if (this.viewport === viewport && revision === this.navigationRequestRevision) onArrive?.();
        else onFailure?.();
      })
      .catch((cause: unknown) => {
        this.handleNavigationFailure({
          cause,
          onFailure,
          revision,
          shell,
          target,
          viewport,
        });
      });
  }

  private handleNavigationFailure(context: NavigationFailureContext): void {
    const { cause, onFailure, revision, shell, target, viewport } = context;
    this.finishNavigation(revision);
    const isCurrentRequest =
      this.viewport === viewport && revision === this.navigationRequestRevision;
    if (!isCurrentRequest || isAbortFailure(cause)) {
      if (isCurrentRequest && this.pendingNavigationPageIndex === target) {
        this.navigationPageIndex = this.currentPageIndex;
        this.pendingNavigationPageIndex = null;
        shell.toolbar.setCurrentPage(this.currentPageIndex);
      }
      if (isCurrentRequest) this.cancelPendingAnnotationSelectionRetry();
      onFailure?.();
      return;
    }
    if (this.pendingNavigationPageIndex === target) {
      this.navigationPageIndex = this.currentPageIndex;
      this.pendingNavigationPageIndex = null;
    }
    shell.toolbar.setCurrentPage(this.currentPageIndex);
    this.reportNavigationFailure(shell, cause, target);
    this.cancelPendingAnnotationSelectionRetry();
    onFailure?.();
  }
  private reportNavigationFailure(shell: ReaderShell, cause: unknown, target: number): void {
    if (shell.features.reflow === true) {
      this.navigationError(cause);
      return;
    }
    const reason = this.reason(cause);
    new Notice(`Could not go to page ${target + 1}. ${reason}`);
    console.error('[abyss-documents] Failed to navigate PDF page', {
      pageIndex: target,
      cause,
    });
  }

  private startPendingAnnotationSelectionRetry(
    viewport: DocumentViewport,
    shell: ReaderShell,
    pageIndex: number,
    nativeId: string,
  ): void {
    const pending: PendingAnnotationSelectionRetry = {
      attempts: 0,
      nativeId,
      pageIndex,
      shell,
      timeoutId: 0,
      viewport,
    };
    pending.timeoutId = shell.root.win.setTimeout(() => {
      if (this.pendingAnnotationSelectionRetry === pending)
        this.pendingAnnotationSelectionRetry = null;
    }, ANNOTATION_SELECTION_RETRY_TIMEOUT_MS);
    this.pendingAnnotationSelectionRetry = pending;
  }

  private retryPendingAnnotationSelection(
    viewport: DocumentViewport,
    shell: ReaderShell,
    pageIndex: number,
  ): void {
    const pending = this.pendingAnnotationSelectionRetry;
    if (!this.isCurrentAnnotationSelectionRetry(pending, viewport, shell, pageIndex)) return;
    pending.attempts += 1;
    const selected =
      this.annotationInteractionController?.selectAnnotation(pending.nativeId) ??
      viewport.indicateAnnotation?.(pending.nativeId) ??
      false;
    if (selected || pending.attempts >= ANNOTATION_SELECTION_RETRY_LIMIT)
      this.cancelPendingAnnotationSelectionRetry();
  }

  private isCurrentAnnotationSelectionRetry(
    pending: PendingAnnotationSelectionRetry | null,
    viewport: DocumentViewport,
    shell: ReaderShell,
    pageIndex: number,
  ): pending is PendingAnnotationSelectionRetry {
    return (
      pending?.viewport === viewport &&
      pending.shell === shell &&
      pending.pageIndex === pageIndex &&
      this.viewport === viewport &&
      this.shell === shell
    );
  }

  private cancelPendingAnnotationSelectionRetry(): void {
    const pending = this.pendingAnnotationSelectionRetry;
    this.pendingAnnotationSelectionRetry = null;
    if (pending !== null) pending.shell.root.win.clearTimeout(pending.timeoutId);
  }

  private setScale(scale: ReaderScale): void {
    const viewport = this.viewport;
    const shell = this.shell;
    if (viewport === null || shell === null) return;
    this.annotationInteractionController?.invalidate('zoom');
    try {
      viewport.setScale?.(scale);
      shell.toolbar.setScale(scale);
    } catch (cause) {
      new Notice(`Could not change zoom. ${this.reason(cause)}`);
      console.error('[abyss-documents] Failed to change PDF scale', { scale, cause });
    }
  }

  private stepScale(direction: -1 | 1): void {
    const viewport = this.viewport;
    if (viewport === null) return;
    this.annotationInteractionController?.invalidate('zoom');
    try {
      viewport.stepScale?.(direction);
    } catch (cause) {
      new Notice(`Could not change zoom. ${this.reason(cause)}`);
      console.error('[abyss-documents] Failed to step PDF scale', { direction, cause });
    }
  }

  private setLayout(layout: ReaderLayout, persist = true): void {
    const viewport = this.viewport;
    const session = this.session;
    const shell = this.shell;
    if (viewport === null || session === null || shell === null) return;
    this.annotationInteractionController?.invalidate('layout');
    try {
      viewport.setLayout?.(layout);
      this.currentLayout = { ...layout };
      shell.setLayout(layout);
    } catch (cause) {
      new Notice(`Could not change page layout. ${this.reason(cause)}`);
      console.error('[abyss-documents] Failed to change PDF layout', { layout, cause });
      return;
    }

    if (persist) this.persistLayout(layout, shell);
  }
  private persistLayout(layout: ReaderLayout, shell: ReaderShell): void {
    try {
      void Promise.resolve(
        shell.features.reflow === true
          ? this.profileState.updateReflow?.({ layout, scale: this.textScale })
          : this.profileState.updateLayout(layout),
      ).catch((cause: unknown) => {
        this.layoutPersistenceFailure(layout, cause);
      });
    } catch (cause) {
      this.layoutPersistenceFailure(layout, cause);
    }
  }

  private async toggleImageInversion(): Promise<void> {
    const viewport = this.viewport;
    const shell = this.shell;
    if (viewport?.imagesInverted === undefined || shell === null) return;
    viewport.imagesInverted = !viewport.imagesInverted;
    shell.toolbar.imagesInverted = viewport.imagesInverted;
    await this.profileState.updateImageInversion?.(viewport.imagesInverted);
  }

  private setProfile(profile: ReadingProfileId, persist = true): void {
    const viewport = this.viewport;
    const session = this.session;
    const shell = this.shell;
    if (viewport === null || session === null || shell === null) return;
    this.profileService.setCustom(this.profileState.reading.custom);
    try {
      viewport.setReadingColors?.(this.profileService.resolve(profile, shell.obsidianTheme));
      shell.toolbar.imagesInverted = viewport.imagesInverted;
      this.currentProfile = profile;
      shell.toolbar.setProfile(profile);
      shell.root.dataset['readingProfile'] = profile;
    } catch (cause) {
      new Notice(`Could not apply ${profile} profile. ${this.reason(cause)}`);
      console.error('[abyss-documents] Failed to apply PDF reading profile', {
        profile,
        cause,
      });
      return;
    }

    if (!persist) return;
    try {
      void Promise.resolve(this.profileState.updateProfile(profile)).catch((cause: unknown) => {
        this.profilePersistenceFailure(profile, cause);
      });
    } catch (cause) {
      this.profilePersistenceFailure(profile, cause);
    }
  }

  private handleViewportEvent(
    viewport: DocumentViewport,
    shell: ReaderShell,
    event: ViewportEvent,
  ): void {
    if (this.viewport !== viewport || this.shell !== shell) return;
    if (isContextViewportEvent(event)) {
      this.handleContextViewportEvent(viewport, shell, event);
      return;
    }
    if (isAnnotationProjectionEvent(event)) {
      this.queueAnnotationProjectionEvent(viewport, shell, event);
      return;
    }
    if (event.type === 'reading-tap') shell.readingTap(event.count);
    else if (event.type === 'reader-shortcut') this.bookShortcut(event.action);
    else this.handleDisplayEvent(viewport, shell, event);
  }
  private saveTextScale(scale: ReaderScale, shell: ReaderShell): void {
    if (!usesBookLayout(shell.features) || typeof scale !== 'number' || scale === this.textScale)
      return;
    this.textScale = scale;
    this.persistLayout(this.currentLayout, shell);
  }
  private bookShortcut(
    action: Extract<ViewportEvent, { type: 'reader-shortcut' }>['action'],
  ): void {
    if (action === 'search') this.searchDocument();
    else if (action === 'save') {
      if (this.canSaveDocument()) void this.saveDocument().catch(() => undefined);
    } else this.handleToolbarIntent({ type: action });
  }
  private handleDisplayEvent(
    viewport: DocumentViewport,
    shell: ReaderShell,
    event: Exclude<
      ViewportEvent,
      | ContextViewportEvent
      | AnnotationProjectionViewportEvent
      | { type: 'reader-shortcut' | 'reading-tap' }
    >,
  ): void {
    switch (event.type) {
      case 'reading-progress':
        shell.toolbar.setProgress(event.fraction, event.chapter);
        return;
      case 'reader-error':
        console.error('[abyss-documents] Book error', event.cause);
        new Notice(event.message);
        return;
      case 'annotations-updated':
        this.acceptVerifiedAnnotations(event.annotations, shell, this.annotationMutationRevision());
        return;
      case 'page-change':
        this.handlePageChange(viewport, shell, event.pageIndex);
        return;
      case 'scale-change':
        shell.toolbar.setScale(event.scale);
        this.saveTextScale(event.scale, shell);
        return;
      case 'search-results':
        this.handleSearchResults(shell, event.results);
        return;
      case 'annotation-mutation-error':
        this.reportAnnotationFailure(annotationMutationAction(event.action), event.cause, {
          mutation: event.action,
        });
        return;
      case 'render-error':
        return;
    }
  }

  private handleContextViewportEvent(
    viewport: DocumentViewport,
    shell: ReaderShell,
    event: ContextViewportEvent,
  ): void {
    switch (event.type) {
      case 'annotation-layer-rendered':
        this.retryPendingAnnotationSelection(viewport, shell, event.pageIndex);
        return;
      case 'reading-position':
        this.scheduleReadingPosition(shell);
        this.updateReadingPosition(shell, event.location);
        return;
      case 'annotation-select':
        this.handleAnnotationSelection(shell, event.nativeId);
        return;
      case 'geometry-change':
        shell.invalidateAnnotationEditorGeometry();
    }
  }

  private handleAnnotationSelection(shell: ReaderShell, nativeId: string | null): void {
    if (nativeId === null) {
      this.cancelPendingAnnotationSelectionRetry();
      this.cancelAnnotationActivation();
    }
    this.selectedAnnotationNativeId = nativeId;
    shell.closeAnnotationEditor(nativeId === null ? 'click-away' : 'external');
    this.applyAnnotationSelection(shell);
  }

  private applyAnnotationSelection(shell: ReaderShell): void {
    const panel = shell.sidebar?.annotationsPanel;
    if (panel === undefined) return;
    const nativeId = this.selectedAnnotationNativeId;
    if (nativeId === null) {
      panel.clearSelection();
    } else if (!panel.selectAnnotation(nativeId, false)) {
      // Autosave can assign a PDF object ID while the page still uses the editor ID.
      const row = projectionRowForIdentity(this.annotationProjection.snapshot(), nativeId);
      if (row !== undefined && row.nativeId !== nativeId)
        panel.selectAnnotation(row.nativeId, false);
    }
  }

  private queueAnnotationProjectionEvent(
    viewport: DocumentViewport,
    shell: ReaderShell,
    event: AnnotationProjectionViewportEvent,
  ): void {
    this.annotationProjectionEvents.push(
      Object.freeze({ event, revision: this.annotationMutationRevision() }),
    );
    if (this.annotationProjectionFrame !== null) return;
    const owner = shell.root.win;
    this.annotationProjectionFrameWindow = owner;
    this.annotationProjectionFrame = owner.requestAnimationFrame(() => {
      this.annotationProjectionFrame = null;
      this.annotationProjectionFrameWindow = null;
      const events = this.annotationProjectionEvents;
      this.annotationProjectionEvents = [];
      if (this.viewport !== viewport || this.shell !== shell || events.length === 0) return;
      if (!this.annotationProjection.applyViewportBatch(events)) return;
      this.annotationLiveRevision += events.length;
      this.renderAnnotationProjection(shell);
    });
  }

  private cancelAnnotationProjectionBatch(): void {
    if (this.annotationProjectionFrame !== null && this.annotationProjectionFrameWindow !== null)
      this.annotationProjectionFrameWindow.cancelAnimationFrame(this.annotationProjectionFrame);
    this.annotationProjectionFrame = null;
    this.annotationProjectionFrameWindow = null;
    this.annotationProjectionEvents = [];
  }

  private invalidateQueuedAnnotationObservations(identities: Iterable<string>): void {
    if (this.annotationProjectionEvents.length === 0) return;
    const closure = this.annotationProjection.identityClosure(identities);
    this.annotationProjectionEvents = this.annotationProjectionEvents.flatMap((observation) => {
      const retained = withoutViewportObservationIdentities(observation, closure);
      return retained === null ? [] : [retained];
    });
    if (this.annotationProjectionEvents.length === 0) this.cancelAnnotationProjectionBatch();
  }

  private fenceConfirmedAnnotationObservations(confirmedRevision: number): void {
    if (this.annotationProjectionEvents.length === 0) return;
    this.annotationProjectionEvents = this.annotationProjectionEvents.filter(
      (observation) => observation.revision > confirmedRevision,
    );
    if (this.annotationProjectionEvents.length === 0) this.cancelAnnotationProjectionBatch();
  }

  private updateReadingPosition(shell: ReaderShell, location: DocumentLocation): void {
    this.readingPosition = location;
    shell.sidebar?.outlinePanel?.setCurrentLocation(location);
  }

  private handlePageChange(
    viewport: DocumentViewport,
    shell: ReaderShell,
    pageIndex: number,
  ): void {
    this.currentPageIndex = Math.min(
      Math.max(0, viewport.pageCount - 1),
      Math.max(0, Math.floor(pageIndex)),
    );
    if (
      this.pendingNavigationPageIndex === null ||
      this.currentPageIndex === this.pendingNavigationPageIndex
    ) {
      this.navigationPageIndex = this.currentPageIndex;
      this.pendingNavigationPageIndex = null;
    }
    shell.toolbar.setCurrentPage(this.currentPageIndex);
    shell.sidebar?.previews?.setCurrentPage(this.currentPageIndex);
    if (this.readingPosition.pageIndex !== this.currentPageIndex)
      this.updateReadingPosition(shell, { pageIndex: this.currentPageIndex });
    shell.sidebar?.annotationsPanel?.setCurrentPage(this.currentPageIndex);
    shell.announce(`Page ${this.currentPageIndex + 1} of ${viewport.pageCount}`);
  }

  private renderAnnotationProjection(shell: ReaderShell): void {
    this.currentAnnotations = this.annotationProjection.annotations();
    annotationEditorOf(this.viewport)?.setAnnotationProjection(
      this.annotationProjection.snapshot().map((row) => this.activationDescriptorForRow(row)),
    );
    shell.sidebar?.annotationsPanel?.setProjectedAnnotations(this.visibleAnnotationRows());
    shell.sidebar?.annotationsPanel?.setCurrentPage(this.currentPageIndex);
    this.applyAnnotationSelection(shell);
  }

  private activationDescriptorForRow(row: AnnotationProjectionRow): ProjectedAnnotation {
    const cached = this.activationDescriptors.get(row);
    if (cached !== undefined) return cached;
    const descriptor: ProjectedAnnotation = {
      aliases: [row.provisionalId, ...(row.aliases ?? [])].filter(
        (alias): alias is string => alias !== undefined,
      ),
      annotation: annotationForActivation(row.annotation, row.writable),
      ...(row.runtimeId === undefined ? {} : { editorUid: row.runtimeId }),
      stableId: row.nativeId,
    };
    this.activationDescriptors.set(row, descriptor);
    return descriptor;
  }

  private projectedAnnotationForStableId(stableId: string): DocumentAnnotation | null {
    const id = stableId.trim();
    if (id.length === 0) return null;
    const row = projectionRowForIdentity(this.annotationProjection.snapshot(), id);
    return row === undefined ? null : this.activationDescriptorForRow(row).annotation;
  }

  private acceptVerifiedAnnotations(
    annotations: readonly DocumentAnnotation[],
    shell: ReaderShell,
    confirmedRevision: number,
  ): readonly DocumentAnnotation[] {
    const confirmedDeletionIdentities =
      this.annotationProjection.deletionIdentityClosureConfirmedBy(confirmedRevision);
    if (confirmedDeletionIdentities.size > 0)
      this.invalidateQueuedAnnotationObservations(confirmedDeletionIdentities);
    this.fenceConfirmedAnnotationObservations(confirmedRevision);
    this.annotationProjection.reconcile(annotations, confirmedRevision);
    this.renderAnnotationProjection(shell);
    return this.currentAnnotations;
  }

  private annotationMutationRevision(): number {
    return this.nativeSaveSession?.pendingRevision ?? 0;
  }

  private confirmedAnnotationRevision(): number {
    return this.nativeSaveSession?.committedRevision ?? 0;
  }

  private handleSearchResults(
    shell: ReaderShell,
    results: Extract<ViewportEvent, { readonly type: 'search-results' }>['results'],
  ): void {
    if (shell.sidebar?.documentSearch?.active !== true)
      shell.sidebar?.searchPanel?.setResults(results);
  }

  private handleThemeChange(
    viewport: DocumentViewport,
    shell: ReaderShell,
    theme: ObsidianTheme,
  ): void {
    if (
      this.viewport !== viewport ||
      this.shell !== shell ||
      this.currentProfile !== 'follow-obsidian'
    )
      return;
    try {
      this.applyReadingColors(viewport, shell, theme);
    } catch (cause) {
      console.error('[abyss-documents] Failed to update automatic PDF reading profile', {
        theme,
        cause,
      });
    }
  }

  private initialProfile(): ReadingProfileId {
    const saved = this.profileState.profile;
    return isReadingProfileId(saved) ? saved : 'default';
  }

  private initialLayout(): ReaderLayout {
    const saved = this.profileState.layout;
    return { ...(isReaderLayout(saved) ? saved : DEFAULT_READER_LAYOUT) };
  }

  private layoutPersistenceFailure(layout: ReaderLayout, cause: unknown): void {
    new Notice(`Could not remember page layout. ${this.reason(cause)}`);
    console.error('[abyss-documents] Failed to remember PDF page layout', {
      layout,
      cause,
    });
  }

  private profilePersistenceFailure(profile: ReadingProfileId, cause: unknown): void {
    new Notice(`Could not remember reading profile. ${this.reason(cause)}`);
    console.error('[abyss-documents] Failed to remember PDF reading profile', {
      profile,
      cause,
    });
  }

  private tryCleanup(cleanup: (() => void) | null): Error | undefined {
    if (cleanup === null) return undefined;
    try {
      cleanup();
      return undefined;
    } catch (cause) {
      return this.asError(cause);
    }
  }

  private throwIfCancelled(file: TFile, signal: AbortSignal): void {
    if (signal.aborted) throw this.cancelled(file, signal.reason);
  }

  private cancelled(file: TFile, cause?: unknown): DocumentCancelledError {
    return new DocumentCancelledError(file.path, 'Opening this PDF was cancelled.', cause);
  }

  private asError(cause: unknown): Error {
    return cause instanceof Error
      ? cause
      : new Error(`Unknown reader cleanup failure: ${String(cause)}`);
  }

  private reason(cause: unknown): string {
    if (cause instanceof Error) return cause.message;
    if (typeof cause === 'object' && cause !== null && 'message' in cause) {
      const message = (cause as { readonly message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
    return String(cause);
  }
}

function isNativeEditableSessionFactory(
  session: DocumentSession,
): session is NativeEditableSessionFactory {
  return (
    'createNativeEditableSession' in session &&
    typeof session.createNativeEditableSession === 'function'
  );
}

function isAbortFailure(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'name' in cause &&
    (cause as { readonly name?: unknown }).name === 'AbortError'
  );
}

function annotationFailurePage(cause: unknown): number | null {
  const seen = new Set<unknown>();
  let current = cause;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ('pageNumber' in current) {
      const pageNumber = current.pageNumber;
      if (typeof pageNumber === 'number' && Number.isInteger(pageNumber) && pageNumber >= 1)
        return pageNumber;
    }
    current = 'cause' in current ? current.cause : null;
  }
  return null;
}

function annotationIdentity(annotation: DocumentAnnotation): string {
  return annotation.identity.kind === 'stable'
    ? annotation.identity.id
    : annotation.identity.fingerprint;
}

function sameDocumentLocation(left: DocumentLocation, right: DocumentLocation): boolean {
  return (
    (left.coordinateSpace !== 'text' ||
      (right.coordinateSpace === 'text' &&
        left.address === right.address &&
        left.section === right.section)) &&
    left.pageIndex === right.pageIndex &&
    left.coordinateSpace === right.coordinateSpace &&
    left.x === right.x &&
    left.y === right.y
  );
}

function annotationMutationAction(
  action: Extract<ViewportEvent, { readonly type: 'annotation-mutation-error' }>['action'],
): string {
  if (action === 'open-annotation') return 'open PDF annotation';
  if (action === 'save-comment') return 'save PDF annotation comment';
  if (action === 'delete-comment') return 'delete PDF annotation comment';
  if (action === 'change-style') return 'change PDF text markup style';
  if (action === 'change-color') return 'change PDF annotation color';
  return 'delete PDF annotation';
}

function isAnnotationProjectionEvent(
  event: ViewportEvent,
): event is Extract<ViewportEvent, { readonly type: 'annotation-change' | 'annotation-snapshot' }> {
  return event.type === 'annotation-change' || event.type === 'annotation-snapshot';
}

function isContextViewportEvent(event: ViewportEvent): event is ContextViewportEvent {
  return (
    event.type === 'reading-position' ||
    event.type === 'annotation-layer-rendered' ||
    event.type === 'annotation-select' ||
    event.type === 'geometry-change'
  );
}

function transferableAnnotation(
  session: DocumentSession,
  annotation: DocumentAnnotation,
): DocumentAnnotation {
  if (session.annotationCapabilities?.canCopyText === true) return annotation;
  const { anchor } = annotation;
  if (anchor.kind === 'reflowable-text')
    return {
      ...annotation,
      selectedText: null,
      anchor: { ...anchor, selector: { exact: '', prefix: '', suffix: '' } },
    };
  return annotation.selectedText === null ? annotation : { ...annotation, selectedText: null };
}

function annotationEditorOf(viewport: DocumentViewport | null): AnnotationEditor | null {
  return viewport?.annotationEditor ?? null;
}

function isFullyVisible(rect: DOMRect | null | undefined, host: HTMLElement | undefined): boolean {
  if (rect === null || rect === undefined || host === undefined) return false;
  const bounds = host.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.top >= bounds.top &&
    rect.left >= bounds.left &&
    rect.bottom <= bounds.bottom &&
    rect.right <= bounds.right
  );
}

function annotationInteractionOf(viewport: DocumentViewport | null): AnnotationInteraction | null {
  return viewport?.annotationInteraction ?? null;
}

function isAutomaticSaveReason(reason: SaveReason): boolean {
  return reason === 'autosave' || reason === 'maximum-latency';
}

function retainVisibleReader(root: HTMLElement | undefined): boolean {
  if (root === undefined || root.clientWidth <= 0 || root.clientHeight <= 0) return false;
  root.inert = true;
  root.dataset['retained'] = '';
  return true;
}

function waitForAnnotationEditorCloseOrWake(
  shell: ReaderShell,
  signal: AbortSignal,
  wakeListeners: Set<() => void>,
): Promise<void> {
  if (signal.aborted)
    return Promise.reject(new DOMException('Saving PDF annotations was cancelled.', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    let unregister = (): void => undefined;
    const cleanup = (): void => {
      unregister();
      signal.removeEventListener('abort', onAbort);
      wakeListeners.delete(onWake);
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException('Saving PDF annotations was cancelled.', 'AbortError'));
    };
    const onWake = (): void => {
      cleanup();
      resolve();
    };
    unregister = shell.onAnnotationEditorClose(onWake);
    wakeListeners.add(onWake);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function annotationSelectionProjectionOf(
  viewport: DocumentViewport,
): AnnotationSelectionProjectionViewport | null {
  return 'projectSelectionRects' in viewport && typeof viewport.projectSelectionRects === 'function'
    ? (viewport as AnnotationSelectionProjectionViewport)
    : null;
}

function annotationForActivation(
  annotation: DocumentAnnotation,
  writable: boolean,
): DocumentAnnotation {
  if (writable) return annotation;
  const reason = {
    code: 'document-read-only' as const,
    message: 'This annotation is read-only.',
  };
  const unavailable = { available: false as const, reason };
  return {
    ...annotation,
    capabilities: {
      color: unavailable,
      comment: unavailable,
      conversions: { highlight: unavailable, underline: unavailable },
      deletion: unavailable,
      geometry: unavailable,
      metadata: unavailable,
    },
  };
}

function annotationToolForMode(mode: AnnotationLogicalMode): AnnotationTool {
  if (mode === 'quick-highlight') return 'highlight';
  if (mode === 'ink') return 'ink';
  if (mode === 'freetext') return 'freetext';
  return 'select';
}

function annotationReadOnlyReason(
  session: DocumentSession,
  editor: AnnotationEditor | null,
): string | null {
  const message = session.annotationCapabilities?.readOnlyReason?.message;
  if (message !== undefined && message.length > 0) return message;
  return editor === null || !session.capabilities.has('annotation-write')
    ? 'Annotation editing is not available for this document.'
    : null;
}

function setToolColor(
  editor: AnnotationEditor,
  tool: WritableAnnotationTool,
  color: string,
): Promise<void> {
  if (!isMarkupTool(tool)) return editor.setParameter(annotationColorParameter(tool), color);
  editor.setMarkupColor?.(color);
  return Promise.resolve();
}

function annotationColorParameter(
  tool: Exclude<AnnotationTool, 'select'>,
): 'freetext-color' | 'highlight-color' | 'ink-color' {
  if (tool === 'highlight') return 'highlight-color';
  if (tool === 'ink') return 'ink-color';
  return 'freetext-color';
}

function annotationToolColorDefaults(color: string): Record<WritableAnnotationTool, string> {
  return Object.fromEntries(writableAnnotationTools().map((tool) => [tool, color])) as Record<
    WritableAnnotationTool,
    string
  >;
}

function availableTools(editor: AnnotationEditor | null): readonly WritableAnnotationTool[] {
  if (editor === null) return [];
  return writableAnnotationTools().filter(
    (tool) =>
      (editor.supportedTools?.includes(tool) ?? true) &&
      (!isMarkupTool(tool) || editor.setMarkupColor !== undefined),
  );
}

function writableAnnotationTools(): readonly WritableAnnotationTool[] {
  return ANNOTATION_TOOLS.map(({ tool }) => tool);
}

function annotationColorLabels(
  palette: readonly AnnotationPaletteEntry[],
): Pick<ReaderSidebarCallbacks, 'annotationColorMeanings' | 'annotationColorNames'> {
  return {
    annotationColorMeanings: Object.fromEntries(
      palette.flatMap((entry) => {
        const meaning = entry.meaning.trim();
        return meaning.length > 0 ? [[entry.color.toLocaleLowerCase(), meaning]] : [];
      }),
    ),
    annotationColorNames: Object.fromEntries(
      palette.map((entry) => [entry.color.toLocaleLowerCase(), entry.name]),
    ),
  };
}

function isAnnotationToolbarIntent(intent: ReaderShellIntent): intent is AnnotationToolbarIntent {
  return (
    intent.type === 'set-pen-style' ||
    intent.type === 'set-annotation-tool' ||
    intent.type === 'set-annotation-color' ||
    intent.type === 'undo-annotation' ||
    intent.type === 'redo-annotation'
  );
}

function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    return Promise.reject(new DOMException('Annotation loading was cancelled.', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      reject(new DOMException('Annotation loading was cancelled.', 'AbortError'));
    };
    const timeout = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function usesBookLayout(features: ReaderFeatures): boolean {
  return features.reflow === true && features.layout;
}

function canTurn(features: ReaderFeatures): boolean {
  return features.pages || features.reflow === true;
}
function cannotNavigate(location: DocumentLocation, count: number): boolean {
  return location.coordinateSpace !== 'text' && count === 0;
}
function destinationFor(
  location: DocumentLocation,
  count: number,
): { target: number; destination: DocumentLocation } {
  if (location.coordinateSpace === 'text')
    return { target: location.section, destination: location };
  const target = Math.min(count - 1, Math.max(0, Math.floor(location.pageIndex)));
  return {
    target,
    destination: location.pageIndex === target ? location : { ...location, pageIndex: target },
  };
}
function saveLabel(path: string, reason: SaveReason): { label?: string } {
  if (!path.toLowerCase().endsWith('.pdf')) return { label: 'Could not save changes in the book' };
  return reason === 'manual' ? { label: 'Could not save PDF annotations' } : {};
}

function isNavigationInput(
  intent: ReaderShellIntent,
): intent is Extract<ReaderShellIntent, { type: 'go-to-page' | 'go-to-fraction' }> {
  return intent.type === 'go-to-page' || intent.type === 'go-to-fraction';
}
