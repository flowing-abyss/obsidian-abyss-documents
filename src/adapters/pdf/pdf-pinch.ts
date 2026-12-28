import { Component } from 'obsidian';
import type { PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';

interface Pinch {
  readonly x: number;
  readonly y: number;
  readonly distance: number;
}

export function clampPdfScale(scale: number): number {
  return Math.min(25, Math.max(0.1, scale));
}

function touchPair({ touches, cancelable, defaultPrevented }: TouchEvent): Pinch | null {
  const first = touches[0];
  const second = touches[1];
  if (
    !cancelable ||
    defaultPrevented ||
    touches.length !== 2 ||
    first === undefined ||
    second === undefined
  )
    return null;
  const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
  if (distance === 0) return null;
  return {
    x: (first.clientX + second.clientX) / 2,
    y: (first.clientY + second.clientY) / 2,
    distance,
  };
}

function overDocument(root: HTMLElement, touches: TouchList): boolean {
  const owner = root.win as Window & typeof globalThis;
  return Array.from(touches).every(
    ({ target }) =>
      target instanceof owner.Element &&
      root.contains(target) &&
      target.closest(
        'a,button,input,textarea,select,[contenteditable=true],.annotationEditorLayer .selectedEditor',
      ) === null,
  );
}

function beginPinch(root: HTMLElement, viewer: PDFViewer, start: Pinch): (next: Pinch) => void {
  let scalePerPixel = viewer.currentScale / start.distance;
  const bounds = root.getBoundingClientRect();
  // PDF.js subtracts the container's offset within its offset parent from the zoom origin.
  const left = bounds.left - root.offsetLeft;
  const top = bounds.top - root.offsetTop;
  let previous = start;
  return (next) => {
    const target = next.distance * scalePerPixel;
    const scale = clampPdfScale(target);
    if (scale !== target) scalePerPixel = scale / next.distance;
    const dx = next.x - previous.x;
    const dy = next.y - previous.y;
    // PDF.js rounds zoom to hundredths and drops fit mode even on a no-op scale update.
    if (Math.abs(scale - viewer.currentScale) < 0.005) {
      if (dx !== 0 || dy !== 0) viewer.panBy(dx, dy);
    } else {
      viewer.updateScale({
        scaleFactor: scale / viewer.currentScale,
        origin: [previous.x - left, previous.y - top],
        pan: [dx, dy],
        drawingDelay: 200,
      });
    }
    previous = next;
  };
}

export function bindPdfPinch(
  root: HTMLElement,
  viewer: PDFViewer,
  enabled: () => boolean,
): Component {
  const listeners = new Component();
  listeners.load();
  let gesture: Component | undefined;
  const cancel = (): void => {
    gesture?.unload();
    gesture = undefined;
  };
  listeners.register(cancel);
  listeners.registerDomEvent(
    root,
    'touchstart',
    (event) => {
      cancel();
      const start = touchPair(event);
      if (start === null || !enabled() || !overDocument(root, event.touches)) return;
      event.preventDefault();
      const zoom = beginPinch(root, viewer, start);
      gesture = new Component();
      gesture.load();
      // A repaint may detach the canvas under a finger. Touch events stay
      // targeted at that canvas and then no longer bubble to the viewport.
      const owner = root.win as Window & typeof globalThis;
      const surfaces = new Set([root]);
      for (const { target } of Array.from(event.touches)) {
        if (target instanceof owner.HTMLElement) surfaces.add(target);
      }
      for (const surface of surfaces) {
        gesture.registerDomEvent(
          surface,
          'touchmove',
          (move) => {
            if (surface !== root && (move.target !== surface || root.contains(surface))) return;
            const next = touchPair(move);
            if (next === null || !enabled()) {
              cancel();
              return;
            }
            move.preventDefault();
            zoom(next);
          },
          { passive: false },
        );
        gesture.registerDomEvent(surface, 'touchend', cancel);
        gesture.registerDomEvent(surface, 'touchcancel', cancel);
      }
      gesture.registerDomEvent(root.win, 'blur', cancel);
    },
    { passive: false },
  );
  return listeners;
}
