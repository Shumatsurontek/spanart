import { z } from "zod";
import { SpanartError } from "./errors";
import { sha256Bare } from "./hash";
import { MAX_FILE_SPANS } from "./limits";

/**
 * The only span attributes this pipeline ever reads. Everything else is dropped at parse
 * time, so content cannot reach the signals even when the input file was not filtered
 * by the Collector. Keep in sync with collector/config.yaml.
 */
export const READ_ATTRIBUTES = [
  "gen_ai.operation.name",
  "langsmith.span.kind",
  "gen_ai.tool.name",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
] as const;
export type ReadAttribute = (typeof READ_ATTRIBUTES)[number];

const EXCEPTION_EVENT = "exception";
const STATUS_ERROR = 2;

export interface RawSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  /** sha256 of the span name. The name itself never leaves the parser. */
  nameKey: string;
  startNs: bigint;
  endNs: bigint;
  /** OTel status ERROR, or an exception event (see SPEC: LangSmith reports errors that way). */
  error: boolean;
  attrs: Partial<Record<ReadAttribute, string | number>>;
}

const AnyValue = z.object({
  stringValue: z.string().optional(),
  intValue: z.union([z.string(), z.number()]).optional(),
});

const Span = z.object({
  traceId: z.string().min(1),
  spanId: z.string().min(1),
  parentSpanId: z.string().optional(),
  name: z.string().default(""),
  startTimeUnixNano: z.union([z.string(), z.number()]),
  endTimeUnixNano: z.union([z.string(), z.number()]),
  attributes: z.array(z.object({ key: z.string(), value: AnyValue.optional() })).default([]),
  events: z.array(z.object({ name: z.string().default("") })).default([]),
  status: z.object({ code: z.union([z.number(), z.string()]).optional() }).default({}),
});

// Input is read by projection (unknown OTLP fields are ignored) because the OTLP schema
// grows over time. Strictness lives on the output: see RunSignalsSchema.
const TracesData = z.object({
  resourceSpans: z
    .array(z.object({ scopeSpans: z.array(z.object({ spans: z.array(Span).default([]) })).default([]) }))
    .default([]),
});

function isErrorStatus(code: number | string | undefined): boolean {
  return code === STATUS_ERROR || code === "STATUS_CODE_ERROR";
}

function readAttributes(attributes: z.infer<typeof Span>["attributes"]): RawSpan["attrs"] {
  const attrs: RawSpan["attrs"] = {};
  for (const { key, value } of attributes) {
    if (!(READ_ATTRIBUTES as readonly string[]).includes(key) || value === undefined) continue;
    if (value.stringValue !== undefined) attrs[key as ReadAttribute] = value.stringValue;
    else if (value.intValue !== undefined) attrs[key as ReadAttribute] = Number(value.intValue);
  }
  return attrs;
}

/** Parse the JSON lines written by the Collector's file exporter (one TracesData per line). */
export function parseOtlpJsonl(text: string): RawSpan[] {
  const spans: RawSpan[] = [];
  const lines = text.split("\n");
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo]!.trim();
    if (line === "") continue;
    let doc: z.infer<typeof TracesData>;
    try {
      doc = TracesData.parse(JSON.parse(line));
    } catch (cause) {
      // The cause can quote span content, so only its type is reported.
      throw new SpanartError("OTLP_PARSE", `line ${lineNo + 1} is not OTLP JSON (${(cause as Error).name})`);
    }
    for (const resource of doc.resourceSpans) {
      for (const scope of resource.scopeSpans) {
        for (const span of scope.spans) {
          if (spans.length >= MAX_FILE_SPANS) {
            throw new SpanartError("TOO_MANY_FILE_SPANS", `more than ${MAX_FILE_SPANS} spans in one file`);
          }
          spans.push({
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId ? span.parentSpanId : null,
            nameKey: sha256Bare(span.name),
            startNs: BigInt(span.startTimeUnixNano),
            endNs: BigInt(span.endTimeUnixNano),
            error: isErrorStatus(span.status.code) || span.events.some((e) => e.name === EXCEPTION_EVENT),
            attrs: readAttributes(span.attributes),
          });
        }
      }
    }
  }
  return spans;
}

export function groupByTrace(spans: RawSpan[]): Map<string, RawSpan[]> {
  const traces = new Map<string, RawSpan[]>();
  for (const span of spans) {
    const bucket = traces.get(span.traceId);
    if (bucket) bucket.push(span);
    else traces.set(span.traceId, [span]);
  }
  return traces;
}

/** Spans of one trace. The id may be a unique prefix, as trace ids are long. */
export function selectTrace(traces: Map<string, RawSpan[]>, traceId: string): RawSpan[] {
  const matches = [...traces.keys()].filter((id) => id.startsWith(traceId));
  if (matches.length !== 1) {
    throw new SpanartError("TRACE_NOT_FOUND", `"${traceId}" matches ${matches.length} traces`);
  }
  return traces.get(matches[0]!)!;
}
