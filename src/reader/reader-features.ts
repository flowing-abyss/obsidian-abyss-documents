import type { DocumentSession, DocumentViewport } from '../document-core/document.js';

export const SIDEBAR_TABS = [
  { id: 'outline', label: 'Outline', icon: 'list-tree' },
  { id: 'annotations', label: 'Annotations', icon: 'highlighter' },
  { id: 'search', label: 'Search', icon: 'search' },
] as const;

export type ReaderSidebarTab = (typeof SIDEBAR_TABS)[number]['id'];

export interface ReaderFeatures {
  readonly tabs: readonly ReaderSidebarTab[];
  readonly pages: boolean;
  readonly zoom: boolean;
  readonly layout: boolean;
  readonly appearance: boolean;
  readonly annotationTools: boolean;
  readonly writable: boolean;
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
  const annotations = hasAnnotations(session);
  const tabs = availableTabs(session, viewport, annotations);
  const writable = canEditAnnotations(session, viewport);
  return {
    tabs,
    pages: capabilities.has('page-navigation'),
    zoom:
      capabilities.has('zoom') &&
      viewport.setScale !== undefined &&
      viewport.stepScale !== undefined,
    layout: capabilities.has('page-layout') && viewport.setLayout !== undefined,
    appearance: capabilities.has('reading-colors') && viewport.setReadingColors !== undefined,
    annotationTools:
      writable || (annotations && session.annotationCapabilities?.readOnlyReason != null),
    writable,
    exportAnnotations: annotations && canExport,
  };
}

function availableTabs(
  session: DocumentSession,
  viewport: DocumentViewport,
  annotations: boolean,
): ReaderSidebarTab[] {
  const { capabilities } = session;
  const tabs: ReaderSidebarTab[] = [];
  if (capabilities.has('outline') && session.getOutline !== undefined) tabs.push('outline');
  if (annotations) tabs.push('annotations');
  if (
    capabilities.has('text-search') &&
    viewport.search !== undefined &&
    viewport.selectSearchHit !== undefined
  )
    tabs.push('search');
  return tabs;
}

function hasAnnotations({ capabilities }: DocumentSession): boolean {
  return capabilities.has('existing-annotations') || capabilities.has('annotation-write');
}

function canEditAnnotations(session: DocumentSession, viewport: DocumentViewport): boolean {
  return (
    session.capabilities.has('annotation-write') &&
    session.annotationCapabilities?.readOnlyReason == null &&
    viewport.annotationEditor != null
  );
}
