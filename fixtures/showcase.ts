// Synthetic runs for the landing page: one per tool class and size, so a visitor sees the
// range of plants before dropping anything. Nothing here is from a real session.

import { parseSession } from "../src/adapters/claude-code";
import { type RunSignals, extractSignals } from "../src/signals";
import { SessionBuilder, type SessionTurnSpec } from "./session";

interface Recipe {
  /** Tools cycled through, one per step. */
  tools: string[];
  steps: number;
  /** Every n-th tool call fails; 0 for none. */
  failEvery: number;
  thinkMs: number;
  toolMs: number;
}

const RECIPES: Recipe[] = [
  // The hero: a long run touching every kind of tool.
  { tools: ["Bash", "Read", "WebSearch", "execute_query", "mcp__slack__send_message", "search_memory", "Agent"], steps: 84, failEvery: 19, thinkMs: 9_000, toolMs: 2_600 },
  { tools: ["WebSearch", "WebFetch"], steps: 16, failEvery: 0, thinkMs: 2_400, toolMs: 1_800 },
  { tools: ["execute_query"], steps: 34, failEvery: 9, thinkMs: 5_000, toolMs: 6_000 },
  { tools: ["mcp__slack__send_message", "mcp__gmail__send_email"], steps: 7, failEvery: 0, thinkMs: 900, toolMs: 500 },
  { tools: ["Bash", "Bash", "Edit"], steps: 46, failEvery: 6, thinkMs: 3_000, toolMs: 3_500 },
  { tools: ["recall_skill", "remember_fact"], steps: 12, failEvery: 0, thinkMs: 4_000, toolMs: 300 },
  { tools: ["Agent", "Read"], steps: 22, failEvery: 11, thinkMs: 12_000, toolMs: 45_000 },
];

function turnOf(recipe: Recipe): SessionTurnSpec {
  return Array.from({ length: recipe.steps }, (_, step) => ({
    thinkMs: recipe.thinkMs + ((step * 613) % 1_700),
    tokens: 6_000 + step * 1_900,
    tools: [
      {
        name: recipe.tools[step % recipe.tools.length]!,
        ms: recipe.toolMs + ((step * 977) % (recipe.toolMs + 1)),
        fail: recipe.failEvery > 0 && step % recipe.failEvery === recipe.failEvery - 1,
      },
    ],
  }));
}

export function showcaseSignals(): RunSignals[] {
  return RECIPES.map((recipe) => {
    const turn = parseSession(new SessionBuilder().turn(turnOf(recipe)).build())[0]!;
    return extractSignals(turn.spans);
  });
}
