// How many turns of the local Claude Code sessions extract, and why the others do not.
// Prints aggregates only.  bun run scripts/measure-sessions.ts [glob-root]

import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { encodePiece } from "../src/codec";
import { SpanartError } from "../src/errors";
import { readRuns } from "../src/input";
import { extractSignals } from "../src/signals";

const root = process.argv[2] ?? join(homedir(), ".claude", "projects");
const files = readdirSync(root).flatMap((project) => {
  const dir = join(root, project);
  if (!statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(dir, name));
});

const outcomes = new Map<string, number>();
const bump = (key: string) => outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
const nodeCounts: number[] = [];
const linkLengths: number[] = [];
let turns = 0;
let failedFiles = 0;
const started = performance.now();

for (const file of files) {
  let set: ReturnType<typeof readRuns>;
  try {
    set = readRuns(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof SpanartError)) throw error;
    failedFiles += 1;
    bump(`file: ${error.code}`);
    continue;
  }
  for (const run of set.runs) {
    turns += 1;
    try {
      const signals = extractSignals(run.spans);
      nodeCounts.push(signals.nodes.length);
      linkLengths.push(encodePiece({ signals, season: 0, grammar: "growth" }).length);
      bump("ok");
    } catch (error) {
      if (!(error instanceof SpanartError)) throw error;
      bump(error.code);
    }
  }
}

const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * q)] ?? 0;
console.log(`${files.length} files (${failedFiles} unreadable), ${turns} turns, ${Math.round(performance.now() - started)} ms`);
console.log(Object.fromEntries(outcomes));
console.log(`nodes per piece: p50 ${quantile(nodeCounts, 0.5)}, p90 ${quantile(nodeCounts, 0.9)}, p99 ${quantile(nodeCounts, 0.99)}, max ${quantile(nodeCounts, 1)}`);
console.log(`permalink chars: p50 ${quantile(linkLengths, 0.5)}, p90 ${quantile(linkLengths, 0.9)}, max ${quantile(linkLengths, 1)}`);
