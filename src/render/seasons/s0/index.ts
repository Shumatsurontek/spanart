import { signalsDigest } from "../../../canonical";
import { SpanartError } from "../../../errors";
import { MAX_NODES } from "../../../limits";
import type { RunSignals } from "../../../signals";
import type { Grammar, Season } from "../../season";
import { GRID, MAX_NODES_DRAWN } from "./grid";
import { renderGrowth } from "./growth";
import { PALETTE, PALETTE_ID, TOOL_COLOR } from "./palette";
import { Prng } from "./prng";
import { renderQuilt } from "./quilt";

if (MAX_NODES > MAX_NODES_DRAWN) throw new Error("assertion failed: season 0 can draw every run the signals schema accepts");

/** Season 0 is the preview season: not frozen, its look may still change. */
export const season0: Season = {
  id: 0,
  grid: GRID,
  paletteId: PALETTE_ID,
  palette: PALETTE,
  toolColor: TOOL_COLOR,
  render(signals: RunSignals, grammar: Grammar): Uint8Array {
    switch (grammar) {
      case "growth":
        return renderGrowth(signals, new Prng(signalsDigest(signals)));
      case "quilt":
        return renderQuilt(signals);
      default:
        throw new SpanartError("UNKNOWN_GRAMMAR", String(grammar satisfies never));
    }
  },
};
