import type { DocumentAnnotation } from '../document-core/annotations.js';

const ANNOTATION_LABELS = {
  highlight: 'Highlight',
  underline: 'Underline',
  ink: 'Ink',
  'text-note': 'Sticky Note',
  'free-text': 'Free text',
  area: 'Area',
  rectangle: 'Rectangle',
  ellipse: 'Ellipse',
  arrow: 'Arrow',
  strikeout: 'Strikethrough',
};

export function annotationTypeLabel(annotation: DocumentAnnotation): string {
  if (annotation.type !== 'unsupported') return ANNOTATION_LABELS[annotation.type];
  const externalType = annotation.externalType?.trim();
  return externalType === undefined ||
    externalType === '' ||
    externalType.toLowerCase() === 'unsupported'
    ? 'Annotation'
    : externalType;
}
