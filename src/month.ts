// The last weeks of agent sessions on this machine, as one garden.
// Node only: it walks the folders where Claude Code and Codex keep their logs. Nothing here
// talks to the network.

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { MAX_GARDEN_PIECES, encodeGarden } from "./codec";
import { SpanartError } from "./errors";
import { sha256Bare } from "./hash";
import { RunReader, type RunSet } from "./input";
import type { KeptRun } from "./keep";
import { type RunSignals, extractSignals } from "./signals";
import { type Traits, describeTraits } from "./traits";

/** Claude Code keeps 30 days of sessions by default, so that is the window. */
export const DEFAULT_DAYS = 30;
/** Session files read in one scan. */
export const MAX_SESSION_FILES = 5_000;
const READ_CHUNK_BYTES = 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NS_PER_MS = 1_000_000n;
/**
 * A log written to this recently may be a session still running, its last turn unfinished.
 * Its runs are drawn, but not kept yet: a kept run is never rewritten.
 */
export const SETTLED_AFTER_MS = 10 * 60 * 1000;
const RUN_ID_CHARS = 16;
/** Pieces dropped per attempt when a garden link is too long. */
const LINK_SHRINK_STEP = 8;

export interface MonthPiece {
  /** Names the run (its log's file name and its place in it, hashed), so it is kept once. */
  id: string;
  /** When the run started, in milliseconds since the epoch. */
  at: number;
  signals: RunSignals;
  traits: Traits;
  /** Position in the garden: the order the work happened. */
  order: number;
  /** Read from a log on this machine and finished, so it can be kept. False for a run that came from the kept file. */
  keepable: boolean;
}

/** Where an agent keeps its session logs, and how many folders deep under there they sit. */
export interface SessionSource {
  name: string;
  root: string;
  depth: number;
}

/** ~/.claude/projects/<project>/*.jsonl and ~/.codex/sessions/<year>/<month>/<day>/*.jsonl. */
export function defaultSources(home: string): SessionSource[] {
  return [
    { name: "Claude Code", root: join(home, ".claude", "projects"), depth: 1 },
    { name: "Codex", root: join(home, ".codex", "sessions"), depth: 3 },
  ];
}

export interface Month {
  /** Session files in the window, by where they came from. */
  sources: Map<string, number>;
  files: number;
  /** Files that could not be read, by error code. */
  unreadable: Map<string, number>;
  turns: number;
  /** Turns that could not be drawn, by error code. */
  undrawn: Map<string, number>;
  /** Runs whose log is gone, brought back from the kept file. */
  restored: number;
  /** Every drawn turn, in order. */
  pieces: MonthPiece[];
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * Session logs under `root`, exactly `depth` folders down, modified since `sinceMs`.
 * Null when the folder does not exist: that agent is not used on this machine.
 */
export function findSessionFiles(root: string, sinceMs: number, depth = 1): { path: string; mtimeMs: number }[] | null {
  const files: { path: string; mtimeMs: number }[] = [];
  const walk = (dir: string, left: number): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (left > 0) {
        if (stat.isDirectory()) walk(path, left - 1);
        continue;
      }
      if (!name.endsWith(".jsonl") || stat.mtimeMs < sinceMs) continue;
      if (files.length >= MAX_SESSION_FILES) {
        throw new SpanartError("TOO_MANY_SESSION_FILES", `more than ${MAX_SESSION_FILES} session files in the window`);
      }
      files.push({ path, mtimeMs: stat.mtimeMs });
    }
  };
  try {
    readdirSync(root);
  } catch {
    return null;
  }
  walk(root, depth);
  return files;
}

/** Read a file line by line in fixed chunks: a session log can exceed 100 MB. */
export function readRunsFromFile(path: string): RunSet {
  const reader = new RunReader();
  const decoder = new TextDecoder();
  const buffer = new Uint8Array(READ_CHUNK_BYTES);
  const fd = openSync(path, "r");
  try {
    let carry = "";
    for (;;) {
      const read = readSync(fd, buffer, 0, READ_CHUNK_BYTES, null);
      if (read === 0) break;
      const parts = (carry + decoder.decode(buffer.subarray(0, read), { stream: true })).split("\n");
      carry = parts.pop() ?? "";
      for (const line of parts) reader.push(line);
    }
    reader.push(carry + decoder.decode());
  } finally {
    closeSync(fd);
  }
  return reader.finish();
}

