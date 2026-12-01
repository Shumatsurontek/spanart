import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { codexFixture } from "../fixtures/codex";
import { CANARY, FIXTURES } from "../fixtures/generate";
import { SessionBuilder, sessionFixture } from "../fixtures/session";
import { showcaseSignals } from "../fixtures/showcase";
import { decodeGarden, decodePiece } from "../src/codec";
import { SpanartError, card, piece, runs, verifyPiece } from "../src/embed";
import { MAX_NODES } from "../src/limits";

describe("the library", () => {
  test("dist/spanart.js is the current bundle of the sources", async () => {
    const { EMBED_PATH, bundleEmbed } = await import("../scripts/build-embed");
    // If this fails, the library sources changed: run `bun run build:embed`.
    expect(readFileSync(EMBED_PATH, "utf8")).toBe(await bundleEmbed());
  });

  test("reads every kind of input, and says how", () => {
    expect(runs(sessionFixture())).toMatchObject({ adapter: "claude-code/0", notes: [] });
    expect(runs(codexFixture()).adapter).toBe("codex/0");
    expect(runs(FIXTURES.nominal!()).adapter).toBe("genai/1");
    for (const read of [runs(sessionFixture()), runs(codexFixture())]) {
      expect(read.runs.every((run) => run.signals !== null && run.refused === null)).toBe(true);
    }
    expect(() => runs('{"hello": "world"}')).toThrow(SpanartError);
  });

  test("a run it cannot reduce is reported with its reason, not dropped", () => {
    // One turn of more tool calls than a piece can hold, next to an ordinary one.
    const huge = Array.from({ length: MAX_NODES }, () => ({ thinkMs: 10, tokens: 1_000, tools: [{ name: "Read", ms: 5 }] }));
    const text = new SessionBuilder().turn(huge).turn([{ thinkMs: 10, tokens: 1_000, tools: [] }]).build();
    const read = runs(text);
    expect(read.runs.map((run) => [run.id, run.signals === null, run.refused])).toEqual([
      ["turn-1", true, "TOO_MANY_NODES"],
      ["turn-2", false, null],
    ]);
  });

  test("a piece carries what a product needs to show it, share it and prove it", () => {
    const [signals] = showcaseSignals();
    const drawn = piece(signals, { adapter: "test" });
    expect(drawn.pixels.length).toBe(drawn.grid * drawn.grid);
    expect(drawn.title).toBe(drawn.traits.title);
    expect(verifyPiece(drawn.manifest, signals)).toEqual([]);
    expect(decodePiece(drawn.link!)).toMatchObject({ signals, season: 0, grammar: "growth" });
    const view = new DataView(drawn.png(4).buffer);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([drawn.grid * 4, drawn.grid * 4]);
    // Another season and grammar: another renderer, other pixels, the same signals.
    const branded = piece(signals, { season: 200, grammar: "quilt" });
    expect(branded.manifest).toMatchObject({ season: 200, grammar: "quilt", signalsDigest: drawn.manifest.signalsDigest });
    expect(branded.manifest.pixelsDigest).not.toBe(drawn.manifest.pixelsDigest);
  });

  test("what is given as signals is validated: a product can pass what it stored", () => {
    const [signals] = showcaseSignals();
    expect(piece(JSON.parse(JSON.stringify(signals))).manifest.signalsDigest).toBe(piece(signals).manifest.signalsDigest);
    for (const bad of [null, {}, { v: 0, nodes: [] }, { ...signals, nodes: Array.from({ length: MAX_NODES + 1 }, () => signals!.nodes[0]) }]) {
      expect(() => piece(bad)).toThrow(SpanartError);
      expect(() => card([bad])).toThrow(SpanartError);
    }
  });

  test("a card of many runs, with a link when they fit one", () => {
    const some = showcaseSignals();
    const made = card(some, { days: 30, agents: ["CODEX"] });
    const view = new DataView(made.png.buffer, made.png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1440, 810]);
    expect(made.plants).toBe(some.length);
    expect(decodeGarden(made.link!).pieces).toEqual(some);
    // More runs than a link carries: the card is still made, the link is not.
    const many = Array.from({ length: 200 }, (_, n) => some[n % some.length]!);
    expect(card(many)).toMatchObject({ link: null, plants: 21 });
  });

  test("content never reaches a piece or a card", () => {
    for (const text of [sessionFixture(true), codexFixture(true)]) {
      const read = runs(text);
      expect(JSON.stringify(read)).not.toContain(CANARY);
      const signals = read.runs.map((run) => run.signals!);
      const drawn = signals.map((one) => piece(one));
      expect(JSON.stringify(drawn.map(({ title, traits, manifest, link }) => ({ title, traits, manifest, link })))).not.toContain(CANARY);
      expect(card(signals).link).not.toContain(CANARY);
    }
  });
});
