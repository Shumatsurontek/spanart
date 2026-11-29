import { packOp } from "../../season";
import { GRID } from "./grid";

/** A GRID x GRID buffer of palette indices. Drawing outside the grid is clipped. */
export class Canvas {
  readonly pixels = new Uint8Array(GRID * GRID);
  /**
   * Every pixel write, in drawing order, packed with packOp. Replaying them redraws the
   * piece stroke by stroke, which is what the growth animation and the GIF do.
   */
  readonly ops: number[] = [];
  /** Writes before this index are the backdrop: shown at once, not animated. */
  revealFrom = 0;

  set(x: number, y: number, color: number): void {
    if (x < 0 || y < 0 || x >= GRID || y >= GRID) return;
    const index = y * GRID + x;
    this.pixels[index] = color;
    this.ops.push(packOp(index, color));
  }

  /** Everything drawn so far is backdrop; what follows is the subject. */
  endBackdrop(): void {
    this.revealFrom = this.ops.length;
  }

  get(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= GRID || y >= GRID) return -1;
    return this.pixels[y * GRID + x]!;
  }

  rect(x: number, y: number, width: number, height: number, color: number): void {
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) this.set(x + dx, y + dy, color);
    }
  }

  /** Bresenham line: integer only, so the same on every machine. */
  line(x0: number, y0: number, x1: number, y1: number, color: number): void {
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let error = dx + dy;
    let x = x0;
    let y = y0;
    // A line on the grid has at most 2 * GRID steps once clipped; longer means a bug upstream.
    for (let steps = 0; steps <= 8 * GRID; steps++) {
      this.set(x, y, color);
      if (x === x1 && y === y1) return;
      const twice = 2 * error;
      if (twice >= dy) {
        error += dy;
        x += sx;
      }
      if (twice <= dx) {
        error += dx;
        y += sy;
      }
    }
    throw new Error("assertion failed: line longer than the drawing bound");
  }
}

/** 4x4 ordered-dither thresholds (0..15). */
export const BAYER4: readonly (readonly number[])[] = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
