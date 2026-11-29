import { describe, expect, test } from "bun:test";
import { CANARY, FIXTURES, TraceBuilder, toJsonl } from "../fixtures/generate";
import { canonicalSignals, signalsDigest } from "../src/canonical";
import { SpanartError, type ErrorCode } from "../src/errors";
import { MAX_DEPTH, MAX_NODES, MAX_SPANS_RAW } from "../src/limits";
import { type RawSpan, parseOtlpJsonl } from "../src/otlp";
import { type RunSignals, extractSignals, validateSignals } from "../src/signals";

type Steps = Parameters<TraceBuilder["build"]>[0];

function fixture(name: keyof typeof FIXTURES): RawSpan[] {
  return parseOtlpJsonl(FIXTURES[name]!());
}

function spansOf(steps: Steps): RawSpan[] {
  return parseOtlpJsonl(toJsonl(new TraceBuilder(9).build(steps)));
}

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

function nest(levels: number): Steps {
  return [{ type: "tool", name: "spawn_subagent", ms: 10, inner: levels > 1 ? nest(levels - 1) : [{ type: "model", ms: 10, tokens: 500 }] }];
}

describe("reduction", () => {
  test("wrappers and hooks disappear, work stays", () => {
    const signals = extractSignals(fixture("nominal"));
    expect(fixture("nominal").length).toBe(66);
    expect(signals.nodes.map((n) => `${n.depth}:${n.kind}:${n.toolClass ?? "-"}`)).toEqual([
      "0:chain:-",
      "1:retrieval:-",
      "1:model:-",
      "1:tool:search",
      "1:model:-",
      "1:tool:code",
      "1:model:-",
      "1:tool:data",
      "1:model:-",
    ]);
  });

  test("a retry points at the failed attempt it follows", () => {
    const { nodes } = extractSignals(fixture("recovered-error"));
    const retry = nodes.findIndex((n) => n.retryOf !== null);
    expect(retry).toBeGreaterThan(0);
    expect(nodes[nodes[retry]!.retryOf!]).toMatchObject({ kind: "tool", toolClass: "code", status: "error" });
    expect(nodes[retry]).toMatchObject({ kind: "tool", toolClass: "code", status: "ok" });
    expect(nodes.filter((n) => n.status === "error").length).toBe(1);
  });

  test("both ways a failure reaches the file are read: exception event and ERROR status", () => {
    // "retried" marks its first attempt with an event (status stays OK); "raised" sets status.
    expect(extractSignals(fixture("recovered-error")).nodes.filter((n) => n.status === "error").length).toBe(1);
    expect(extractSignals(fixture("deep")).nodes.filter((n) => n.status === "error").length).toBe(1);
  });

  test("two calls to the same tool are not a retry when the first one succeeded", () => {
    const signals = extractSignals(
      spansOf([
        { type: "tool", name: "bash", ms: 50 },
        { type: "tool", name: "bash", ms: 50 },
      ]),
    );
    expect(signals.nodes.every((n) => n.retryOf === null)).toBe(true);
  });
});

describe("determinism", () => {
  test("the digest does not depend on the order or batching spans arrived in", () => {
    const text = FIXTURES.deep!();
    const spans = JSON.parse(text).resourceSpans[0].scopeSpans[0].spans as unknown[];
    const reversed = [...spans].reverse();
    const half = Math.floor(reversed.length / 2);
    const rebatched = [reversed.slice(0, half), reversed.slice(half)]
      .map((batch) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: batch }] }] }))
      .join("\n");
    expect(signalsDigest(extractSignals(parseOtlpJsonl(rebatched)))).toBe(signalsDigest(extractSignals(parseOtlpJsonl(text))));
  });

  test("canonical form is stable JSON with sorted keys", () => {
    const canonical = canonicalSignals(extractSignals(fixture("nominal")));
    expect(canonical.startsWith('{"nodes":[{"depth":0,"dur":')).toBe(true);
    expect(canonical).not.toContain(" ");
  });
});

