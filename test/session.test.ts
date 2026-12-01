import { describe, expect, test } from "bun:test";
import { CANARY, FIXTURES } from "../fixtures/generate";
import { SessionBuilder, sessionFixture } from "../fixtures/session";
import { MAX_TURNS, SESSION_ADAPTER_ID, parseSession } from "../src/adapters/claude-code";
import { canonicalSignals, signalsDigest } from "../src/canonical";
import { decodePiece, encodePiece, MAX_PERMALINK_CHARS } from "../src/codec";
import { SpanartError, type ErrorCode } from "../src/errors";
import { RunReader, readRuns, selectRun } from "../src/input";
import { extractSignals } from "../src/signals";
import { describeTraits } from "../src/traits";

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

const bigintSafe = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

describe("claude code session adapter", () => {
  test("one run per turn that reached the model", () => {
    const turns = parseSession(sessionFixture());
    expect(turns.map((turn) => turn.ordinal)).toEqual([1, 2, 3]);
  });

  test("a prompt answered locally is not a run, and keeps its ordinal", () => {
    const text = new SessionBuilder().turn([{ thinkMs: 100, tokens: 1_000, tools: [] }]).localCommand().turn([{ thinkMs: 100, tokens: 1_000, tools: [] }]).build();
    expect(parseSession(text).map((turn) => turn.ordinal)).toEqual([1, 3]);
  });

  test("a message split over several lines is one model call, with usage counted once", () => {
    const signals = extractSignals(parseSession(sessionFixture())[0]!.spans);
    const models = signals.nodes.filter((node) => node.kind === "model");
    expect(models.length).toBe(5);
    // 22,000 tokens is bucket 14 (2^14 = 16,384); counted three times it would be bucket 16.
    expect(models[0]!.tok).toBe(14);
  });

  test("a failed tool followed by the same tool is a retry", () => {
    const { nodes } = extractSignals(parseSession(sessionFixture())[0]!.spans);
    expect(nodes.map((node) => `${node.kind}:${node.toolClass ?? "-"}:${node.status}`)).toEqual([
      "agent:-:ok",
      "model:-:ok",
      "tool:file:ok",
      "tool:file:ok",
      "model:-:ok",
      "tool:code:error",
      "model:-:ok",
      "tool:code:ok",
      "model:-:ok",
      "tool:file:ok",
      "model:-:ok",
    ]);
    expect(nodes[7]!.retryOf).toBe(5);
  });

  test("tool classes for Claude Code's own tools", () => {
    const { nodes } = extractSignals(parseSession(sessionFixture())[2]!.spans);
    expect(nodes.filter((node) => node.kind === "tool").map((node) => node.toolClass)).toEqual(["search", "delegate", "comms"]);
  });

  test("content never reaches the spans or the signals", () => {
    const text = sessionFixture(true);
    expect(text.split(CANARY).length).toBeGreaterThan(50);
    const turns = parseSession(text);
    expect(JSON.stringify(turns, bigintSafe)).not.toContain(CANARY);
    for (const turn of turns) expect(canonicalSignals(extractSignals(turn.spans))).not.toContain(CANARY);
    // The canary changes no signal: content has no influence on the piece.
    expect(turns.map((turn) => signalsDigest(extractSignals(turn.spans)))).toEqual(
      parseSession(sessionFixture()).map((turn) => signalsDigest(extractSignals(turn.spans))),
    );
  });

  test("errors name the line, never its content", () => {
    const bad = `${sessionFixture()}{"type":"user","timestamp":"not a date ${CANARY}","message":{"content":"${CANARY}"}}\n`;
    expectCode(() => parseSession(bad), "SESSION_PARSE");
    const shape = `{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"content":{"${CANARY}":1}}}`;
    for (const text of [bad, shape, `{"type":"user" ${CANARY}`]) {
      try {
        parseSession(text);
        throw new Error("expected a parse error");
      } catch (error) {
        expect(error).toBeInstanceOf(SpanartError);
        expect((error as Error).message).not.toContain(CANARY);
      }
    }
  });

  test("TOO_MANY_TURNS", () => {
    const builder = new SessionBuilder();
    for (let i = 0; i <= MAX_TURNS; i++) builder.prompt();
    expectCode(() => parseSession(builder.build()), "TOO_MANY_TURNS");
  });
});

describe("input detection", () => {
  test("a session log and an OTLP file are told apart, fed line by line", () => {
    expect(readRuns(sessionFixture())).toMatchObject({ adapter: SESSION_ADAPTER_ID });
    const otlp = readRuns(FIXTURES.nominal!());
    expect(otlp.adapter).toBe("genai/1");
    expect(otlp.runs.length).toBe(1);

    const reader = new RunReader();
    for (const line of sessionFixture().split("\n")) reader.push(line);
    expect(reader.finish().runs.map((run) => run.id)).toEqual(["turn-1", "turn-2", "turn-3"]);
  });

  test("an exact id wins over a prefix", () => {
    const builder = new SessionBuilder();
    for (let i = 0; i < 12; i++) builder.turn([{ thinkMs: 10, tokens: 500, tools: [] }]);
    const set = readRuns(builder.build());
    expect(selectRun(set, "turn-1").id).toBe("turn-1");
    expectCode(() => selectRun(set, "turn-"), "TRACE_NOT_FOUND");
  });
});

