// Runs kept on this machine, so a garden outlives the logs it came from: Claude Code
// deletes a session after 30 days, and a year in review needs the year.
//
// One file, ~/.spanart/garden.jsonl, one line per run: when it started and its signals, the
// same closed list of numbers and categories a link carries. Never a prompt, a command, a
// path or a file name. Node only; nothing here talks to the network.

import { appendFileSync, closeSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_SIGNALS_CHARS, decodeSignals, encodeSignals } from "./codec";
import { SpanartError } from "./errors";
import type { RunSignals } from "./signals";

const KEEP_VERSION = 0;
/** Runs one garden file holds. At two thousand turns a month, about eight years. */
export const MAX_KEPT_RUNS = 200_000;
const MAX_LINE_CHARS = MAX_SIGNALS_CHARS + 128;
const READ_CHUNK_BYTES = 1024 * 1024;
const ID_PATTERN = /^[0-9a-f]{16}$/;

export interface KeptRun {
  /** Names the run (its log and its place in it, hashed), so it is kept once. */
  id: string;
  /** When the run started, in milliseconds since the epoch. */
  at: number;
  signals: RunSignals;
}

export interface Kept {
  runs: KeptRun[];
  /** Lines that could not be read: cut short, or written by a newer version. */
  damaged: number;
}

export function keepFile(home: string): string {
  return join(home, ".spanart", "garden.jsonl");
}

function parseLine(line: string): KeptRun | null {
  if (line.length > MAX_LINE_CHARS) return null;
  try {
    const { v, id, at, s } = JSON.parse(line) as Record<string, unknown>;
    if (v !== KEEP_VERSION || typeof id !== "string" || !ID_PATTERN.test(id) || typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || typeof s !== "string") return null;
    return { id, at, signals: decodeSignals(s) };
  } catch (error) {
    // Not JSON, or signals that do not decode: a damaged line, counted by the caller.
    if (error instanceof SyntaxError || error instanceof SpanartError) return null;
    throw error;
  }
}

/** Every run kept in the file, each once. A missing file is an empty garden. */
export function readKept(path: string): Kept {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { runs: [], damaged: 0 };
    throw error;
  }
  const kept: Kept = { runs: [], damaged: 0 };
  const seen = new Set<string>();
  const take = (line: string): void => {
    if (line.trim() === "") return;
    const run = parseLine(line);
    if (run === null) kept.damaged += 1;
    // Two commands running at once can both append a run: the first copy is the one read.
    else if (!seen.has(run.id)) {
      if (kept.runs.length >= MAX_KEPT_RUNS) throw new SpanartError("KEEP_FULL", `more than ${MAX_KEPT_RUNS} runs in ${path}`);
      seen.add(run.id);
      kept.runs.push(run);
    }
  };
  try {
    const decoder = new TextDecoder();
    const buffer = new Uint8Array(READ_CHUNK_BYTES);
    let carry = "";
    for (;;) {
      const read = readSync(fd, buffer, 0, READ_CHUNK_BYTES, null);
      if (read === 0) break;
      const parts = (carry + decoder.decode(buffer.subarray(0, read), { stream: true })).split("\n");
      carry = parts.pop() ?? "";
      for (const line of parts) take(line);
    }
    take(carry + decoder.decode());
  } finally {
    closeSync(fd);
  }
  return kept;
}

/**
 * Add the runs not yet in the file. Answers how many were added. Refuses, loudly, when
 * the file is full: silently dropping runs would be a garden with holes nobody knows about.
 */
export function keepRuns(path: string, runs: readonly KeptRun[], already: readonly KeptRun[], limit = MAX_KEPT_RUNS): number {
  const known = new Set(already.map((run) => run.id));
  const fresh: KeptRun[] = [];
  for (const run of runs) {
    if (known.has(run.id)) continue;
    known.add(run.id);
    fresh.push(run);
  }
  if (fresh.length === 0) return 0;
  if (known.size > limit) throw new SpanartError("KEEP_FULL", `${path} would hold more than ${limit} runs`);
  // Readable by its owner only: it says when this person worked, and how much.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, fresh.map((run) => `${JSON.stringify({ v: KEEP_VERSION, id: run.id, at: run.at, s: encodeSignals(run.signals) })}\n`).join(""), { mode: 0o600 });
  return fresh.length;
}
