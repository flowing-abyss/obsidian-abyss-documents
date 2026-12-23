import type { AnnotationTool } from './document-core/annotation-interaction.js';
import type { ResolvedReadingColors } from './document-core/reading.js';
export type PageColors = Pick<ResolvedReadingColors, 'background' | 'foreground'>;

export type WritableAnnotationTool = Exclude<AnnotationTool, 'select'>;

export const SHAPES = [
  { icon: 'rectangle-horizontal', label: 'Rectangle', tool: 'rectangle' },
  { icon: 'circle', label: 'Ellipse', tool: 'ellipse' },
  { icon: 'move-up-right', label: 'Arrow', tool: 'arrow' },
] as const;

export type ShapeTool = (typeof SHAPES)[number]['tool'];

export function isShape(tool: AnnotationTool): tool is ShapeTool {
  return SHAPES.some((shape) => shape.tool === tool);
}

export const ANNOTATION_TOOLS = [
  { icon: 'highlighter', label: 'Sticky Highlight', tool: 'highlight' },
  { icon: 'pen-tool', label: 'Ink', tool: 'ink' },
  { icon: 'type', label: 'Text', tool: 'freetext' },
  { icon: 'scan', label: 'Area', tool: 'area' },
  { icon: 'underline', label: 'Underline', tool: 'underline' },
  { icon: 'sticky-note', label: 'Sticky Note', tool: 'text-note' },
  { icon: 'strikethrough', label: 'Strikethrough', tool: 'strikeout' },
  ...SHAPES,
] as const satisfies ReadonlyArray<{ tool: WritableAnnotationTool; label: string; icon: string }>;

export const DEFAULT_TOOLS: readonly WritableAnnotationTool[] = [
  'highlight',
  'ink',
  'freetext',
  'area',
];

export interface AnnotationPaletteEntry {
  readonly name: string;
  readonly color: string;
  readonly meaning: string;
}

export const DEFAULT_ANNOTATION_MARKDOWN_TEMPLATE = `> [!quote{% if color %}|{{color}}{% endif %}]+ {{title}}{% if created %} · {{created}}{% endif %}
{% if quote %}
> > {{quote|unwrap}}
{% endif %}
{% if image %}
> > {{image}}
{% endif %}
> > - {{link}}
{% if comment %}
>
> {{comment|unwrap}}
{% endif %}
`;

export const DEFAULT_PALETTE: readonly AnnotationPaletteEntry[] = [
  { name: 'Yellow', color: '#ffd400', meaning: '' },
  { name: 'Red', color: '#ff6666', meaning: '' },
  { name: 'Green', color: '#5fb236', meaning: '' },
  { name: 'Blue', color: '#2ea8e5', meaning: '' },
  { name: 'Purple', color: '#a28ae5', meaning: '' },
  { name: 'Magenta', color: '#e56eee', meaning: '' },
  { name: 'Orange', color: '#f19837', meaning: '' },
  { name: 'Gray', color: '#aaaaaa', meaning: '' },
];

export function isColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value);
}

function isEntry(value: unknown): value is AnnotationPaletteEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<AnnotationPaletteEntry>;
  return (
    isColor(entry.color) &&
    typeof entry.name === 'string' &&
    entry.name.trim().length > 0 &&
    typeof entry.meaning === 'string'
  );
}

export function validPalette(value: unknown): value is readonly AnnotationPaletteEntry[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(isEntry) &&
    new Set(value.map((entry) => entry.color.toLowerCase())).size === value.length
  );
}
