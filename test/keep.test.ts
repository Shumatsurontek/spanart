import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CANARY } from "../fixtures/generate";
import { sessionFixture } from "../fixtures/session";
import { showcaseSignals } from "../fixtures/showcase";
import { MAX_SIGNALS_CHARS, decodeSignals, encodeSignals } from "../src/codec";
import { SpanartError } from "../src/errors";
import { type KeptRun, keepFile, keepRuns, readKept } from "../src/keep";
import { SETTLED_AFTER_MS, collectMonth } from "../src/month";

const pieces = showcaseSignals();
const run = (n: number, at = 1_800_000_000_000 + n): KeptRun => ({ id: n.toString(16).padStart(16, "0"), at, signals: pieces[n % pieces.length]! });
const home = () => mkdtempSync(join(tmpdir(), "spanart-keep-"));

describe("signals as text", () => {
  test("every run comes back the same, within the stated length", () => {
    for (const signals of pieces) {
      const encoded = encodeSignals(signals);
      expect(encoded.length).toBeLessThanOrEqual(MAX_SIGNALS_CHARS);
      expect(decodeSignals(encoded)).toEqual(signals);
    }
  });

  test("what is not signals is refused", () => {
    for (const text of ["", "1abc", "s!!!", `s${"A".repeat(MAX_SIGNALS_CHARS)}`]) expect(() => decodeSignals(text)).toThrow(SpanartError);
  });
});

describe("kept runs", () => {
  test("a missing file is an empty garden; kept runs come back, each once", () => {
    const path = keepFile(home());
    expect(readKept(path)).toEqual({ runs: [], damaged: 0 });
    expect(keepRuns(path, [run(1), run(2), run(1)], [])).toBe(2);
    const kept = readKept(path);
    expect(kept).toEqual({ runs: [run(1), run(2)], damaged: 0 });
    // Keeping again adds only what is new.
    expect(keepRuns(path, [run(2), run(3)], kept.runs)).toBe(1);
    expect(readKept(path).runs.map((kept) => kept.id)).toEqual([run(1).id, run(2).id, run(3).id]);
    expect(keepRuns(path, [run(3)], readKept(path).runs)).toBe(0);
  });

  test("the file is for its owner only", () => {
    const path = keepFile(home());
    keepRuns(path, [run(1)], []);
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(statSync(join(path, "..")).mode & 0o077).toBe(0);
  });

  test("a damaged line is counted and skipped; a run written twice is read once", () => {
    const path = keepFile(home());
    keepRuns(path, [run(1)], []);
    const [good] = readFileSync(path, "utf8").split("\n");
    appendFileSync(path, `{not json\n${good!.slice(0, 40)}\n${JSON.stringify({ v: 9, id: run(2).id, at: 1, s: "s" })}\n${JSON.stringify({ v: 0, id: "short", at: 1, s: "s" })}\n${good}\n`);
    keepRuns(path, [run(4)], [run(1)]);
    expect(readKept(path)).toEqual({ runs: [run(1), run(4)], damaged: 4 });
  });

  test("a full file refuses more, loudly, and is left as it was", () => {
    const path = keepFile(home());
    keepRuns(path, [run(1), run(2)], [], 2);
    const before = readFileSync(path, "utf8");
    try {
      keepRuns(path, [run(3)], readKept(path).runs, 2);
      throw new Error("expected KEEP_FULL");
    } catch (error) {
      expect((error as SpanartError).code).toBe("KEEP_FULL");
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("only the shape is kept: no content of the session reaches the file", () => {
    const root = home();
    const project = join(root, "projects", "p");
    mkdirSync(project, { recursive: true });
    const log = join(project, "session.jsonl");
    writeFileSync(log, sessionFixture(true));
    const now = Date.parse("2026-01-02T00:00:00Z");
    utimesSync(log, new Date(now - 3_600_000), new Date(now - 3_600_000));
    const month = collectMonth([{ name: "Claude Code", root: join(root, "projects"), depth: 1 }], 30, now);
    const path = keepFile(root);
    expect(keepRuns(path, month.pieces.filter((piece) => piece.keepable), [])).toBe(month.pieces.length);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain("session.jsonl");
    expect(readKept(path).runs.map((kept) => kept.signals)).toEqual(month.pieces.map((piece) => piece.signals));
  });
});

describe("the month, with what was kept", () => {
  const NOW = Date.parse("2026-01-20T00:00:00Z");
  function machine(ageMs: number) {
    const root = home();
    const project = join(root, "projects", "p");
    mkdirSync(project, { recursive: true });
    const log = join(project, "session.jsonl");
    writeFileSync(log, sessionFixture());
    utimesSync(log, new Date(NOW - ageMs), new Date(NOW - ageMs));
    return { sources: [{ name: "Claude Code", root: join(root, "projects"), depth: 1 }], log };
  }

  test("a run whose session was deleted comes back from the kept file, in its place in time", () => {
    const { sources, log } = machine(3_600_000);
    const live = collectMonth(sources, 30, NOW);
    const kept: KeptRun[] = live.pieces.map(({ id, at, signals }) => ({ id, at, signals }));
    // The same month while the log is there: nothing is restored, nothing is doubled.
    expect(collectMonth(sources, 30, NOW, kept)).toMatchObject({ restored: 0, turns: live.turns });

    rmSync(log);
    const after = collectMonth(sources, 30, NOW, kept);
    expect(after.restored).toBe(live.pieces.length);
    expect(after.pieces.map((piece) => [piece.id, piece.at, piece.order])).toEqual(live.pieces.map((piece) => [piece.id, piece.at, piece.order]));
    expect(after.pieces.every((piece) => !piece.keepable)).toBe(true);
  });

  test("a kept run outside the stretch asked for stays out", () => {
    const { sources, log } = machine(3_600_000);
    const kept = collectMonth(sources, 30, NOW).pieces.map(({ id, at, signals }) => ({ id, at, signals }));
    rmSync(log);
    // The fixture's runs are dated 1 January: nineteen days before, inside 30, outside 7.
    expect(collectMonth(sources, 30, NOW, kept).restored).toBe(kept.length);
    expect(collectMonth(sources, 7, NOW, kept).restored).toBe(0);
    // A run dated after now is not from this machine's past.
    expect(collectMonth(sources, 30, NOW, [{ ...kept[0]!, id: "f".repeat(16), at: NOW + 1 }]).restored).toBe(0);
  });

  test("a session still being written is drawn, not kept yet", () => {
    const fresh = machine(SETTLED_AFTER_MS - 1_000);
    expect(collectMonth(fresh.sources, 30, NOW).pieces.every((piece) => !piece.keepable)).toBe(true);
    const settled = machine(SETTLED_AFTER_MS);
    expect(collectMonth(settled.sources, 30, NOW).pieces.every((piece) => piece.keepable)).toBe(true);
  });
});
