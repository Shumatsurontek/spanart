// Grammar "quilt": a run is a tablet of glyphs, one tile per node, read as a snake
// (left to right, then right to left). The glyph is the kind, the colour is the tool
// class, the ground is the depth, a red frame is a failure, a dashed frame is a retry.
// Tiles shrink as the run grows, so MAX_NODES_DRAWN always fits.

import type { Kind } from "../../../adapters/genai";
import { assert } from "../../../errors";
import { GRID, MAX_NODES_DRAWN } from "./grid";
import type { RunSignals, SignalNode } from "../../../signals";
import { Canvas } from "./canvas";
import { C, TOOL_COLOR } from "./palette";

interface Tier {
  maxNodes: number;
  tileW: number;
  tileH: number;
}

const TIERS: readonly Tier[] = [
  { maxNodes: 16, tileW: 16, tileH: 16 },
  { maxNodes: 64, tileW: 8, tileH: 8 },
  { maxNodes: 256, tileW: 4, tileH: 4 },
  { maxNodes: MAX_NODES_DRAWN, tileW: 2, tileH: 4 },
];

const GLYPHS: Record<Kind, readonly string[]> = {
  model: ["...##...", "..####..", ".######.", "########", "########", ".######.", "..####..", "...##..."],
  tool: ["........", ".######.", ".######.", ".##..##.", ".##..##.", ".######.", ".######.", "........"],
  retrieval: ["..####..", ".#....#.", "#......#", "#......#", "#......#", "#......#", ".#....#.", "..####.."],
  chain: ["........", "########", "........", "########", "........", "########", "........", "........"],
  agent: ["...##...", "...##...", "...##...", "########", "########", "...##...", "...##...", "...##..."],
  other: ["........", "........", "...##...", "..####..", "..####..", "...##...", "........", "........"],
};

const GROUNDS = [C.night, C.deepSky, C.sky] as const;

function ink(node: SignalNode): number {
  if (node.toolClass) return TOOL_COLOR[node.toolClass];
  switch (node.kind) {
    case "model":
      return C.leaf;
    case "retrieval":
      return C.teal;
    case "agent":
      return C.coral;
    case "chain":
      return C.barkLight;
    default:
      return C.haze;
  }
}

function frame(canvas: Canvas, x: number, y: number, w: number, h: number, color: number, dashed: boolean): void {
  for (let dx = 0; dx < w; dx++) {
    for (let dy = 0; dy < h; dy++) {
      const onEdge = dx === 0 || dy === 0 || dx === w - 1 || dy === h - 1;
      if (onEdge && (!dashed || (dx + dy) % 2 === 0)) canvas.set(x + dx, y + dy, color);
    }
  }
}

function glyphTile(canvas: Canvas, node: SignalNode, x: number, y: number, size: number): void {
  const scale = size / 8;
  const glyph = GLYPHS[node.kind];
  const color = ink(node);
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      if (glyph[gy]![gx] === "#") canvas.rect(x + gx * scale, y + gy * scale, scale, scale, color);
    }
  }
  // A heavy model call gets a bright core; duration shows as pips along the bottom edge.
  if (node.kind === "model" && (node.tok ?? 0) >= 14) canvas.rect(x + 3 * scale, y + 3 * scale, 2 * scale, 2 * scale, C.white);
  for (let pip = 0; pip < Math.min(node.dur, 15) >> 2; pip++) canvas.rect(x + pip * 2 * scale, y + 7 * scale, scale, scale, C.white);
  if (node.retryOf !== null) frame(canvas, x, y, size, size, C.white, true);
  if (node.status === "error") frame(canvas, x, y, size, size, C.red, false);
}

function smallTile(canvas: Canvas, node: SignalNode, x: number, y: number, w: number, h: number): void {
  const inset = w >= 4 ? 1 : 0;
  canvas.rect(x + inset, y + 1, w - 2 * inset, h - 2, ink(node));
  if (node.retryOf !== null) canvas.set(x + w - 1, y, C.white);
  if (node.status === "error") canvas.rect(x, y, w, 1, C.red);
}

export function renderQuilt(signals: RunSignals): Uint8Array {
  const count = signals.nodes.length;
  const tier = TIERS.find((candidate) => count <= candidate.maxNodes);
  assert(tier !== undefined, "validated signals never exceed MAX_NODES_DRAWN");
  const columns = GRID / tier.tileW;
  const rows = GRID / tier.tileH;

  const canvas = new Canvas();
  for (let slot = 0; slot < columns * rows; slot++) {
    const row = Math.floor(slot / columns);
    const columnInRow = slot % columns;
    const column = row % 2 === 0 ? columnInRow : columns - 1 - columnInRow;
    const x = column * tier.tileW;
    const y = row * tier.tileH;
    const node = signals.nodes[slot];
    if (node === undefined) {
      canvas.rect(x, y, tier.tileW, tier.tileH, (column + row) % 2 === 0 ? C.night : C.deepSky);
      continue;
    }
    canvas.rect(x, y, tier.tileW, tier.tileH, GROUNDS[node.depth % GROUNDS.length]!);
    if (tier.tileW >= 8) glyphTile(canvas, node, x, y, tier.tileW);
    else smallTile(canvas, node, x, y, tier.tileW, tier.tileH);
  }
  return canvas.pixels;
}
