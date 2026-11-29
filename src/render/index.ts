import { signalsDigest } from "../canonical";
import { SpanartError } from "../errors";
import type { RunSignals } from "../signals";
import { RENDERER_DIGEST } from "./digest.generated";
import { renderGrowth } from "./growth";
import { Prng } from "./prng";
import { renderQuilt } from "./quilt";

export const GRAMMARS = ["growth", "quilt"] as const;
export type Grammar = (typeof GRAMMARS)[number];

export function isGrammar(value: string): value is Grammar {
  return (GRAMMARS as readonly string[]).includes(value);
}

/** Pure: the same signals and grammar give the same palette-index buffer, on any machine. */
export function render(signals: RunSignals, grammar: Grammar): Uint8Array {
  switch (grammar) {
    case "growth":
      return renderGrowth(signals, new Prng(signalsDigest(signals)));
    case "quilt":
      return renderQuilt(signals);
    default:
      throw new SpanartError("UNKNOWN_GRAMMAR", String(grammar satisfies never));
  }
}

/**
 * Hash of every source file that can change a pixel. A piece names the renderer by this
 * hash, so a silent renderer edit cannot pass verify. It is generated at build time
 * (scripts/renderer-digest.ts) because a browser cannot read source files; a test fails
 * when the constant no longer matches the sources.
 */
export function rendererDigest(): string {
  return RENDERER_DIGEST;
}
