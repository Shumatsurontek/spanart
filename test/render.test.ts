import { describe, expect, test } from "bun:test";
import { FIXTURES } from "../fixtures/generate";
import { buildPiece, pieceImage, verifyPiece } from "../src/manifest";
import { parseOtlpJsonl } from "../src/otlp";
import { GRAMMARS, render, rendererDigest, seasonOf } from "../src/render";
import { encodePng } from "../src/render/png";
import { Prng } from "../src/render/seasons/s0/prng";
import { type ErrorCode, SpanartError } from "../src/errors";
import { type Lock, computeSeasonDigests, frozenViolations, updateLock } from "../scripts/seasons";
import lock from "../seasons.lock.json";
import { type RunSignals, extractSignals } from "../src/signals";

const RUNS = ["nominal", "recovered-error", "deep", "wide"] as const;
const SEASON = 0;
const SPEC = { season: SEASON, adapter: "genai/1" } as const;
const { grid: GRID, palette: PALETTE } = seasonOf(SEASON);

function signalsOf(name: (typeof RUNS)[number]): RunSignals {
  return extractSignals(parseOtlpJsonl(FIXTURES[name]!()));
}

describe("rendering is deterministic", () => {
  for (const grammar of GRAMMARS) {
    for (const run of RUNS) {
      test(`${grammar} / ${run}`, () => {
        const signals = signalsOf(run);
        const pixels = render(signals, grammar, SEASON);
        expect(pixels.length).toBe(GRID * GRID);
        expect(Math.max(...pixels)).toBeLessThan(PALETTE.length);
        expect(render(signals, grammar, SEASON)).toEqual(pixels);
        // Golden digest: an unintended change to a renderer shows up here.
        expect(buildPiece(signals, { ...SPEC, grammar }).manifest.pixelsDigest).toMatchSnapshot();
      });
    }
  }

  test("the prng is a fixed integer sequence", () => {
    const prng = new Prng(`0x${"ab".repeat(32)}`);
    expect([prng.next(), prng.next(), prng.next()]).toMatchSnapshot();
  });
});

describe("a recovered error is visible", () => {
  for (const grammar of GRAMMARS) {
    test(`${grammar}: failure red appears only in the run that failed`, () => {
      const red = 14;
      expect(render(signalsOf("nominal"), grammar, SEASON).includes(red)).toBe(false);
      expect(render(signalsOf("recovered-error"), grammar, SEASON).includes(red)).toBe(true);
    });
  }
});

describe("verify", () => {
  test("a piece verifies from its signals", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, { ...SPEC, grammar: "growth" });
    expect(verifyPiece(manifest, JSON.parse(JSON.stringify(signals)))).toEqual([]);
  });

  test("changed signals no longer match the manifest", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, { ...SPEC, grammar: "growth" });
    signals.nodes[1]!.dur = (signals.nodes[1]!.dur + 1) % 16;
    const mismatches = verifyPiece(manifest, signals).map((line) => line.split(":")[0]);
    expect(mismatches).toContain("signalsDigest");
    expect(mismatches).toContain("pixelsDigest");
  });

  test("a manifest claiming another image is caught", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, { ...SPEC, grammar: "quilt" });
    const forged = { ...manifest, pixelsDigest: `0x${"0".repeat(64)}` };
    expect(verifyPiece(forged, signals).map((line) => line.split(":")[0])).toEqual(["pixelsDigest"]);
  });
});

test("png is an indexed image of the scaled grid", () => {
  const png = encodePng(pieceImage(buildPiece(signalsOf("nominal"), { ...SPEC, grammar: "growth" })), 4);
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer);
  expect(view.getUint32(16)).toBe(GRID * 4);
  expect(view.getUint32(20)).toBe(GRID * 4);
  expect(png[25]).toBe(3);
});

