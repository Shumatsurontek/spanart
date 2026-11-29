// Grammar "growth": a run is a plant.
//   - the steps of an agent are laid along a stem, in order; a nested agent is a branch
//   - a model call is foliage on the stem, larger with more tokens
//   - a tool call is a twig ending in a blossom, coloured by tool class, longer with duration
//   - a failure is a dead twig with a red tip and a red scar where it left the stem
//   - a retry is drawn with an echo of itself, one pixel off
//   - the moon is fuller the longer the run lasted; there are more stars the more tokens it used
// Only positions (stars, moon, the bend of the stem, the soil) are seeded by the signals digest.

import { GRID } from "./grid";
import type { RunSignals, SignalNode } from "../../../signals";
import { BAYER4, Canvas } from "./canvas";
import { C, TOOL_COLOR } from "./palette";
import type { Prng } from "./prng";
import { type SignalTree, toTree } from "./tree";

const HORIZON = 58;
const TRUNK_BASE_Y = HORIZON - 1;
const TRUNK_BUDGET = 40;
const BRANCH_BUDGET_MAX = 22;
const BRANCH_BUDGET_MIN = 5;
const LONE_STEM = 6;
/** Twigs stop growing with duration past this bucket (2^15 ms, about 33 s). */
const TWIG_DUR_CAP = 15;
/** Steps one stem carries before the plant forks into boughs. */
const STEM_CAPACITY = 20;
const MAX_BOUGHS = 7;
/** Boughs spread this many 22.5 degree steps either side of the trunk direction. */
const FAN = 3;

// cos of k * 22.5 degrees, times 256. sin(k) is cos(k - 4). Integers, so no float trig.
const COS16 = [256, 237, 181, 98, 0, -98, -181, -237, -256, -237, -181, -98, 0, 98, 181, 237] as const;
const UP = 4;

