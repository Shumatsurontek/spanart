// Synthetic OTLP fixtures. Shapes mirror what a LangGraph agent exports through the
// LangSmith SDK (measured on a local run): a flat root, middleware hook leaves, and every
// model or tool call buried under a stack of single-child wrappers.
// Nothing here comes from a real run.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CANARY = "CANARY-7f3a-do-not-leak";

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: { stringValue?: string; intValue?: string } }[];
  events?: { name: string; attributes?: { key: string; value: { stringValue: string } }[] }[];
  status: { code?: number; message?: string };
}

type Step =
  | { type: "model"; ms: number; tokens: number }
  | { type: "tool"; name: string; ms: number; fail?: "raised" | "retried"; inner?: Step[] }
  | { type: "retrieval"; ms: number; fail?: "raised" };

const BASE_NS = 1_700_000_000_000_000_000n;
const WRAPPERS_PER_MODEL_CALL = 9;
const WRAPPERS_PER_TOOL_CALL = 4;

export class TraceBuilder {
  readonly spans: OtlpSpan[] = [];
  private nextId = 1;
  private clockMs = 0;

  constructor(
    private readonly traceNo: number,
    private readonly leak: boolean = false,
  ) {}

  private get traceId(): string {
    return `a${this.traceNo.toString(16)}`.padEnd(32, "0");
  }

  private add(parent: OtlpSpan | null, name: string, kind: string, operation: string): OtlpSpan {
    const span: OtlpSpan = {
      traceId: this.traceId,
      spanId: (this.nextId++).toString(16).padStart(16, "0"),
      name: this.leak ? `${name} ${CANARY}` : name,
      startTimeUnixNano: "0",
      endTimeUnixNano: "0",
      attributes: [
        { key: "langsmith.span.kind", value: { stringValue: kind } },
        { key: "gen_ai.operation.name", value: { stringValue: operation } },
      ],
      status: { code: 1 },
    };
    if (parent) span.parentSpanId = parent.spanId;
    if (this.leak) {
      span.attributes.push(
        { key: "gen_ai.prompt", value: { stringValue: `{"messages":["${CANARY}"]}` } },
        { key: "gen_ai.completion", value: { stringValue: CANARY } },
        { key: "langsmith.metadata.user_id", value: { stringValue: CANARY } },
      );
    }
    this.spans.push(span);
    return span;
  }

  private open(span: OtlpSpan): void {
    span.startTimeUnixNano = (BASE_NS + BigInt(this.clockMs) * 1_000_000n).toString();
  }

  private close(span: OtlpSpan): void {
    span.endTimeUnixNano = (BASE_NS + BigInt(this.clockMs) * 1_000_000n).toString();
  }

  /** LangSmith's exporter sets OK first, so a later failure only shows as an exception event. */
  private failQuirk(span: OtlpSpan): void {
    span.events = [{ name: "exception", attributes: [{ key: "exception.message", value: { stringValue: this.leak ? CANARY : "boom" } }] }];
  }

  private failStatus(span: OtlpSpan): void {
    span.status = { code: 2, message: this.leak ? CANARY : "boom" };
  }

  private wrap(parent: OtlpSpan, name: string, count: number): OtlpSpan[] {
    const chain: OtlpSpan[] = [];
    let current = parent;
    for (let i = 0; i < count; i++) {
      current = this.add(current, `${name}.wrap${i}`, "chain", "chain");
      this.open(current);
      chain.push(current);
    }
    return chain;
  }

  private hook(parent: OtlpSpan, name: string): void {
    const span = this.add(parent, name, "chain", "chain");
    this.open(span);
    this.clockMs += 1;
    this.close(span);
  }

  private step(parent: OtlpSpan, step: Step): void {
    if (step.type === "model") {
      this.hook(parent, "Middleware.before_model");
      const wrappers = this.wrap(parent, "model", WRAPPERS_PER_MODEL_CALL);
      const llm = this.add(wrappers.at(-1)!, "ChatModel", "llm", "chat");
      llm.attributes.push(
        { key: "gen_ai.usage.input_tokens", value: { intValue: String(step.tokens - 200) } },
        { key: "gen_ai.usage.output_tokens", value: { intValue: "200" } },
      );
      this.open(llm);
      this.clockMs += step.ms;
      this.close(llm);
      for (const wrapper of wrappers.reverse()) this.close(wrapper);
      this.hook(parent, "Middleware.after_model");
      return;
    }
    if (step.type === "retrieval") {
      const span = this.add(parent, "search_index", "retriever", "embeddings");
      this.open(span);
      this.clockMs += step.ms;
      this.close(span);
      if (step.fail) this.failQuirk(span);
      return;
    }
    const wrappers = this.wrap(parent, "tools", WRAPPERS_PER_TOOL_CALL);
    const attempts = step.fail === "retried" ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const tool = this.add(wrappers.at(-1)!, step.name, "tool", "execute_tool");
      tool.attributes.push({ key: "gen_ai.tool.name", value: { stringValue: step.name } });
      this.open(tool);
      for (const inner of step.inner ?? []) this.step(tool, inner);
      this.clockMs += step.ms;
      this.close(tool);
      const failed = step.fail === "raised" || (step.fail === "retried" && attempt === 0);
      // Alternate the two ways a failure reaches the file, so both stay covered.
      if (failed) (attempt === 0 && step.fail === "retried" ? this.failQuirk : this.failStatus).call(this, tool);
    }
    for (const wrapper of wrappers.reverse()) this.close(wrapper);
  }

  build(steps: Step[]): OtlpSpan[] {
    const root = this.add(null, "Agent", "chain", "chain");
    this.open(root);
    this.hook(root, "Middleware.before_agent");
    for (const step of steps) this.step(root, step);
    this.close(root);
    return this.spans;
  }
}