/**
 * The runs of the last `days` days: those whose logs are on this machine, and those kept
 * from logs that are gone. A run in both is read from its log.
 */
export function collectMonth(sources: SessionSource[], days: number, nowMs: number, kept: readonly KeptRun[] = []): Month {
  const sinceMs = nowMs - days * MS_PER_DAY;
  const month: Month = { sources: new Map(), files: 0, unreadable: new Map(), turns: 0, undrawn: new Map(), restored: 0, pieces: [] };
  const files: { path: string; mtimeMs: number }[] = [];
  for (const source of sources) {
    const found = findSessionFiles(source.root, sinceMs, source.depth);
    if (found === null) continue;
    month.sources.set(source.name, found.length);
    files.push(...found);
  }
  if (month.sources.size === 0) throw new SpanartError("NO_SESSIONS", `no agent sessions at ${sources.map((source) => source.root).join(" or ")}`);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  month.files = files.length;
  const read = new Set<string>();
  for (const file of files) {
    let set: RunSet;
    try {
      set = readRunsFromFile(file.path);
    } catch (error) {
      // One unreadable log (a session being written, an older format) must not hide the rest;
      // it is counted and reported, not dropped silently.
      if (!(error instanceof SpanartError)) throw error;
      bump(month.unreadable, error.code);
      continue;
    }
    const keepable = nowMs - file.mtimeMs >= SETTLED_AFTER_MS;
    for (const run of set.runs) {
      month.turns += 1;
      // The file's name and the turn, hashed: enough to know a run again, and it says nothing.
      const id = sha256Bare(`${basename(file.path)}:${run.id}`).slice(0, RUN_ID_CHARS);
      read.add(id);
      try {
        const signals = extractSignals(run.spans);
        const startNs = run.spans.reduce((first, span) => (span.startNs < first ? span.startNs : first), run.spans[0]!.startNs);
        month.pieces.push({ id, at: Number(startNs / NS_PER_MS), signals, traits: describeTraits(signals), order: 0, keepable });
      } catch (error) {
        if (!(error instanceof SpanartError)) throw error;
        bump(month.undrawn, error.code);
      }
    }
  }
  for (const run of kept) {
    if (read.has(run.id) || run.at < sinceMs || run.at > nowMs) continue;
    month.restored += 1;
    month.turns += 1;
    month.pieces.push({ id: run.id, at: run.at, signals: run.signals, traits: describeTraits(run.signals), order: 0, keepable: false });
  }
  // Oldest first, whichever agent ran it and wherever it was read from. Runs read from one
  // log already follow each other; the sort is stable, so equal times keep that order.
  month.pieces.sort((a, b) => a.at - b.at);
  month.pieces.forEach((piece, position) => {
    piece.order = position;
  });
  return month;
}

/** The largest turns, back in the order they happened. */
export function largestInOrder(pieces: MonthPiece[], count: number): MonthPiece[] {
  return [...pieces]
    .sort((a, b) => b.signals.nodes.length - a.signals.nodes.length)
    .slice(0, count)
    .sort((a, b) => a.order - b.order);
}

/** A garden link of the largest turns that fits the link limit. */
export function gardenLink(pieces: MonthPiece[], season: number): { link: string; kept: number } {
  if (pieces.length === 0) throw new SpanartError("NO_SESSIONS", "no turn in the window could be drawn");
  // Bounded: at most MAX_GARDEN_PIECES / LINK_SHRINK_STEP attempts, then a single piece.
  for (let count = Math.min(MAX_GARDEN_PIECES, pieces.length); count >= 1; count = count > LINK_SHRINK_STEP ? count - LINK_SHRINK_STEP : count - 1) {
    try {
      const kept = largestInOrder(pieces, count);
      return { link: encodeGarden({ season, pieces: kept.map((piece) => piece.signals) }), kept: kept.length };
    } catch (error) {
      if (!(error instanceof SpanartError) || error.code !== "PERMALINK_TOO_LONG") throw error;
    }
  }
  throw new SpanartError("PERMALINK_TOO_LONG", "even one piece does not fit a garden link");
}
