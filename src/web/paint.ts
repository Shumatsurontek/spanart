import type { Season, Trace } from "../render";
import { replayOps } from "../render/season";
import { context2d, prefersReducedMotion } from "./dom";

/** How long a piece takes to draw itself, whatever its size. */
const GROW_MS = 2600;

const running = new WeakMap<HTMLCanvasElement, number>();

function put(canvas: HTMLCanvasElement, pixels: Uint8Array, season: Season): void {
  if (canvas.width !== season.grid) {
    canvas.width = season.grid;
    canvas.height = season.grid;
  }
  const context = context2d(canvas);
  const image = context.createImageData(season.grid, season.grid);
  for (let i = 0; i < pixels.length; i++) {
    const [r, g, b] = season.palette[pixels[i]!]!;
    image.data.set([r, g, b, 255], i * 4);
  }
  context.putImageData(image, 0, 0);
}

function stop(canvas: HTMLCanvasElement): void {
  const frame = running.get(canvas);
  if (frame !== undefined) cancelAnimationFrame(frame);
  running.delete(canvas);
}

/** Draw the finished piece at once. */
export function paint(canvas: HTMLCanvasElement, pixels: Uint8Array, season: Season): void {
  stop(canvas);
  put(canvas, pixels, season);
}

/**
 * Draw the backdrop, then replay the piece's own drawing order over GROW_MS. Ends on the
 * exact finished piece. With reduced motion requested, the piece simply appears.
 */
export function grow(canvas: HTMLCanvasElement, trace: Trace, season: Season): void {
  stop(canvas);
  if (prefersReducedMotion()) {
    put(canvas, trace.pixels, season);
    return;
  }
  const state = new Uint8Array(trace.pixels.length);
  replayOps(state, trace.ops, 0, trace.revealFrom);
  let drawn = trace.revealFrom;
  const animated = trace.ops.length - trace.revealFrom;
  const startedAt = performance.now();

  const step = (now: number): void => {
    const progress = Math.min(1, (now - startedAt) / GROW_MS);
    const upTo = trace.revealFrom + Math.floor(progress * animated);
    replayOps(state, trace.ops, drawn, upTo);
    drawn = upTo;
    put(canvas, state, season);
    // Bounded by GROW_MS: progress reaches 1 and the loop ends on the full piece.
    if (progress < 1) running.set(canvas, requestAnimationFrame(step));
    else running.delete(canvas);
  };
  running.set(canvas, requestAnimationFrame(step));
}