export function toJsonl(spans: OtlpSpan[], leak = false): string {
  const resource = {
    attributes: [
      { key: "service.name", value: { stringValue: "fixture-agent" } },
      ...(leak ? [{ key: "host.name", value: { stringValue: CANARY } }] : []),
    ],
  };
  return `${JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ scope: {}, spans }] }] })}\n`;
}

const NOMINAL: Step[] = [
  { type: "retrieval", ms: 180 },
  { type: "model", ms: 2600, tokens: 9_000 },
  { type: "tool", name: "web_search", ms: 900 },
  { type: "model", ms: 3100, tokens: 12_000 },
  { type: "tool", name: "run_code", ms: 1400 },
  { type: "model", ms: 2200, tokens: 14_000 },
  { type: "tool", name: "execute_query", ms: 2100 },
  { type: "model", ms: 4200, tokens: 19_000 },
];

// Same run, except the code tool fails once and its retry succeeds.
const RECOVERED_ERROR: Step[] = NOMINAL.map((step) =>
  step.type === "tool" && step.name === "run_code" ? { ...step, fail: "retried" as const } : step,
);

const DEEP: Step[] = [
  { type: "model", ms: 2000, tokens: 8_000 },
  {
    type: "tool",
    name: "spawn_subagent",
    ms: 300,
    inner: [
      { type: "model", ms: 1500, tokens: 6_000 },
      { type: "tool", name: "read_file", ms: 80 },
      { type: "model", ms: 1800, tokens: 7_000 },
      {
        type: "tool",
        name: "spawn_subagent",
        ms: 200,
        inner: [
          { type: "model", ms: 900, tokens: 3_000 },
          { type: "tool", name: "web_search", ms: 700 },
          { type: "tool", name: "web_search", ms: 650, fail: "raised" },
          { type: "model", ms: 1100, tokens: 4_000 },
        ],
      },
      { type: "model", ms: 2400, tokens: 9_000 },
    ],
  },
  { type: "model", ms: 2600, tokens: 15_000 },
  { type: "tool", name: "slack_send_message", ms: 400 },
  { type: "model", ms: 1200, tokens: 16_000 },
];

const WIDE_TOOLS = ["execute_query", "web_search", "read_file", "run_code", "search_memory", "slack_read_thread"];
const WIDE: Step[] = Array.from({ length: 60 }, (_, i): Step[] => [
  { type: "model", ms: 800 + ((i * 617) % 3000), tokens: 4_000 + i * 900 },
  {
    type: "tool",
    name: WIDE_TOOLS[i % WIDE_TOOLS.length]!,
    ms: 40 + ((i * 911) % 5000),
    ...(i % 17 === 5 ? { fail: "retried" as const } : {}),
  },
]).flat();

export const FIXTURES: Record<string, () => string> = {
  nominal: () => toJsonl(new TraceBuilder(1).build(NOMINAL)),
  "recovered-error": () => toJsonl(new TraceBuilder(2).build(RECOVERED_ERROR)),
  deep: () => toJsonl(new TraceBuilder(3).build(DEEP)),
  wide: () => toJsonl(new TraceBuilder(4).build(WIDE)),
  // Unfiltered on purpose: the canary must not survive the Collector nor the parser.
  canary: () => toJsonl(new TraceBuilder(5, true).build(RECOVERED_ERROR), true),
};

if (import.meta.main) {
  const dir = import.meta.dir;
  mkdirSync(dir, { recursive: true });
  for (const [name, build] of Object.entries(FIXTURES)) {
    writeFileSync(join(dir, `${name}.otlp.jsonl`), build());
    console.log(`wrote fixtures/${name}.otlp.jsonl`);
  }
  // Imported here, not at the top: session.ts imports CANARY from this module.
  const { sessionFixture } = await import("./session");
  writeFileSync(join(dir, "session.claude.jsonl"), sessionFixture());
  console.log("wrote fixtures/session.claude.jsonl");
}
