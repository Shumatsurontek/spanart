import { describe, expect, test } from "bun:test";
import { FIXTURES } from "../fixtures/generate";
import { buildPiece, verifyPiece } from "../src/manifest";
import { GRID } from "../src/limits";
import { parseOtlpJsonl } from "../src/otlp";
import { GRAMMARS, render } from "../src/render";
import { PALETTE } from "../src/render/palette";
import { encodePng } from "../src/render/png";
import { Prng } from "../src/render/prng";
import { type RunSignals, extractSignals } from "../src/signals";

const RUNS = ["nominal", "recovered-error", "deep", "wide"] as const;

function signalsOf(name: (typeof RUNS)[number]): RunSignals {
  return extractSignals(parseOtlpJsonl(FIXTURES[name]!()));
}

describe("rendering is deterministic", () => {
  for (const grammar of GRAMMARS) {
    for (const run of RUNS) {
      test(`${grammar} / ${run}`, () => {
        const signals = signalsOf(run);
        const pixels = render(signals, grammar);
        expect(pixels.length).toBe(GRID * GRID);
        expect(Math.max(...pixels)).toBeLessThan(PALETTE.length);
        expect(render(signals, grammar)).toEqual(pixels);
        // Golden digest: an unintended change to a renderer shows up here.
        expect(buildPiece(signals, grammar, "genai/1").manifest.pixelsDigest).toMatchSnapshot();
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
      expect(render(signalsOf("nominal"), grammar).includes(red)).toBe(false);
      expect(render(signalsOf("recovered-error"), grammar).includes(red)).toBe(true);
    });
  }
});

describe("verify", () => {
  test("a piece verifies from its signals", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, "growth", "genai/1");
    expect(verifyPiece(manifest, JSON.parse(JSON.stringify(signals)))).toEqual([]);
  });

  test("changed signals no longer match the manifest", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, "growth", "genai/1");
    signals.nodes[1]!.dur = (signals.nodes[1]!.dur + 1) % 16;
    const mismatches = verifyPiece(manifest, signals).map((line) => line.split(":")[0]);
    expect(mismatches).toContain("signalsDigest");
    expect(mismatches).toContain("pixelsDigest");
  });

  test("a manifest claiming another image is caught", () => {
    const signals = signalsOf("deep");
    const { manifest } = buildPiece(signals, "quilt", "genai/1");
    const forged = { ...manifest, pixelsDigest: `0x${"0".repeat(64)}` };
    expect(verifyPiece(forged, signals).map((line) => line.split(":")[0])).toEqual(["pixelsDigest"]);
  });
});

test("png is an indexed image of the scaled grid", () => {
  const png = encodePng(render(signalsOf("nominal"), "growth"), 4);
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer);
  expect(view.getUint32(16)).toBe(GRID * 4);
  expect(view.getUint32(20)).toBe(GRID * 4);
  expect(png[25]).toBe(3);
});

test("the generated renderer digest matches the renderer sources", async () => {
  const { computeRendererDigest } = await import("../scripts/renderer-digest");
  const { rendererDigest } = await import("../src/render");
  // If this fails, a renderer file changed: run `bun run digest`.
  expect(rendererDigest()).toBe(computeRendererDigest());
});