describe("permalink codec", () => {
  const everySignals = () => [
    ...(["nominal", "recovered-error", "deep", "wide"] as const).map((name) => extractSignals(readRuns(FIXTURES[name]!()).runs[0]!.spans)),
    ...parseSession(sessionFixture()).map((turn) => extractSignals(turn.spans)),
  ];

  test("round trip keeps the digest, so the link redraws the same piece", () => {
    for (const signals of everySignals()) {
      for (const grammar of ["growth", "quilt"] as const) {
        const decoded = decodePiece(encodePiece({ signals, season: 3, grammar }));
        expect(decoded).toEqual({ signals, season: 3, grammar });
        expect(signalsDigest(decoded.signals)).toBe(signalsDigest(signals));
      }
    }
  });

  test("links are short and URL-safe", () => {
    for (const signals of everySignals()) {
      const link = encodePiece({ signals, season: 0, grammar: "growth" });
      expect(link).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(link.length).toBeLessThan(1000);
    }
  });

  test("a damaged or hostile link is rejected, never half-decoded", () => {
    const link = encodePiece({ signals: everySignals()[1]!, season: 0, grammar: "growth" });
    expectCode(() => decodePiece(`9${link.slice(1)}`), "PERMALINK_DECODE");
    expectCode(() => decodePiece(link.slice(0, link.length - 6)), "PERMALINK_DECODE");
    expectCode(() => decodePiece("1!!!"), "PERMALINK_DECODE");
    expectCode(() => decodePiece(`1${"A".repeat(MAX_PERMALINK_CHARS)}`), "PERMALINK_TOO_LONG");
    expectCode(() => encodePiece({ signals: everySignals()[0]!, season: 256, grammar: "growth" }), "UNKNOWN_SEASON");
  });

  test("a link made before seasons existed still opens, as season 0", () => {
    // Produced by the first public commit for turn 1 of the session fixture.
    const legacy = "0Y-BmYOBjsGcQBDLY-RXZWNnZGRTZ2IGkIAMPuzD_QnZuYVmQrKwyv6I4j7IhAxOQY2gNVMpibQ2U4LK25wcA";
    const signals = extractSignals(parseSession(sessionFixture())[0]!.spans);
    expect(decodePiece(legacy)).toEqual({ signals, season: 0, grammar: "growth" });
  });
});

describe("traits", () => {
  test("named from the signals alone", () => {
    const [first, second, third] = parseSession(sessionFixture()).map((turn) => describeTraits(extractSignals(turn.spans)));
    expect(first).toMatchObject({ species: "Ivory", size: "Sapling", steps: 10, scars: 1, regrowth: 1, title: "Ivory Sapling, 1 scar" });
    expect(second).toMatchObject({ species: "Evergreen", size: "Sprout", scars: 0, title: "Evergreen Sprout" });
    expect(third).toMatchObject({ species: "Coral", branches: 1 });
  });
});

describe("garden link", () => {
  const pieces = () => parseSession(sessionFixture()).map((turn) => extractSignals(turn.spans));

  test("round trip keeps every piece, in order", async () => {
    const { decodeGarden, encodeGarden } = await import("../src/codec");
    const garden = { season: 2, pieces: pieces() };
    const link = encodeGarden(garden);
    expect(link).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeGarden(link)).toEqual(garden);
  });

  test("size bounds, damage and expansion are refused", async () => {
    const { decodeGarden, encodeGarden, MAX_GARDEN_PIECES, MAX_GARDEN_CHARS } = await import("../src/codec");
    const one = pieces()[1]!;
    expectCode(() => encodeGarden({ season: 0, pieces: [] }), "GARDEN_SIZE");
    expectCode(() => encodeGarden({ season: 0, pieces: Array.from({ length: MAX_GARDEN_PIECES + 1 }, () => one) }), "GARDEN_SIZE");
    expect(decodeGarden(encodeGarden({ season: 0, pieces: Array.from({ length: MAX_GARDEN_PIECES }, () => one) })).pieces.length).toBe(MAX_GARDEN_PIECES);

    const link = encodeGarden({ season: 0, pieces: pieces() });
    expectCode(() => decodeGarden(link.slice(0, link.length - 8)), "PERMALINK_DECODE");
    expectCode(() => decodeGarden(`1${"A".repeat(MAX_GARDEN_CHARS)}`), "PERMALINK_TOO_LONG");

    // A tiny link that inflates to megabytes of zeros: rejected, not expanded.
    const { deflateSync } = await import("fflate");
    const bomb = Buffer.from(deflateSync(new Uint8Array(20_000_000))).toString("base64url");
    expect(bomb.length).toBeLessThan(MAX_GARDEN_CHARS);
    expectCode(() => decodeGarden(`1${bomb}`), "PERMALINK_DECODE");
    expectCode(() => decodePiece(`1${bomb.slice(0, 4000)}`), "PERMALINK_DECODE");
  });
});

describe("command line", () => {
  test("dist/cli.js is the current bundle of the sources", async () => {
    const { readFileSync } = await import("node:fs");
    const { CLI_PATH, bundleCli } = await import("../scripts/build-cli");
    // If this fails, the CLI sources changed: run `bun run build:cli`.
    expect(readFileSync(CLI_PATH, "utf8")).toBe(await bundleCli());
  });

  test("the largest turns are kept, in the order they happened", async () => {
    const { largestInOrder, gardenLink } = await import("../src/month");
    const { decodeGarden } = await import("../src/codec");
    const pieces = parseSession(sessionFixture()).map((turn, order) => {
      const signals = extractSignals(turn.spans);
      return { id: `run-${order}`, at: order, signals, traits: describeTraits(signals), order, keepable: true };
    });
    // Turn 2 is the smallest of the three.
    expect(largestInOrder(pieces, 2).map((piece) => piece.order)).toEqual([0, 2]);
    const { link, kept } = gardenLink(pieces, 0);
    expect(kept).toBe(3);
    expect(decodeGarden(link).pieces).toEqual(pieces.map((piece) => piece.signals));
    expectCode(() => gardenLink([], 0), "NO_SESSIONS");
  });
});
