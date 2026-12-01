// A garden as its owner publishes it: one small file, in a repository of their own, that
// any page running spanart can draw. Nobody hosts it for them, and there is no account.
//
// It says, for each day of the last year, how many runs there were, how many steps, and the
// kind of tool used most; and it carries the shape of a few plants. A day, never an hour;
// a shape, never a prompt, a command or a file name. The file is plain JSON so that its
// owner can read all of it before committing it.

import { z } from "zod";
import { TOOL_CLASSES } from "./adapters/tool-class";
import { type DayStat, MAX_CALENDAR_DAYS, dayOf, summariseDays } from "./calendar";
import { MAX_SIGNALS_CHARS, decodeSignals, encodeSignals } from "./codec";
import { SpanartError } from "./errors";
import { MAX_RECAP_PLANTS, recapPieces } from "./recap";
import type { RunSignals } from "./signals";

const PROFILE_VERSION = 0;
/** Longest published garden read. A full one measures about 30,000 characters. */
export const MAX_PROFILE_CHARS = 200_000;
const MAX_SEASON = 255;
const MAX_DAY = 100_000; // far past any real date, as days since 1970
const MAX_COUNT = 10_000_000;

export interface Profile {
  season: number;
  /** The last day the garden covers, in days since the epoch (UTC). */
  endDay: number;
  days: DayStat[];
  plants: RunSignals[];
}

/** The garden to publish from runs and when they started: the year up to now. */
export function buildProfile(runs: readonly { at: number; signals: RunSignals }[], season: number, nowMs: number): Profile {
  const endDay = dayOf(nowMs);
  const recent = runs.filter((run) => dayOf(run.at) > endDay - MAX_CALENDAR_DAYS && dayOf(run.at) <= endDay);
  if (recent.length === 0) throw new SpanartError("NO_SESSIONS", "no run in the last year to publish");
  return { season, endDay, days: summariseDays(recent), plants: recapPieces(recent.map((run) => run.signals)) };
}

const Count = z.number().int().min(0).max(MAX_COUNT);
// A day is [days before the end, runs, steps, tool class index or -1].
const File = z.object({
  v: z.literal(PROFILE_VERSION),
  season: z.number().int().min(0).max(MAX_SEASON),
  end: z.number().int().min(0).max(MAX_DAY),
  days: z.array(z.tuple([z.number().int().min(0).max(MAX_CALENDAR_DAYS), Count, Count, z.number().int().min(-1).max(TOOL_CLASSES.length - 1)])).max(MAX_CALENDAR_DAYS),
  plants: z.array(z.string().max(MAX_SIGNALS_CHARS)).min(1).max(MAX_RECAP_PLANTS),
});

export function encodeProfile(profile: Profile): string {
  const file: z.infer<typeof File> = {
    v: PROFILE_VERSION,
    season: profile.season,
    end: profile.endDay,
    days: profile.days.map((stat) => [profile.endDay - stat.day, stat.runs, stat.steps, stat.toolClass === null ? -1 : TOOL_CLASSES.indexOf(stat.toolClass)]),
    plants: profile.plants.map(encodeSignals),
  };
  // One day per line: a person can read what they are about to publish.
  return `${JSON.stringify(File.parse(file))
    .replace('"days":[', '"days":[\n')
    .replaceAll("],[", "],\n[")
    .replace('],"plants":[', '\n],\n"plants":[\n')
    .replaceAll('","', '",\n"')}\n`;
}

/** Read a published garden. Anything that is not one is refused, with where it went wrong and never what it held. */
export function decodeProfile(text: string): Profile {
  if (text.length > MAX_PROFILE_CHARS) throw new SpanartError("INVALID_PROFILE", `a garden file larger than ${MAX_PROFILE_CHARS} characters`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SpanartError("INVALID_PROFILE", "this garden file is not JSON");
  }
  const parsed = File.safeParse(json);
  if (!parsed.success) throw new SpanartError("INVALID_PROFILE", `this garden file is not one spanart wrote (at ${parsed.error.issues[0]?.path.join(".") || "its root"})`);
  const { season, end, days, plants } = parsed.data;
  const seen = new Set<number>();
  for (const [before] of days) {
    if (seen.has(before)) throw new SpanartError("INVALID_PROFILE", "a day appears twice in this garden file");
    seen.add(before);
  }
  let decoded: RunSignals[];
  try {
    decoded = plants.map(decodeSignals);
  } catch (error) {
    if (!(error instanceof SpanartError)) throw error;
    throw new SpanartError("INVALID_PROFILE", "a plant in this garden file does not decode");
  }
  return {
    season,
    endDay: end,
    days: days.map(([before, runs, steps, toolClass]) => ({ day: end - before, runs, steps, toolClass: toolClass === -1 ? null : TOOL_CLASSES[toolClass]! })).sort((a, b) => a.day - b.day),
    plants: decoded,
  };
}
