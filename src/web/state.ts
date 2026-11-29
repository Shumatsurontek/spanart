import { type PieceRef, encodePiece } from "../codec";
import { type Piece, buildPiece } from "../manifest";
import { type Grammar, type Season, type Trace, seasonOf, trace } from "../render";
import type { RunSignals } from "../signals";
import { type Traits, describeTraits } from "../traits";

/** A piece on screen: what to draw, and where it came from. */
export interface Shown {
  signals: RunSignals;
  season: number;
  grammar: Grammar;
  adapter: string;
  /** Where it came from, for the reader: "turn-3", "Opened from a link". */
  label: string;
  /** The visitor's own run, a piece from a link, a piece of a garden link, or one of the page's examples. */
  origin: "yours" | "link" | "garden" | "example";
  /**
   * How common this plant's size is among the plants it was opened with. Only ever counted
   * within the garden on screen: we see nobody else's runs, so there is no wider figure to give.
   */
  among?: { sameSize: number; total: number };
}

export interface Rendered {
  shown: Shown;
  piece: Piece;
  trace: Trace;
  traits: Traits;
  season: Season;
}

export function renderShown(shown: Shown): Rendered {
  return {
    shown,
    piece: buildPiece(shown.signals, shown),
    trace: trace(shown.signals, shown.grammar, shown.season),
    traits: describeTraits(shown.signals),
    season: seasonOf(shown.season),
  };
}

export function permalink(ref: PieceRef): string {
  return `${location.origin}${location.pathname}#s=${encodePiece(ref)}`;
}
