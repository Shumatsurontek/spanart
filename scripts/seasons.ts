// Maintains seasons.lock.json: one digest per season, and whether it is frozen.
//   bun run seasons            recompute; refuses to touch a frozen season whose code changed
//   bun run seasons --freeze N mark season N frozen: from then on its code may not change

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../src/hash";

export interface LockEntry {
  digest: string;
  frozen: boolean;
}
export type Lock = Record<string, LockEntry>;

const root = join(import.meta.dir, "..");
const seasonsDir = join(root, "src", "render", "seasons");
export const LOCK_PATH = join(root, "seasons.lock.json");

/** Digest of every source file of each season directory (s0, s1, ...), keyed by season number. */
export function computeSeasonDigests(): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const dir of readdirSync(seasonsDir).sort()) {
    const match = /^s(\d+)$/.exec(dir);
    if (match === null) continue;
    const files = readdirSync(join(seasonsDir, dir))
      .filter((name) => name.endsWith(".ts"))
      .sort();
    digests[match[1]!] = sha256Hex(files.map((name) => `${name}\n${readFileSync(join(seasonsDir, dir, name), "utf8")}`).join("\n"));
  }
  return digests;
}

/** Seasons whose code no longer matches a frozen lock entry, or that vanished. */
export function frozenViolations(lock: Lock, digests: Record<string, string>): string[] {
  return Object.entries(lock)
    .filter(([season, entry]) => entry.frozen && digests[season] !== entry.digest)
    .map(([season]) => season);
}

export function updateLock(lock: Lock, digests: Record<string, string>): Lock {
  const next: Lock = {};
  for (const [season, digest] of Object.entries(digests)) {
    next[season] = { digest, frozen: lock[season]?.frozen ?? false };
  }
  return next;
}

if (import.meta.main) {
  const lock = JSON.parse(readFileSync(LOCK_PATH, "utf8")) as Lock;
  const digests = computeSeasonDigests();
  const violations = frozenViolations(lock, digests);
  if (violations.length > 0) {
    console.error(`frozen season changed: ${violations.join(", ")}. A frozen season is never edited; start a new one.`);
    process.exit(1);
  }
  const next = updateLock(lock, digests);
  const freezeAt = process.argv.indexOf("--freeze");
  if (freezeAt !== -1) {
    const season = process.argv[freezeAt + 1];
    if (season === undefined || next[season] === undefined) {
      console.error("--freeze needs an existing season number");
      process.exit(1);
    }
    next[season].frozen = true;
  }
  writeFileSync(LOCK_PATH, `${JSON.stringify(next, null, 2)}\n`);
  for (const [season, entry] of Object.entries(next)) console.log(`season ${season}  ${entry.frozen ? "frozen" : "open  "}  ${entry.digest}`);
}
