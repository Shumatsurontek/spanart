import { signalsDigest } from "../../../canonical";
import { SpanartError } from "../../../errors";
import { MAX_NODES } from "../../../limits";
import type { RunSignals } from "../../../signals";
import type { Grammar, Season, Trace } from "../../season";
import { GRID, MAX_NODES_DRAWN } from "./grid";
import type { Canvas } from "./canvas";
import { renderGrowth } from "./growth";
import { C, PALETTE, PALETTE_ID, TOOL_COLOR } from "./palette";
import { Prng } from "./prng";
import { renderQuilt } from "./quilt";

if (MAX_NODES > MAX_NODES_DRAWN) throw new Error("assertion failed: season 200 can draw every run the signals schema accepts");

/**
 * A demonstration of a branded season, for a made-up brand: what a tool vendor's own season
 * looks like. Not frozen, and not a season pieces are meant to be collected in.
 */
export const season200: Season = {
  id: 200,
  name: "ACME · DEMO",
  grid: GRID,
  paletteId: PALETTE_ID,
  palette: PALETTE,
  toolColor: TOOL_COLOR,
  ink: { paper: C.night, text: C.white, accent: C.amber, quiet: C.teal },
  trace(signals: RunSignals, grammar: Grammar): Trace {
    const canvas = draw(signals, grammar);
    return { pixels: canvas.pixels, ops: Uint32Array.from(canvas.ops), revealFrom: canvas.revealFrom };
  },
};

function draw(signals: RunSignals, grammar: Grammar): Canvas {
  switch (grammar) {
    case "growth":
      return renderGrowth(signals, new Prng(signalsDigest(signals)));
    case "quilt":
      return renderQuilt(signals);
    default:
      throw new SpanartError("UNKNOWN_GRAMMAR", String(grammar satisfies never));
  }
}
