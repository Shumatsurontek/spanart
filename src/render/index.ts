import lock from "../../seasons.lock.json";
import { SpanartError } from "../errors";
import type { RunSignals } from "../signals";
import { GRAMMARS, type Grammar, type Season, type Trace } from "./season";
import { season0 } from "./seasons/s0";
import { season200 } from "./seasons/s200";

export { GRAMMARS, type Grammar, type Season, type Trace };

const SEASONS: ReadonlyMap<number, Season> = new Map([season0, season200].map((season) => [season.id, season]));

/** The season new pieces are drawn in. */
export const DEFAULT_SEASON = 0;

interface LockEntry {
  digest: string;
  frozen: boolean;
}
const LOCK: Record<string, LockEntry> = lock;

export function isGrammar(value: string): value is Grammar {
  return (GRAMMARS as readonly string[]).includes(value);
}

/** A piece from a season this build does not know is refused, never drawn with another season. */
export function seasonOf(id: number): Season {
  const season = SEASONS.get(id);
  if (season === undefined) throw new SpanartError("UNKNOWN_SEASON", `season ${id} is not in this version of spanart`);
  return season;
}

/** Pure within a season: the same signals and grammar give the same palette-index buffer. */
export function render(signals: RunSignals, grammar: Grammar, season: number): Uint8Array {
  return seasonOf(season).trace(signals, grammar).pixels;
}

/** The piece plus its drawing order, for animation. */
export function trace(signals: RunSignals, grammar: Grammar, season: number): Trace {
  return seasonOf(season).trace(signals, grammar);
}

function lockEntry(season: number): LockEntry {
  const entry = LOCK[String(seasonOf(season).id)];
  if (entry === undefined) throw new Error(`assertion failed: season ${season} is in seasons.lock.json (run bun run seasons)`);
  return entry;
}

/**
 * Hash of every source file of the season, read from seasons.lock.json (a browser cannot
 * read source files). A piece names its renderer by this hash; tests fail when the lock
 * no longer matches the sources.
 */
export function rendererDigest(season: number): string {
  return lockEntry(season).digest;
}

export function isFrozen(season: number): boolean {
  return lockEntry(season).frozen;
}
