// spanart as a library: the whole pipeline behind three calls, for a product that wants to
// draw its own users' runs. It runs where it is called (a browser tab, a command, a server)
// and makes no request: what is given to it stays with the caller.
//
//   runs(text)                 every run in an export or a session log, as signals
//   piece(signals, options)    one run drawn: pixels, PNG, title, traits, manifest, link
//   card(signals[], options)   a stretch of runs as one image to post
//
// Signals are a closed list of numbers and categories. Whatever the input held (prompts,
// answers, arguments, file names) is not in them, so nothing drawn from them can leak it.

import { type GardenRef, encodeGarden, encodePiece } from "./codec";
import { readRuns } from "./input";
import { type Manifest, buildPiece, pieceImage, verifyPiece } from "./manifest";
import { type RecapAgent, RECAP_AGENTS, RECAP_SCALE, composeRecap } from "./recap";
import { DEFAULT_SEASON, GRAMMARS, type Grammar, seasonOf } from "./render";
import { encodePng } from "./render/png";
import { type RunSignals, extractSignals, validateSignals } from "./signals";
import { type Traits, describeTraits } from "./traits";

export { SpanartError } from "./errors";
export { GRAMMARS, RECAP_AGENTS, verifyPiece };
export type { Grammar, Manifest, RecapAgent, RunSignals, Traits };

const DEFAULT_PNG_SCALE = 16;

export interface ReadRun {
  /** A handle for the run within its file: a trace id prefix, or "turn-<n>". */
  id: string;
  /** Null when the run could not be reduced; `refused` then says why, as a stable code. */
  signals: RunSignals | null;
  refused: string | null;
}

export interface ReadRuns {
  /** How the input was read: "claude-code/0", "codex/0", "genai/1", "generic/0:<profile>". */
  adapter: string;
  runs: ReadRun[];
  /** What the reader had to interpret, in words, when it had to. Worth showing to a person. */
  notes: string[];
}

/**
 * Every run in a session log (Claude Code, Codex), OpenTelemetry trace lines, or a JSON
 * export of spans. Throws a SpanartError, with a `code`, when the text is none of these.
 */
export function runs(text: string): ReadRuns {
  const set = readRuns(text);
  return {
    adapter: set.adapter,
    notes: set.notes,
    runs: set.runs.map((run) => {
      try {
        return { id: run.id, signals: extractSignals(run.spans), refused: null };
      } catch (error) {
        // A run too large or malformed to draw is reported, not dropped: the caller decides.
        const code = (error as { code?: unknown }).code;
        if (typeof code !== "string") throw error;
        return { id: run.id, signals: null, refused: code };
      }
    }),
  };
}

export interface PieceOptions {
  season?: number;
  grammar?: Grammar;
  /** Recorded in the manifest: how the signals were obtained. */
  adapter?: string;
}

export interface DrawnPiece {
  title: string;
  traits: Traits;
  /** Names the signals, the renderer and the pixels by their digests: anyone can redraw and compare. */
  manifest: Manifest;
  /** Side of the square grid, in pixels. */
  grid: number;
  /** Palette indices, row-major. */
  pixels: Uint8Array;
  palette: readonly (readonly [number, number, number])[];
  /** The piece as PNG bytes, each pixel drawn `scale` times larger. */
  png(scale?: number): Uint8Array;
  /** Fragment that redraws this piece on any page running spanart (append to "#s="). Null when the run is too large for a link. */
  link: string | null;
}

/** One run, drawn. `signals` may come from `runs()` or from storage: they are validated. */
export function piece(signals: unknown, options: PieceOptions = {}): DrawnPiece {
  const valid = validateSignals(signals);
  const { season = DEFAULT_SEASON, grammar = "growth", adapter = "embed" } = options;
  const built = buildPiece(valid, { season, grammar, adapter });
  const image = pieceImage(built);
  const traits = describeTraits(valid);
  let link: string | null;
  try {
    link = encodePiece({ signals: valid, season, grammar });
  } catch (error) {
    if ((error as { code?: unknown }).code !== "PERMALINK_TOO_LONG") throw error;
    link = null;
  }
  return { title: traits.title, traits, manifest: built.manifest, grid: seasonOf(season).grid, pixels: image.pixels, palette: image.palette, png: (scale = DEFAULT_PNG_SCALE) => encodePng(image, scale), link };
}

export interface CardOptions {
  season?: number;
  /** The stretch the runs cover, 1 to 366. Absent, the card claims none. */
  days?: number;
  /** Agents named on the card, from RECAP_AGENTS. */
  agents?: readonly RecapAgent[];
}

export interface DrawnCard {
  /** 1440 x 810 PNG. */
  png: Uint8Array;
  /** sha256 over the card's size and pixels. */
  digest: string;
  /** Plants shown; the figures on the card count every run given. */
  plants: number;
  /** Fragment that opens these runs as a garden (append to "#g="). Null when there are too many for a link. */
  link: string | null;
}

/** Many runs as one image to post. */
export function card(signals: readonly unknown[], options: CardOptions = {}): DrawnCard {
  const { season = DEFAULT_SEASON, days, agents } = options;
  const garden: GardenRef = { season, pieces: signals.map(validateSignals) };
  const recap = composeRecap(garden, { ...(days === undefined ? {} : { days }), ...(agents === undefined ? {} : { agents }) });
  let link: string | null;
  try {
    link = encodeGarden(garden);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "PERMALINK_TOO_LONG" && code !== "GARDEN_SIZE") throw error;
    link = null;
  }
  return { png: encodePng(recap.image, RECAP_SCALE), digest: recap.digest, plants: recap.plants, link };
}
