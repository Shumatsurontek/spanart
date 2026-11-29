// Human-readable traits of a piece. A pure function of the signals, so they need no
// trust and are not part of any digest: anyone holding the signals can recompute them.

import { TOOL_CLASSES, type ToolClass } from "./adapters/tool-class";
import type { RunSignals } from "./signals";

export interface Traits {
  /** Named after the blossom colour of the tool class used most. */
  species: string;
  size: SizeName;
  /** Model and tool calls. */
  steps: number;
  /** Failed calls. */
  scars: number;
  /** Calls retried after a failure. */
  regrowth: number;
  canopy: string;
  /** Deepest nesting of agents. */
  branches: number;
  title: string;
}

const SPECIES: Record<ToolClass, string> = {
  delegate: "Coral",
  data: "Gold",
  search: "Teal",
  comms: "Rose",
  memory: "Lilac",
  file: "Ivory",
  code: "Amber",
  other: "Slate",
};
/** A run that called no tool is all foliage. */
const SPECIES_WITHOUT_TOOLS = "Evergreen";

export const SIZE_NAMES = ["Sprout", "Sapling", "Tree", "Elder", "Grove"] as const;
export type SizeName = (typeof SIZE_NAMES)[number];

const SIZES: ReadonlyArray<readonly [maxSteps: number, name: SizeName]> = [
  [3, "Sprout"],
  [12, "Sapling"],
  [40, "Tree"],
  [120, "Elder"],
  [Number.POSITIVE_INFINITY, "Grove"],
];

// Thresholds on log2 of the tokens used: under ~32k, ~256k, ~2M, and beyond.
const CANOPIES: ReadonlyArray<readonly [maxBits: number, name: string]> = [
  [15, "sparse"],
  [18, "leafy"],
  [21, "lush"],
  [Number.POSITIVE_INFINITY, "dense"],
];

function firstUnder<Name extends string>(table: ReadonlyArray<readonly [number, Name]>, value: number): Name {
  return table.find(([max]) => value <= max)![1];
}

export function describeTraits(signals: RunSignals): Traits {
  const nodes = signals.nodes;
  const counts = new Map<ToolClass, number>();
  let tokens = 0n;
  for (const node of nodes) {
    if (node.toolClass !== null) counts.set(node.toolClass, (counts.get(node.toolClass) ?? 0) + 1);
    if (node.tok !== null) tokens += 1n << BigInt(node.tok);
  }
  // Ties go to the class listed first, so the species never depends on iteration order.
  let dominant: ToolClass | null = null;
  for (const toolClass of TOOL_CLASSES) {
    if ((counts.get(toolClass) ?? 0) > (dominant === null ? 0 : counts.get(dominant)!)) dominant = toolClass;
  }

  const steps = nodes.filter((node) => node.kind === "model" || node.kind === "tool").length;
  const scars = nodes.filter((node) => node.status === "error").length;
  const species = dominant === null ? SPECIES_WITHOUT_TOOLS : SPECIES[dominant];
  const size = firstUnder(SIZES, steps);
  return {
    species,
    size,
    steps,
    scars,
    regrowth: nodes.filter((node) => node.retryOf !== null).length,
    canopy: firstUnder(CANOPIES, tokens.toString(2).length),
    branches: Math.max(...nodes.map((node) => node.depth)),
    title: `${species} ${size}${scars === 0 ? "" : `, ${scars} ${scars === 1 ? "scar" : "scars"}`}`,
  };
}
