import { z } from "zod";
import { sha256Hex, signalsDigest } from "./canonical";
import { GRAMMARS, type Grammar, render, rendererDigest, seasonOf } from "./render";
import type { IndexedImage } from "./render/png";
import { type RunSignals, validateSignals } from "./signals";

export const PROTOCOL_ID = "spanart/0";

const Digest = z.string().regex(/^0x[0-9a-f]{64}$/);

/**
 * What a piece commits to. The digests tie the image to the signals and to the season's
 * renderer. They do NOT prove the signals came from a real run: that needs the issuer's
 * signature, which is not part of v0.
 */
export const ManifestSchema = z
  .object({
    protocol: z.literal(PROTOCOL_ID),
    adapter: z.string().min(1),
    season: z.number().int().nonnegative(),
    grammar: z.enum(GRAMMARS),
    palette: z.string().min(1),
    grid: z.number().int().positive(),
    signalsDigest: Digest,
    rendererDigest: Digest,
    pixelsDigest: Digest,
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

export interface PieceSpec {
  season: number;
  grammar: Grammar;
  /** How the signals were derived. Recorded, but not checkable from the signals alone. */
  adapter: string;
}

export interface Piece {
  manifest: Manifest;
  pixels: Uint8Array;
}

export function buildPiece(signals: RunSignals, spec: PieceSpec): Piece {
  const season = seasonOf(spec.season);
  const pixels = render(signals, spec.grammar, season.id);
  return {
    pixels,
    manifest: {
      protocol: PROTOCOL_ID,
      adapter: spec.adapter,
      season: season.id,
      grammar: spec.grammar,
      palette: season.paletteId,
      grid: season.grid,
      signalsDigest: signalsDigest(signals),
      rendererDigest: rendererDigest(season.id),
      pixelsDigest: sha256Hex(pixels),
    },
  };
}

/** The piece as an image in its season's palette, ready for the PNG encoder. */
export function pieceImage(piece: Piece): IndexedImage {
  const season = seasonOf(piece.manifest.season);
  return { pixels: piece.pixels, width: season.grid, height: season.grid, palette: season.palette };
}

/**
 * Recompute a piece from its signals, in the season the manifest names (never the latest).
 * Returns the mismatches; empty means verified.
 */
export function verifyPiece(manifestCandidate: unknown, signalsCandidate: unknown): string[] {
  const manifest = ManifestSchema.parse(manifestCandidate);
  const rebuilt = buildPiece(validateSignals(signalsCandidate), manifest).manifest;
  const fields = ["signalsDigest", "rendererDigest", "pixelsDigest", "palette", "grid"] as const;
  return fields
    .filter((field) => manifest[field] !== rebuilt[field])
    .map((field) => `${field}: manifest ${manifest[field]} but recomputed ${rebuilt[field]}`);
}
