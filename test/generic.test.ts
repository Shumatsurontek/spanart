import { describe, expect, test } from "bun:test";
import { CANARY } from "../fixtures/generate";
import { sessionFixture } from "../fixtures/session";
import { findRecords, readGeneric, recognise, toNs } from "../src/adapters/generic";
import { canonicalSignals } from "../src/canonical";
import { type ErrorCode, SpanartError } from "../src/errors";
import { readRuns } from "../src/input";
import { extractSignals } from "../src/signals";

function expectCode(run: () => unknown, code: ErrorCode): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SpanartError);
    expect((error as SpanartError).code).toBe(code);
    return (error as Error).message;
  }
  throw new Error(`expected ${code}, but nothing was thrown`);
}

const bigintSafe = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

// ---- A LangSmith trace export, in the shape of a real one: the structure is under
// "langsmith", there are start times (inside dotted_order) and no end times. ----

const ROOT = "00000000-0000-4000-8000-000000000000";
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function langsmithExport(leak = false): { trace_id: string; runs: unknown[] } {
  const text = leak ? CANARY : "x";
  let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
  let next = 1;
  const runs: unknown[] = [];
  const add = (ancestors: string[], name: string, runType: string, extra: Record<string, unknown> = {}): string => {
    const id = ancestors.length === 0 ? ROOT : uuid(next++);
    clock += 700;
    const stamp = new Date(clock).toISOString().replace(/[-:.]/g, "").replace(/(\d{8}T\d{6})(\d{3})Z/, "$1$2000Z");
    runs.push({
      // Content everywhere a real export has it, including keys named like structure.
      inputs: { messages: [text], id: text, name: text, run_type: text },
      outputs: { content: text, ...(extra.outputs as object | undefined) },
      error: extra.error ?? null,
      metadata: { user_id: text, thread_id: text, ...(extra.metadata as object | undefined) },
      langsmith: { run_id: id, trace_id: ROOT, parent_run_ids: ancestors, dotted_order: `${stamp}${id}`, name, run_type: runType, organization: { id: text, name: text } },
    });
    return id;
  };
  const root = add([], "Agent", "chain");
  const model = (tokens: number) => {
    const wrapper = add([root], "model", "chain");
    add([root, wrapper], "ChatModel", "llm", { metadata: { usage_metadata: { input_tokens: tokens - 100, output_tokens: 100 } } });
  };
  const tool = (name: string, status: "success" | "error") => {
    const wrapper = add([root], "tools", "chain");
    // The wrapper carries the tool's result message too, as real exports do.
    add([root, wrapper], name, "tool", { outputs: { status, tool_call_id: "call" } });
  };
  add([root], "Middleware.before_agent", "chain");
  model(9_000);
  tool("execute_query", "error");
  model(11_000);
  tool("execute_query", "success");
  model(12_000);
  tool("read_file", "success");
  model(15_000);
  return { trace_id: ROOT, runs };
}

describe("LangSmith trace export (profile)", () => {
  test("reads the tree, the tokens, a failed tool and its retry", () => {
    const set = readRuns(JSON.stringify(langsmithExport()));
    expect(set.adapter).toBe("generic/0:langsmith-trace-export");
    expect(set.runs.length).toBe(1);
    const { nodes } = extractSignals(set.runs[0]!.spans);
    expect(nodes.map((node) => `${node.depth}:${node.kind}:${node.toolClass ?? "-"}:${node.status}`)).toEqual([
      "0:chain:-:ok",
      "1:model:-:ok",
      "1:tool:data:error",
      "1:model:-:ok",
      "1:tool:data:ok",
      "1:model:-:ok",
      "1:tool:file:ok",
      "1:model:-:ok",
    ]);
    expect(nodes[4]!.retryOf).toBe(2);
    expect(nodes[1]!.tok).toBe(13); // 9,000 tokens
    expect(set.notes[0]).toContain("no end times, so durations are estimated");
  });

  test("an indented export reads the same as a one-line one", () => {
    const document = langsmithExport();
    const oneLine = extractSignals(readRuns(JSON.stringify(document)).runs[0]!.spans);
    const indented = extractSignals(readRuns(JSON.stringify(document, null, 2)).runs[0]!.spans);
    expect(indented).toEqual(oneLine);
  });

  test("with no end times, a run ends when its next sibling starts", () => {
    const { spans } = readRuns(JSON.stringify(langsmithExport())).runs[0]!;
    const byStart = [...spans].sort((a, b) => (a.startNs < b.startNs ? -1 : 1));
    const root = byStart[0]!;
    const children = byStart.filter((span) => span.parentSpanId === root.spanId);
    for (let i = 0; i + 1 < children.length; i++) expect(children[i]!.endNs).toBe(children[i + 1]!.startNs);
    expect(children.at(-1)!.endNs).toBe(root.endNs);
    for (const span of spans) expect(span.endNs >= span.startNs).toBe(true);
  });

  test("inputs, outputs and metadata never reach the spans or the signals", () => {
    const text = JSON.stringify(langsmithExport(true));
    expect(text.split(CANARY).length).toBeGreaterThan(100);
    const set = readRuns(text);
    expect(JSON.stringify(set, bigintSafe)).not.toContain(CANARY);
    expect(canonicalSignals(extractSignals(set.runs[0]!.spans))).toBe(canonicalSignals(extractSignals(readRuns(JSON.stringify(langsmithExport())).runs[0]!.spans)));
  });
});