describe("seasons", () => {
  function expectCode(run: () => unknown, code: ErrorCode): void {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(SpanartError);
      expect((error as SpanartError).code).toBe(code);
      return;
    }
    throw new Error(`expected ${code}, but nothing was thrown`);
  }

  test("the lock file matches the season sources", () => {
    // If this fails, a season file changed: run `bun run seasons` (it refuses for a frozen season).
    const digests = computeSeasonDigests();
    expect(Object.fromEntries(Object.entries(lock).map(([season, entry]) => [season, entry.digest]))).toEqual(digests);
    expect(frozenViolations(lock, digests)).toEqual([]);
    expect(rendererDigest(SEASON)).toBe(digests[String(SEASON)]!);
  });

  test("a frozen season whose code changed, or vanished, is a violation; an open one is not", () => {
    const frozen: Lock = { "1": { digest: "0xaaa", frozen: true }, "2": { digest: "0xbbb", frozen: false }, "3": { digest: "0xccc", frozen: true } };
    expect(frozenViolations(frozen, { "1": "0xaaa", "2": "0xbbb", "3": "0xccc" })).toEqual([]);
    expect(frozenViolations(frozen, { "1": "0xEDITED", "2": "0xEDITED", "3": "0xccc" })).toEqual(["1"]);
    expect(frozenViolations(frozen, { "1": "0xaaa", "2": "0xbbb" })).toEqual(["3"]);
  });

  test("updating the lock keeps frozen flags and opens new seasons unfrozen", () => {
    const next = updateLock({ "1": { digest: "0xaaa", frozen: true } }, { "1": "0xaaa", "2": "0xnew" });
    expect(next).toEqual({ "1": { digest: "0xaaa", frozen: true }, "2": { digest: "0xnew", frozen: false } });
  });

  test("a season this build does not know is refused, never drawn with another", () => {
    expectCode(() => render(signalsOf("nominal"), "growth", 7), "UNKNOWN_SEASON");
    expectCode(() => buildPiece(signalsOf("nominal"), { season: 7, grammar: "growth", adapter: "x" }), "UNKNOWN_SEASON");
  });

  test("a branded season is a season like any other: its own colours, its own digest, its own pieces", () => {
    const signals = signalsOf("deep");
    const own = buildPiece(signals, { season: SEASON, grammar: "growth", adapter: "x" });
    const branded = buildPiece(signals, { season: 200, grammar: "growth", adapter: "x" });
    expect(seasonOf(200)).toMatchObject({ name: "ACME · DEMO", paletteId: "paper-16/0", grid: seasonOf(SEASON).grid });
    expect(seasonOf(200).palette).not.toEqual(seasonOf(SEASON).palette);
    expect(branded.manifest).toMatchObject({ season: 200, palette: "paper-16/0", signalsDigest: own.manifest.signalsDigest });
    expect(branded.manifest.rendererDigest).not.toBe(own.manifest.rendererDigest);
    // A piece of one season does not verify as a piece of the other.
    expect(verifyPiece(branded.manifest, signals)).toEqual([]);
    expect(verifyPiece({ ...branded.manifest, season: SEASON }, signals).map((line) => line.split(":")[0])).toEqual(["rendererDigest", "palette"]);
  });

  test("verify redraws in the season the manifest names", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, { ...SPEC, grammar: "growth" });
    expect(manifest.season).toBe(SEASON);
    expectCode(() => verifyPiece({ ...manifest, season: 7 }, signals), "UNKNOWN_SEASON");
  });
});

describe("drawing order", () => {
  for (const grammar of GRAMMARS) {
    test(`${grammar}: replaying the journal redraws the piece exactly`, async () => {
      const { trace } = await import("../src/render");
      const { replayOps } = await import("../src/render/season");
      for (const run of RUNS) {
        const drawn = trace(signalsOf(run), grammar, SEASON);
        const replayed = new Uint8Array(drawn.pixels.length);
        replayOps(replayed, drawn.ops, 0, drawn.ops.length);
        expect(Buffer.from(replayed).equals(Buffer.from(drawn.pixels))).toBe(true);
        expect(drawn.revealFrom).toBeLessThan(drawn.ops.length);
      }
    });
  }

  test("the plant's backdrop is the sky and the soil, complete before the plant starts", async () => {
    const { trace } = await import("../src/render");
    const { replayOps } = await import("../src/render/season");
    const drawn = trace(signalsOf("nominal"), "growth", SEASON);
    const backdrop = new Uint8Array(drawn.pixels.length).fill(255);
    replayOps(backdrop, drawn.ops, 0, drawn.revealFrom);
    expect(backdrop.includes(255)).toBe(false);
  });
});
