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
  /** Side of the square pixel grid. */
  readonly grid: number;
  readonly paletteId: string;
  readonly palette: readonly Rgb[];
  /** Palette index of each tool class, for legends. */
  readonly toolColor: Readonly<Record<ToolClass, number>>;
  render(signals: RunSignals, grammar: Grammar): Uint8Array;
}