// ---- Exports this project has never seen, read by recognising their fields. ----

interface Step {
  kind: string;
  name?: string;
  failed?: boolean;
}
const STEPS: Step[] = [{ kind: "llm" }, { kind: "tool", name: "web_search" }, { kind: "llm" }, { kind: "tool", name: "run_code", failed: true }, { kind: "tool", name: "run_code" }, { kind: "llm" }];
const EXPECTED = ["0:agent:-:ok", "1:model:-:ok", "1:tool:search:ok", "1:model:-:ok", "1:tool:code:error", "1:tool:code:ok", "1:model:-:ok"];
const shapeOf = (text: string) => extractSignals(readRuns(text).runs[0]!.spans).nodes.map((node) => `${node.depth}:${node.kind}:${node.toolClass ?? "-"}:${node.status}`);

describe("generic engine", () => {
  test("snake_case spans with epoch milliseconds and a duration", () => {
    const spans = [
      { span_id: "root", parent_span_id: null, start_time: 1_800_000_000_000, duration_ms: 9_000, kind: "agent", name: "run" },
      ...STEPS.map((step, i) => ({
        span_id: `s${i}`,
        parent_span_id: "root",
        start_time: 1_800_000_000_000 + (i + 1) * 1_000,
        duration_ms: 800,
        kind: step.kind,
        name: step.name ?? "model",
        status: step.failed ? "ERROR" : "OK",
        usage: step.kind === "llm" ? { prompt_tokens: 900, completion_tokens: 100 } : undefined,
        input: { id: CANARY, name: CANARY },
      })),
    ];
    const text = JSON.stringify({ project: "demo", spans });
    expect(shapeOf(text)).toEqual(EXPECTED);
    const set = readRuns(text);
    expect(set.adapter).toBe("generic/0");
    expect(set.notes[0]).toContain('id in "span_id"');
    expect(set.notes[0]).not.toContain("estimated");
    expect(JSON.stringify(set, bigintSafe)).not.toContain(CANARY);
    expect(extractSignals(set.runs[0]!.spans).nodes[1]!.tok).toBe(9); // 1,000 tokens
  });

  test("camelCase observations with ISO times, an error object, one record per line", () => {
    const base = Date.UTC(2026, 0, 1);
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
    const records = [
      { id: "root", parentObservationId: null, traceId: "t1", startTime: at(0), endTime: at(9), type: "AGENT", name: "run" },
      ...STEPS.map((step, i) => ({
        id: `o${i}`,
        parentObservationId: "root",
        traceId: "t1",
        startTime: at(i + 1),
        endTime: at(i + 1.5),
        type: step.kind === "llm" ? "GENERATION" : "TOOL",
        name: step.name ?? "model",
        error: step.failed ? { message: CANARY } : null,
      })),
    ];
    expect(shapeOf(records.map((record) => JSON.stringify(record)).join("\n"))).toEqual(EXPECTED);
    expect(shapeOf(JSON.stringify({ data: { observations: records } }))).toEqual(EXPECTED);
  });

  test("a list of ancestors is read whichever end the direct parent is at", () => {
    const build = (order: "rootFirst" | "parentFirst") => {
      const chain = (ids: string[]) => (order === "rootFirst" ? ids : [...ids].reverse());
      return [
        { run_id: "r", parent_ids: [], start_time: "2026-01-01T00:00:00Z", run_type: "chain" },
        { run_id: "a", parent_ids: chain(["r"]), start_time: "2026-01-01T00:00:01Z", run_type: "chain" },
        { run_id: "b", parent_ids: chain(["r", "a"]), start_time: "2026-01-01T00:00:02Z", run_type: "tool", name: "read_file" },
        { run_id: "c", parent_ids: chain(["r", "a"]), start_time: "2026-01-01T00:00:03Z", run_type: "llm" },
        { run_id: "d", parent_ids: chain(["r"]), start_time: "2026-01-01T00:00:04Z", run_type: "llm" },
      ];
    };
    const expected = ["0:chain:-:ok", "1:chain:-:ok", "2:tool:file:ok", "2:model:-:ok", "1:model:-:ok"];
    expect(shapeOf(JSON.stringify(build("rootFirst")))).toEqual(expected);
    expect(shapeOf(JSON.stringify(build("parentFirst")))).toEqual(expected);
  });

  test("several traces in one file are several runs, with or without a trace field", () => {
    const trace = (prefix: string, traceId?: string) => [
      { id: `${prefix}0`, parent_id: null, start_time: "2026-01-01T00:00:00Z", type: "agent", ...(traceId ? { trace_id: traceId } : {}) },
      { id: `${prefix}1`, parent_id: `${prefix}0`, start_time: "2026-01-01T00:00:01Z", type: "llm", ...(traceId ? { trace_id: traceId } : {}) },
    ];
    expect(readRuns(JSON.stringify([...trace("a", "t-a"), ...trace("b", "t-b")])).runs.length).toBe(2);
    expect(readRuns(JSON.stringify([...trace("a"), ...trace("b")])).runs.length).toBe(2);
  });

  test("a status word is believed on a tool, not on the wrappers around it", () => {
    const records = [
      { id: "r", parent_id: null, start_time: 1_800_000_000_000, type: "agent" },
      { id: "w", parent_id: "r", start_time: 1_800_000_000_100, type: "chain", status: "error" },
      { id: "t", parent_id: "w", start_time: 1_800_000_000_200, type: "tool", name: "bash", status: "error" },
      { id: "m", parent_id: "r", start_time: 1_800_000_000_900, type: "llm" },
    ];
    expect(shapeOf(JSON.stringify(records))).toEqual(["0:agent:-:ok", "1:tool:code:error", "1:model:-:ok"]);
  });

  test("a kind it does not know is plain structure, and is counted", () => {
    const records = [
      { id: "r", parent_id: null, start_time: 1_800_000_000_000, type: "agent" },
      { id: "x", parent_id: "r", start_time: 1_800_000_000_100, type: "quantum_step" },
      { id: "m", parent_id: "x", start_time: 1_800_000_000_200, type: "llm" },
    ];
    const set = readRuns(JSON.stringify(records));
    expect(set.notes[0]).toContain("1 records of a kind it does not know");
    expect(extractSignals(set.runs[0]!.spans).nodes.map((node) => node.kind)).toEqual(["agent", "model"]);
  });
});

