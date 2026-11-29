import { z } from "zod";
import { sha256Hex, signalsDigest } from "./canonical";
import { GRID } from "./limits";
import { GRAMMARS, type Grammar, render, rendererDigest } from "./render";
import { PALETTE_ID } from "./render/palette";
import { type RunSignals, validateSignals } from "./signals";

export const PROTOCOL_ID = "spanart/0";

const Digest = z.string().regex(/^0x[0-9a-f]{64}$/);

/**
 * What a piece commits to. The digests tie the image to the signals and to the renderer.
 * They do NOT prove the signals came from a real run: that needs the issuer's signature,
 * which is not part of v0.
 */
export const ManifestSchema = z
  .object({
    protocol: z.literal(PROTOCOL_ID),
    adapter: z.string().min(1),
    grammar: z.enum(GRAMMARS),
    palette: z.string().min(1),
    grid: z.literal(GRID),
    signalsDigest: Digest,
    rendererDigest: Digest,
    pixelsDigest: Digest,
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

export interface Piece {
  manifest: Manifest;
  pixels: Uint8Array;
}

/** `adapter` records how the signals were derived; it is not checkable from the signals alone. */
export function buildPiece(signals: RunSignals, grammar: Grammar, adapter: string): Piece {
  const pixels = render(signals, grammar);
  return {
    pixels,
    manifest: {
      protocol: PROTOCOL_ID,
      adapter,
      grammar,
      palette: PALETTE_ID,
      grid: GRID,
      signalsDigest: signalsDigest(signals),
      rendererDigest: rendererDigest(),
      pixelsDigest: sha256Hex(pixels),
    },
  };
}

/** Recompute a piece from its signals. Returns the mismatches; empty means verified. */
export function verifyPiece(manifestCandidate: unknown, signalsCandidate: unknown): string[] {
  const manifest = ManifestSchema.parse(manifestCandidate);
  const rebuilt = buildPiece(validateSignals(signalsCandidate), manifest.grammar, manifest.adapter).manifest;
  const fields = ["signalsDigest", "rendererDigest", "pixelsDigest", "palette"] as const;
  return fields
    .filter((field) => manifest[field] !== rebuilt[field])
    .map((field) => `${field}: manifest ${manifest[field]} but recomputed ${rebuilt[field]}`);
}
