import type { DocumentSession, DocumentViewport } from '../document-core/document.js';

export const SIDEBAR_TABS = [
  { id: 'previews', label: 'Pages', icon: 'layout-grid' },
  { id: 'outline', label: 'Outline', icon: 'list-tree' },
  { id: 'annotations', label: 'Annotations', icon: 'highlighter' },
  { id: 'search', label: 'Search', icon: 'search' },
] as const;

export type ReaderSidebarTab = (typeof SIDEBAR_TABS)[number]['id'];

export interface ReaderFeatures {
  readonly rtl?: boolean;
  readonly tabs: readonly ReaderSidebarTab[];
  readonly pages: boolean;
  readonly reflow?: boolean;
  readonly textEdit?: boolean;
  readonly savesPosition?: boolean;
  readonly zoom: boolean;
  readonly layout: boolean;
  readonly appearance: boolean;
  readonly annotationTools: boolean;
  readonly writable: boolean;
  readonly customizeTools?: boolean;
  readonly ocr?: boolean;
  readonly translation?: boolean;
  readonly exportAnnotations: boolean;
}

export const ALL_READER_FEATURES: ReaderFeatures = {
  tabs: SIDEBAR_TABS.map(({ id }) => id),
  pages: true,
  zoom: true,
  layout: true,
  appearance: true,
  annotationTools: true,
  writable: true,
  exportAnnotations: true,
};

export function readerFeatures(
  session: DocumentSession,
  viewport: DocumentViewport,
  canExport: boolean,
): ReaderFeatures {
  const { capabilities } = session;
  const listing = hasAnnotationListing(session);
  const writable = canWriteAnnotations(session) && viewport.annotationEditor != null;
  const annotations = listing || capabilities.has('annotation-snapshots') || writable;
  const tabs = availableTabs(session, viewport, annotations);
  return {
    tabs,
    ...readingDirection(session),
    pages: capabilities.has('page-navigation'),
    ...flowFeature(session, viewport),
    ...textFeature(session, viewport),
    zoom: supportsZoom(session, viewport),
    layout: capabilities.has('page-layout') && viewport.setLayout !== undefined,
    appearance: capabilities.has('reading-colors') && viewport.setReadingColors !== undefined,
    annotationTools:
      writable || (annotations && session.annotationCapabilities?.readOnlyReason != null),
    ...ocrFeature(session, writable),
    ...translationFeature(session, viewport, writable),
    writable,
    ...toolPreferences(viewport),
    exportAnnotations: listing && canExport,
  };
}

function readingDirection(session: DocumentSession): Pick<ReaderFeatures, 'rtl'> {
  return session.readingDirection === 'rtl' ? { rtl: true } : {};
}

function toolPreferences(viewport: DocumentViewport): Pick<ReaderFeatures, 'customizeTools'> {
  const tools = viewport.annotationEditor?.supportedTools;
  return tools !== undefined && tools.length <= 1 ? { customizeTools: false } : {};
}

function ocrFeature(session: DocumentSession, writable: boolean): Pick<ReaderFeatures, 'ocr'> {
  return writable && session.capabilities.has('ocr') && session.ocr !== undefined
    ? { ocr: true }
    : {};
}

function supportsPreviews(session: DocumentSession): boolean {
  return (
    session.capabilities.has('page-navigation') &&
    session.capabilities.has('page-previews') &&
    session.renderPagePreview !== undefined &&
    session.descriptor.pageCount > 0
  );
}

function availableTabs(
  session: DocumentSession,
  viewport: DocumentViewport,
  annotations: boolean,
): ReaderSidebarTab[] {
  const { capabilities } = session;
  const tabs: ReaderSidebarTab[] = [];
  if (capabilities.has('outline') && session.getOutline !== undefined) tabs.push('outline');
  if (supportsPreviews(session)) tabs.push('previews');
  if (annotations) tabs.push('annotations');
  if (
    capabilities.has('text-search') &&
    viewport.search !== undefined &&
    viewport.selectSearchHit !== undefined
  )
    tabs.push('search');
  return tabs;
}

export type AnnotationListingSession = Required<Pick<DocumentSession, 'listAnnotations'>>;

export function hasAnnotationListing(
  session: DocumentSession,
): session is DocumentSession & AnnotationListingSession {
  return (
    typeof session.listAnnotations === 'function' &&
    session.capabilities.has('existing-annotations')
  );
}

export function canWriteAnnotations(session: DocumentSession): boolean {
  return (
    session.capabilities.has('annotation-write') &&
    session.annotationCapabilities?.readOnlyReason == null
  );
}

function supportsZoom(session: DocumentSession, viewport: DocumentViewport): boolean {
  return (
    session.capabilities.has('zoom') &&
    viewport.setScale !== undefined &&
    viewport.stepScale !== undefined
  );
}

function translationFeature(
  session: DocumentSession,
  viewport: DocumentViewport,
  writable: boolean,
): Pick<ReaderFeatures, 'translation'> {
  if (
    !session.capabilities.has('text-selection') ||
    session.annotationCapabilities?.canCopyText !== true
  )
    return {};
  return viewport.selectionObserver !== undefined ||
    (writable && viewport.annotationInteraction != null)
    ? { translation: true }
    : {};
}

function textFeature(
  session: DocumentSession,
  viewport: DocumentViewport,
): Pick<ReaderFeatures, 'textEdit'> {
  return session.capabilities.has('text-write') &&
    session.annotationCapabilities?.readOnlyReason == null &&
    viewport.textEditor != null &&
    'createNativeEditableSession' in session &&
    typeof session.createNativeEditableSession === 'function'
    ? { textEdit: true }
    : {};
}

function flowFeature(
  session: DocumentSession,
  viewport: DocumentViewport,
): Pick<ReaderFeatures, 'reflow' | 'savesPosition'> {
  return session.capabilities.has('reflow') &&
    viewport.turn !== undefined &&
    viewport.goToFraction !== undefined
    ? { reflow: true, savesPosition: session.capabilities.has('position-write') }
    : {};
}