function vector(direction: number): { dx: number; dy: number } {
  const k = ((direction % 16) + 16) % 16;
  return { dx: COS16[k]!, dy: -COS16[(k + 12) % 16]! }; // screen y grows downward
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

type Draw = () => void;

class Plant {
  // Bark is drawn as the plant grows; foliage and blossoms are deferred so they sit on top.
  private readonly foliage: Draw[] = [];
  private readonly blossoms: Draw[] = [];

  constructor(
    private readonly canvas: Canvas,
    private readonly prng: Prng,
  ) {}

  finish(): void {
    for (const draw of this.foliage) draw();
    for (const draw of this.blossoms) draw();
  }

  /** Lay the children of `tree` along a stem starting at (x, y), in 1/256 pixel units. */
  grow(tree: SignalTree, x: number, y: number, direction: number, budget: number, level: number): void {
    const count = tree.children.length;
    if (count <= STEM_CAPACITY) {
      this.growStem(tree.children, x, y, direction, budget, level, level === 0);
      return;
    }
    // Too many steps for one stem: a short shared trunk, then boughs fanned left to right
    // in run order, so a long run reads as a wide crown instead of a clogged pole.
    const boughs = Math.min(MAX_BOUGHS, Math.ceil(count / STEM_CAPACITY));
    const perBough = Math.ceil(count / boughs);
    const trunk = budget >> 2;
    const up = vector(direction);
    const forkX = x + up.dx * trunk;
    const forkY = y + up.dy * trunk;
    this.stem(x >> 8, y >> 8, forkX >> 8, forkY >> 8, level === 0);
    for (let bough = 0; bough < boughs; bough++) {
      // Two boughs open as a V, three as a trident, more as a full fan.
      const spread = Math.min(FAN, boughs - 1);
      const lean = spread - Math.floor((bough * 2 * spread) / (boughs - 1));
      const slice = tree.children.slice(bough * perBough, (bough + 1) * perBough);
      this.growStem(slice, forkX, forkY, direction + lean, budget - trunk, level, false);
    }
  }

  private growStem(children: SignalTree[], x: number, y: number, direction: number, budget: number, level: number, thick: boolean): void {
    const count = children.length;
    const spacing = Math.max(1, Math.floor((budget * 256) / (count + 1)));
    const mirror = this.prng.int(2) === 0 ? 1 : -1;
    let heading = direction;
    // Leaves and twigs alternate sides on their own counters. Agent runs alternate model
    // and tool calls, so a shared counter would put every blossom on the same side.
    let leaves = 0;
    let twigs = 0;

    for (let i = 0; i < count; i++) {
      const child = children[i]!;
      // Wander around the stem direction, but never below the horizontal.
      heading = clamp(heading + this.prng.int(3) - 1, Math.max(0, direction - 2), Math.min(8, direction + 2));
      const step = vector(heading);
      const nextX = x + ((step.dx * spacing) >> 8);
      const nextY = y + ((step.dy * spacing) >> 8);
      this.stem(x >> 8, y >> 8, nextX >> 8, nextY >> 8, thick && i * 3 < count * 2);
      x = nextX;
      y = nextY;

      const isLeaf = child.children.length === 0 && child.node.kind === "model";
      const side = ((isLeaf ? leaves++ : twigs++) % 2 === 0 ? 1 : -1) * mirror;
      const px = x >> 8;
      const py = y >> 8;
      if (child.children.length > 0) {
        const knot = child.node.status === "error" ? C.red : child.node.toolClass ? TOOL_COLOR[child.node.toolClass] : C.barkLight;
        this.blossoms.push(() => this.canvas.set(px, py, knot));
        const branchBudget = clamp(Math.floor((budget * 5) / 8), BRANCH_BUDGET_MIN, BRANCH_BUDGET_MAX);
        this.grow(child, x, y, clamp(heading - side * 2, 0, 8), branchBudget, level + 1);
      } else {
        this.sprout(child.node, px, py, heading, side, level);
      }
    }
    this.crown(x >> 8, y >> 8, level);
  }

  /** A run with a single node: a short stem carrying it. */
  lone(node: SignalNode, x: number, y: number): void {
    this.stem(x, y, x, y - LONE_STEM, true);
    this.sprout(node, x, y - LONE_STEM, UP, 1, 0);
    this.crown(x, y - LONE_STEM, 0);
  }

  private stem(x0: number, y0: number, x1: number, y1: number, thick: boolean): void {
    if (thick) this.canvas.line(x0 + 1, y0, x1 + 1, y1, C.barkLight);
    this.canvas.line(x0, y0, x1, y1, C.bark);
  }

  private crown(x: number, y: number, level: number): void {
    this.foliage.push(() => {
      this.canvas.set(x, y - 1, C.leaf);
      this.canvas.set(x - 1, y, C.leafDark);
      this.canvas.set(x + 1, y, C.leafDark);
      if (level === 0) {
        this.canvas.set(x, y - 2, C.leaf);
        this.canvas.set(x - 1, y - 1, C.leafDark);
        this.canvas.set(x + 1, y - 1, C.leaf);
      }
    });
  }

  private sprout(node: SignalNode, x: number, y: number, heading: number, side: number, level: number): void {
    const failed = node.status === "error";
    if (failed) this.blossoms.push(() => this.canvas.set(x, y, C.red));

    if (node.kind === "model") {
      this.leaves(node, x + side, y, side, failed);
      if (failed) this.fallen(x + side);
      return;
    }

    const dur = Math.min(node.dur, TWIG_DUR_CAP);
    const length = node.kind === "retrieval" ? 2 : level === 0 ? 3 + (dur >> 1) : 2 + (dur >> 2);
    const reach = vector(heading - side * 3);
    const tipX = x + ((reach.dx * length) >> 8);
    const tipY = y + ((reach.dy * length) >> 8);
    if (node.retryOf !== null) this.canvas.line(x, y + 1, tipX, tipY + 1, C.haze);
    this.canvas.line(x, y, tipX, tipY, failed ? C.haze : C.bark);

    if (failed) {
      this.blossoms.push(() => this.canvas.set(tipX, tipY, C.red));
      this.fallen(tipX);
      return;
    }
    const color = node.toolClass ? TOOL_COLOR[node.toolClass] : node.kind === "retrieval" ? C.teal : node.kind === "agent" ? C.coral : C.haze;
    const large = node.kind === "tool" && node.dur >= 7;
    this.blossoms.push(() => {
      this.canvas.set(tipX, tipY, color);
      if (node.kind === "retrieval") return;
      this.canvas.set(tipX, tipY - 1, color);
      if (!large) return;
      this.canvas.set(tipX - 1, tipY, color);
      this.canvas.set(tipX + 1, tipY, color);
      this.canvas.set(tipX, tipY + 1, color);
      this.canvas.set(tipX, tipY, C.white);
    });
  }

  /** A failure drops a red petal on the grass below it, so failures can be counted at a glance. */
  private fallen(x: number): void {
    this.blossoms.push(() => this.canvas.set(clamp(x, 0, GRID - 1), HORIZON, C.red));
  }

  private leaves(node: SignalNode, x: number, y: number, side: number, failed: boolean): void {
    const tok = node.tok ?? 0;
    this.foliage.push(() => {
      this.canvas.set(x, y, failed ? C.haze : C.leaf);
      if (tok >= 12) {
        this.canvas.set(x + side, y, C.leafDark);
        this.canvas.set(x, y - 1, C.leafDark);
      }
      if (tok >= 14) {
        this.canvas.set(x, y + 1, C.leafDark);
        this.canvas.set(x + side, y - 1, C.leaf);
        this.canvas.set(x + 2 * side, y, C.leafDark);
      }
    });
  }
}

function skyColor(x: number, y: number): number {
  const t = Math.floor((y * 48) / (HORIZON - 1));
  // Flat for the first half of each band, dithered into the next band over the second half.
  const blend = ((t & 15) - 8) * 2;
  const lift = blend > BAYER4[y & 3]![x & 3]! ? 1 : 0;
  return Math.min(C.haze, (t >> 4) + lift);
}

/** How far the moon's shadow sits from its centre, per phase. Beyond the disc is a full moon. */
const MOON_SHADOW = [2, 3, 5, 99] as const;
const MAX_STARS = 28;

/** The sky is read from the run, not drawn at random: a longer run has a fuller moon, a run that used more tokens has more stars. */
function paintSky(canvas: Canvas, prng: Prng, signals: RunSignals): void {
  for (let y = 0; y < HORIZON; y++) {
    for (let x = 0; x < GRID; x++) canvas.set(x, y, skyColor(x, y));
  }

  // Sum of 2^tok over model calls, as a bit length: about log2 of the tokens used.
  let tokens = 0n;
  for (const node of signals.nodes) if (node.tok !== null) tokens += 1n << BigInt(node.tok);
  const stars = clamp((tokens.toString(2).length - 10) * 2, 0, MAX_STARS);
  for (let i = 0; i < stars; i++) canvas.set(prng.int(GRID), prng.int(30), i % 3 === 0 ? C.haze : C.white);

  // Crescent under ~16 s, half under ~2 min, gibbous under ~17 min, full beyond.
  const runDur = signals.nodes[0]!.dur;
  const phase = runDur < 14 ? 0 : runDur < 17 ? 1 : runDur < 20 ? 2 : 3;
  const shadow = MOON_SHADOW[phase]! * (prng.int(2) === 0 ? 1 : -1);
  const moonX = 6 + prng.int(GRID - 12);
  const moonY = 5 + prng.int(14);
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const inDisc = dx * dx + dy * dy <= 10;
      const inShadow = (dx - shadow) * (dx - shadow) + dy * dy <= 10;
      if (inDisc && !inShadow) canvas.set(moonX + dx, moonY + dy, C.white);
    }
  }
}

function paintGround(canvas: Canvas, prng: Prng): void {
  for (let y = HORIZON; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const grass = y === HORIZON;
      const speck = prng.int(5) === 0;
      canvas.set(x, y, grass ? (speck ? C.leaf : C.leafDark) : speck ? C.barkLight : C.bark);
    }
  }
  const blades = 4 + prng.int(6);
  for (let i = 0; i < blades; i++) canvas.set(prng.int(GRID), HORIZON - 1, C.leafDark);
}

export function renderGrowth(signals: RunSignals, prng: Prng): Canvas {
  const canvas = new Canvas();
  paintSky(canvas, prng, signals);
  paintGround(canvas, prng);
  canvas.endBackdrop();

  const tree = toTree(signals);
  const plant = new Plant(canvas, prng);
  const baseX = GRID / 2;
  if (tree.children.length === 0) plant.lone(tree.node, baseX, TRUNK_BASE_Y);
  else plant.grow(tree, baseX << 8, TRUNK_BASE_Y << 8, UP, TRUNK_BUDGET, 0);
  plant.finish();
  return canvas;
}