describe("what is refused, and why", () => {
  test("no identifier, no start time, no parent: each is named", () => {
    const noId = expectCode(() => readGeneric([{ label: "a", start_time: 1_800_000_000_000 }]), "UNKNOWN_FORMAT");
    expect(noId).toContain("no identifier");
    const noStart = expectCode(() => readGeneric([{ id: "a", parent_id: null, label: "x" }]), "UNKNOWN_FORMAT");
    expect(noStart).toContain("no start time");
    expect(noStart).toContain('id in "id"');
    const flat = expectCode(() => readGeneric([{ id: "a", start_time: 1_800_000_000_000 }, { id: "b", start_time: 1_800_000_000_001 }]), "UNKNOWN_FORMAT");
    expect(flat).toContain("no parent");
  });

  test("a file that is not a trace says which formats are accepted", () => {
    for (const text of ['{"hello": "world"}', "[1, 2, 3]", "just some text", '{"runs": "none"}']) {
      const message = expectCode(() => readRuns(text), "UNKNOWN_FORMAT");
      expect(message).toContain("a Claude Code or Codex session");
    }
    expectCode(() => readRuns(""), "UNKNOWN_FORMAT");
    expectCode(() => readRuns("\n\n"), "UNKNOWN_FORMAT");
  });

  test("fields are never looked for inside content", () => {
    // Every structural key exists, but only under "inputs": that is someone's data.
    const records = [{ inputs: { id: "a", parent_id: null, start_time: 1_800_000_000_000, type: "llm" } }, { inputs: { id: "b", parent_id: "a", start_time: 1_800_000_000_001, type: "tool" } }];
    expectCode(() => readGeneric(records), "UNKNOWN_FORMAT");
    expect(findRecords(records).length).toBe(2);
    expectCode(() => recognise(records), "UNKNOWN_FORMAT");
  });

  test("a bare duration is not read, since its unit would be a guess", () => {
    const records = [
      { id: "r", parent_id: null, start_time: 1_800_000_000_000, duration: 5, type: "agent" },
      { id: "m", parent_id: "r", start_time: 1_800_000_000_100, duration: 2, type: "llm" },
    ];
    expect(readRuns(JSON.stringify(records)).notes[0]).toContain("durations are estimated");
  });

  test("the other two formats are still recognised first", () => {
    expect(readRuns(sessionFixture()).adapter).toBe("claude-code/0");
    expect(readRuns('{"resourceSpans":[]}\n').adapter).toBe("genai/1");
  });
});

describe("times", () => {
  test("every unit and notation lands on the same instant", () => {
    const ns = 1_800_000_000_123_456_000n;
    expect(toNs("2027-01-15T08:00:00.123456Z")).toBe(ns);
    expect(toNs("2027-01-15 08:00:00.123456")).toBe(ns);
    expect(toNs("2027-01-15T09:00:00.123456+01:00")).toBe(ns);
    expect(toNs(1_800_000_000_123_456)).toBe(ns);
    expect(toNs("1800000000123456000")).toBe(ns);
    expect(toNs(1_800_000_000_123)).toBe(1_800_000_000_123_000_000n);
    expect(toNs(1_800_000_000)).toBe(1_800_000_000_000_000_000n);
    expect(toNs(`20270115T080000123456Z${ROOT}`)).toBe(ns);
  });

  test("what is not a time is not turned into one", () => {
    for (const value of ["", "yesterday", 42, -5, null, true, "12", {}]) expect(toNs(value as never)).toBeNull();
  });
});
