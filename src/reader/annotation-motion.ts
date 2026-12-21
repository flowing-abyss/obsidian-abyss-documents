import type { AnnotationProjectionRow } from './annotation-projection.js';

type Rows = ReadonlyMap<string, HTMLElement>;
type Projection = readonly AnnotationProjectionRow[];

// A filter, a page remount or a bulk replacement is not an edit to a single card.
function singleChange(before: Projection, after: Projection): string | undefined {
  const [more, less] = after.length > before.length ? [after, before] : [before, after];
  if (more.length - less.length !== 1) return undefined;
  const index = more.findIndex((row, i) => row.key !== less[i]?.key);
  for (let i = index; i < less.length; i++) if (more[i + 1]?.key !== less[i]?.key) return undefined;
  return more[index]?.key;
}

export class AnnotationMotion {
  private readonly active = new Map<Animation, () => void>();

  cancel(): void {
    for (const [effect, done] of this.active) {
      effect.cancel();
      done();
    }
  }

  capture(
    panel: HTMLElement,
    rows: Rows,
    before: Projection | null,
    after: Projection,
  ): (() => void) | undefined {
    if (before === null || before.length === after.length) return undefined;
    this.cancel();
    if (typeof panel.animate !== 'function') return undefined;
    const key = singleChange(before, after);
    if (key === undefined || panel.getBoundingClientRect().height === 0) return undefined;
    const reduced =
      typeof panel.win.matchMedia === 'function' &&
      panel.win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return this.prepare(panel, rows, key, reduced);
  }

  private prepare(panel: HTMLElement, rows: Rows, key: string, reduced: boolean): () => void {
    const removed = rows.get(key);
    const previous = new Map<HTMLElement, DOMRect>();
    for (const row of rows.values()) {
      if (!reduced || row === removed) previous.set(row, row.getBoundingClientRect());
    }
    return () => {
      if (!reduced) this.reflow(rows, previous);
      if (removed !== undefined) this.depart(panel, removed, previous.get(removed));
      const added = rows.get(key);
      if (added !== undefined)
        this.play(added, [{ opacity: 0 }, { opacity: 1 }], reduced ? 100 : 155);
    };
  }

  private reflow(rows: Rows, previous: ReadonlyMap<HTMLElement, DOMRect>): void {
    const moves = new Map<HTMLElement, number>();
    for (const row of rows.values()) {
      const old = previous.get(row);
      if (old === undefined) continue;
      const delta = old.top - row.getBoundingClientRect().top;
      if (Math.abs(delta) > 0.5) moves.set(row, delta);
    }
    for (const [row, delta] of moves) {
      this.play(row, [{ transform: `translateY(${delta}px)` }, { transform: 'none' }], 165);
    }
  }

  private depart(panel: HTMLElement, row: HTMLElement, box: DOMRect | undefined): void {
    const button = row.querySelector('.abyss-annotation-card');
    if (button === null || box === undefined) return;
    const origin = panel.getBoundingClientRect();
    if (box.bottom <= origin.top || box.top >= origin.bottom) return;
    const ghost = panel.createDiv({
      cls: 'abyss-annotation-departure',
      attr: { 'aria-hidden': 'true', inert: '' },
    });
    ghost.style.top = `${box.top - origin.top + panel.scrollTop}px`;
    ghost.style.left = `${box.left - origin.left}px`;
    ghost.style.width = `${box.width}px`;
    ghost.style.height = `${box.height}px`;
    // Keep only static contents. The deleted button and its editor leave the focus order immediately.
    ghost.append(...Array.from(button.childNodes));
    this.play(ghost, [{ opacity: 1 }, { opacity: 0 }], 105, ghost);
  }

  private play(node: HTMLElement, frames: Keyframe[], duration: number, ghost?: HTMLElement): void {
    const effect = node.animate(frames, { duration, easing: 'cubic-bezier(.2,0,.2,1)' });
    const done = (): void => {
      this.active.delete(effect);
      ghost?.remove();
    };
    this.active.set(effect, done);
    effect.oncancel = effect.onfinish = done;
  }
}
