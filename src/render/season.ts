import type { ToolClass } from "../adapters/tool-class";
import type { RunSignals } from "../signals";

/** Append-only: a permalink stores a grammar by its position in this list. */
export const GRAMMARS = ["growth", "quilt"] as const;
export type Grammar = (typeof GRAMMARS)[number];

export type Rgb = readonly [number, number, number];

/**
 * A season is a self-contained renderer. Within a season, the same signals and grammar
 * always give the same pixels. Once frozen, a season's code never changes again, so a
 * piece drawn in it can be redrawn forever, and no new look can be passed off as old.
 */
export interface Season {
  readonly id: number;
  /** Printed on posters and cards, in capitals: "PREVIEW", "DECEMBER 2026". */
  readonly name: string;
  /** Side of the square pixel grid. */
  readonly grid: number;
  readonly paletteId: string;
  readonly palette: readonly Rgb[];
  /** Palette index of each tool class, for legends. */
  readonly toolColor: Readonly<Record<ToolClass, number>>;
  /** Palette indices for what surrounds a piece on a poster: the paper and three inks. */
  readonly ink: Readonly<{ paper: number; text: number; accent: number; quiet: number }>;
  /** The piece and how it was drawn. `pixels` alone is the piece; the rest serves animation. */
  trace(signals: RunSignals, grammar: Grammar): Trace;
}

export interface Trace {
  /** Palette indices, row-major: the piece. */
  pixels: Uint8Array;
  /** Every pixel write in drawing order, packed with packOp. */
  ops: Uint32Array;
  /** Writes before this index are the backdrop, shown at once rather than animated. */
  revealFrom: number;
}

const OP_INDEX_BITS = 16; // room for a 256 x 256 grid

export function packOp(pixelIndex: number, color: number): number {
  return (color << OP_INDEX_BITS) | pixelIndex;
}

/** Apply writes [from, to) to `pixels`. Replaying a whole trace onto zeros gives trace.pixels. */
export function replayOps(pixels: Uint8Array, ops: Uint32Array, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const op = ops[i]!;
    pixels[op & ((1 << OP_INDEX_BITS) - 1)] = op >>> OP_INDEX_BITS;
  }
}
