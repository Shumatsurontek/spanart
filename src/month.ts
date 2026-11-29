// The last weeks of Claude Code sessions on this machine, as one garden.
// Node only: it walks ~/.claude/projects. Nothing here talks to the network.

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_GARDEN_PIECES, encodeGarden } from "./codec";
import { SpanartError } from "./errors";
import { RunReader, type RunSet } from "./input";
import { type RunSignals, extractSignals } from "./signals";
import { type Traits, describeTraits } from "./traits";

/** Claude Code keeps 30 days of sessions by default, so that is the window. */
export const DEFAULT_DAYS = 30;
/** Session files read in one scan. */
export const MAX_SESSION_FILES = 5_000;
const READ_CHUNK_BYTES = 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Pieces dropped per attempt when a garden link is too long. */
const LINK_SHRINK_STEP = 8;

export interface MonthPiece {
  signals: RunSignals;
  traits: Traits;
  /** Sorts pieces in the order they happened: file time, then turn. */
  order: number;
}

export interface Month {
  files: number;
  /** Files that could not be read, by error code. */
  unreadable: Map<string, number>;
  turns: number;
  /** Turns that could not be drawn, by error code. */
  undrawn: Map<string, number>;
  /** Every drawn turn, in order. */
  pieces: MonthPiece[];
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** Session logs modified since `sinceMs`, oldest first. */
export function findSessionFiles(root: string, sinceMs: number): { path: string; mtimeMs: number }[] {
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    throw new SpanartError("NO_SESSIONS", `no Claude Code sessions at ${root}`);
  }
  const files: { path: string; mtimeMs: number }[] = [];
  for (const project of projects) {
    const dir = join(root, project);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      const { mtimeMs } = statSync(path);
      if (mtimeMs < sinceMs) continue;
      if (files.length >= MAX_SESSION_FILES) {
        throw new SpanartError("TOO_MANY_SESSION_FILES", `more than ${MAX_SESSION_FILES} session files in the window`);
      }
      files.push({ path, mtimeMs });
    }
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs);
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

export function collectMonth(root: string, days: number, nowMs: number): Month {
  const files = findSessionFiles(root, nowMs - days * MS_PER_DAY);
  const month: Month = { files: files.length, unreadable: new Map(), turns: 0, undrawn: new Map(), pieces: [] };
  files.forEach((file, fileIndex) => {
    let set: RunSet;
    try {
      set = readRunsFromFile(file.path);
    } catch (error) {
      // One unreadable log (a session being written, an older format) must not hide the rest;
      // it is counted and reported, not dropped silently.
      if (!(error instanceof SpanartError)) throw error;
      bump(month.unreadable, error.code);
      return;
    }
    set.runs.forEach((run, runIndex) => {
      month.turns += 1;
      try {
        const signals = extractSignals(run.spans);
        month.pieces.push({ signals, traits: describeTraits(signals), order: fileIndex * 1_000_000 + runIndex });
      } catch (error) {
        if (!(error instanceof SpanartError)) throw error;
        bump(month.undrawn, error.code);
      }
    });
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
