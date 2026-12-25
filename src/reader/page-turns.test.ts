import { expect, it, vi } from 'vitest';
import { PageTurns } from './page-turns.js';

it('finishes a finger dot before the next Ink drag starts', () => {
  vi.useFakeTimers();
  document.body.addClass('is-mobile');
  const host = document.body.createDiv();
  const page = host.createDiv();
  const turns = new PageTurns(host, () => true, {
    paged: () => false,
    turn: vi.fn(),
    doubleTap: vi.fn(),
    hideControlsOrReveal: () => false,
    tool: () => 'ink',
    reading: () => false,
  });
  const trace: string[] = [];
  for (const type of ['pointerdown', 'pointerup'] as const) {
    page.addEventListener(type, (event) => {
      trace.push(`${type} ${event.pointerId}`);
    });
  }
  const touch = (type: string, pointerId: number, clientX = 100) =>
    page.dispatchEvent(
      new PointerEvent(type, {
        pointerType: 'touch',
        isPrimary: true,
        bubbles: true,
        pointerId,
        clientX,
      }),
    );
  try {
    touch('pointerdown', 1);
    touch('pointerup', 1);
    expect(trace).toEqual([]);
    vi.advanceTimersByTime(280);
    touch('pointerdown', 2);
    touch('pointermove', 2, 110);
    vi.advanceTimersByTime(100);
    touch('pointerup', 2, 140);
    expect(trace).toEqual(['pointerdown 1', 'pointerup 1', 'pointerdown 2', 'pointerup 2']);
  } finally {
    turns.unload();
    host.remove();
    document.body.removeClass('is-mobile');
    vi.useRealTimers();
  }
});

it('keeps the first pen contact when a palm touches the page before the stroke moves', () => {
  document.body.addClass('is-mobile');
  const host = document.body.createDiv();
  const page = host.createDiv();
  const turns = new PageTurns(host, () => true, {
    paged: () => false,
    turn: vi.fn(),
    doubleTap: vi.fn(),
    hideControlsOrReveal: () => false,
    tool: () => 'ink',
    reading: () => true,
  });
  const strokes: string[] = [];
  page.addEventListener('pointerdown', (event) => strokes.push(event.pointerType));
  const send = (type: string, pointerType: string, clientX = 100) =>
    page.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerType,
        pointerId: pointerType === 'pen' ? 1 : 2,
        clientX,
      }),
    );
  try {
    send('pointerdown', 'pen');
    send('pointerdown', 'touch');
    send('pointermove', 'touch', 115);
    send('pointercancel', 'touch');
    send('pointermove', 'pen', 112);
    send('pointerup', 'pen', 150);
    expect(strokes).toEqual(['pen']);
  } finally {
    turns.unload();
    host.remove();
    document.body.removeClass('is-mobile');
  }
});