describe("privacy", () => {
  test("content in an unfiltered file never reaches the parsed spans or the signals", () => {
    const text = FIXTURES.canary!();
    expect(text).toContain(CANARY);
    const spans = parseOtlpJsonl(text);
    expect(JSON.stringify(spans, (_key, value) => (typeof value === "bigint" ? value.toString() : value))).not.toContain(CANARY);
    expect(canonicalSignals(extractSignals(spans))).not.toContain(CANARY);
  });

  test("a parse error does not quote the offending line", () => {
    expectCode(() => parseOtlpJsonl(`{"resourceSpans": "${CANARY}"}`), "OTLP_PARSE");
    try {
      parseOtlpJsonl(`{"resourceSpans": "${CANARY}"}`);
    } catch (error) {
      expect((error as Error).message).not.toContain(CANARY);
    }
  });
});

describe("bounds fail loudly", () => {
  test("TOO_MANY_SPANS", () => {
    const steps: Steps = Array.from({ length: MAX_SPANS_RAW / 4 }, () => ({ type: "tool", name: "bash", ms: 1 }) as const);
    expectCode(() => extractSignals(spansOf(steps)), "TOO_MANY_SPANS");
  });

  test("TOO_MANY_NODES", () => {
    const steps: Steps = Array.from({ length: MAX_NODES }, () => ({ type: "retrieval", ms: 1 }) as const);
    expectCode(() => extractSignals(spansOf(steps)), "TOO_MANY_NODES");
  });

  test("TOO_DEEP, and the deepest allowed run still passes", () => {
    // The root wrapper folds into the outermost tool, so n nested tools put the model at depth n.
    expect(Math.max(...extractSignals(spansOf(nest(MAX_DEPTH))).nodes.map((n) => n.depth))).toBe(MAX_DEPTH);
    expectCode(() => extractSignals(spansOf(nest(MAX_DEPTH + 1))), "TOO_DEEP");
  });

  test("INCOMPLETE_TRACE when the root or a parent has not arrived", () => {
    const spans = fixture("nominal");
    expectCode(() => extractSignals(spans.filter((s) => s.parentSpanId !== null)), "INCOMPLETE_TRACE");
    const middle = spans.find((s) => s.parentSpanId !== null && spans.some((c) => c.parentSpanId === s.spanId))!;
    expectCode(() => extractSignals(spans.filter((s) => s !== middle)), "INCOMPLETE_TRACE");
  });

  test("MULTIPLE_ROOTS, DUPLICATE_SPAN, EMPTY_RUN", () => {
    const spans = fixture("nominal");
    const child = spans.find((s) => s.parentSpanId !== null)!;
    expectCode(() => extractSignals([...spans, { ...child, spanId: "ffff", parentSpanId: null }]), "MULTIPLE_ROOTS");
    expectCode(() => extractSignals([...spans, child]), "DUPLICATE_SPAN");
    // A lone failed span is what an HTTP client's own trace looks like: not an agent run.
    expectCode(() => extractSignals([{ ...spans[0]!, attrs: {}, error: true }]), "EMPTY_RUN");
  });
});

describe("signals schema is closed", () => {
  const valid = (): RunSignals => extractSignals(fixture("recovered-error"));

  test("an extra field is rejected", () => {
    const signals = valid() as unknown as { nodes: Record<string, unknown>[] };
    signals.nodes[0]!.name = "Agent";
    expectCode(() => validateSignals(signals), "INVALID_SIGNALS");
  });

  test("retryOf must point at an earlier failed sibling", () => {
    const signals = valid();
    signals.nodes[signals.nodes.length - 1]!.retryOf = 0;
    expectCode(() => validateSignals(signals), "INVALID_SIGNALS");
  });

  test("depths must form a tree", () => {
    const signals = valid();
    signals.nodes[1]!.depth = 3;
    expectCode(() => validateSignals(signals), "INVALID_SIGNALS");
  });
});

describe("tool classes", () => {
  test("specific classes win over the generic code keywords", async () => {
    const { classifyTool } = await import("../src/adapters/genai");
    expect(classifyTool("execute_query")).toBe("data");
    expect(classifyTool("run_code")).toBe("code");
    expect(classifyTool("spawn_subagent")).toBe("delegate");
    expect(classifyTool("slack_read_thread")).toBe("comms");
    expect(classifyTool("ls")).toBe("file");
    expect(classifyTool("search_skills")).toBe("search");
    expect(classifyTool("frobnicate")).toBe("other");
    expect(classifyTool(null)).toBe("other");
  });
});
