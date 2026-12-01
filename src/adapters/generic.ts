// A generic reader for span trees exported as JSON.
//
// Nearly every tracing tool exports the same thing under different names: records with an
// id, a parent, a time, a kind, sometimes tokens and an error. This engine finds the
// records, works out which field plays which role from closed lists of synonyms, and emits
// the same RawSpan shape as the other adapters, so everything after it is shared.
//
// It is not universal: it reads what looks like a span tree, says what it understood, and
// refuses the rest. It never guesses silently. A format we hold a real sample of gets a
// profile (profiles.ts) that fixes its fields instead of recognising them.
//
// Privacy: only the recognised fields are read. Their values are compared with closed
// vocabularies or turned into numbers and hashes; nothing else in a record is touched.

import { SpanartError } from "../errors";
import { sha256Bare } from "../hash";
import { MAX_FILE_SPANS } from "../limits";
import type { RawSpan } from "../otlp";
import type { Kind } from "./genai";

export const GENERIC_ADAPTER_ID = "generic/0";

/** Records looked at to decide which field plays which role. */
const SAMPLE_SIZE = 200;
/** A field must be present in this share of sampled records to be taken as id or start. */
const REQUIRED_SHARE = 0.9;
/** How deep the document is searched for the array of records. */
const MAX_CONTAINER_DEPTH = 4;
const NS_PER_MS = 1_000_000n;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonRecord = { [key: string]: Json };

/** Where a record keeps each thing. A path is dot-separated keys, e.g. "langsmith.run_id". */
export interface FieldMap {
  id: string;
  /** A parent id, or a list of ancestors; null when records carry none (a flat list is refused). */
  parent: string | null;
  /** For a list of ancestors: which end is the direct parent. */
  parentIn: "last" | "first";
  trace: string | null;
  start: string;
  end: string | null;
  /** A duration in milliseconds, used when there is no end time. */
  durationMs: string | null;
  kind: string | null;
  name: string | null;
  inputTokens: string[];
  outputTokens: string[];
  /** Paths whose non-empty value means the run failed. */
  errorValue: string[];
  /** Paths holding a status word; a failure word on a tool run means it failed. */
  errorStatus: string[];
}

/** What the engine understood, shown to the person so a wrong reading is visible. */
export interface ReadReport {
  profile: string | null;
  records: number;
  fields: FieldMap;
  /** "recorded" when end times or durations were present, "estimated" otherwise. */
  durations: "recorded" | "estimated";
  /** Records whose kind value is in no vocabulary; they are read as plain structure. */
  unknownKinds: number;
}

const ID_KEYS = ["span_id", "spanId", "run_id", "runId", "observation_id", "observationId", "id", "uuid"];
const PARENT_KEYS = [
  "parent_span_id", "parentSpanId", "parent_run_id", "parentRunId", "parent_observation_id", "parentObservationId",
  "parent_id", "parentId", "parent_run_ids", "parent_ids", "parent",
];
const TRACE_KEYS = ["trace_id", "traceId"];
const START_KEYS = ["start_time", "startTime", "started_at", "startedAt", "start_time_unix_nano", "startTimeUnixNano", "start", "timestamp", "created_at", "createdAt", "dotted_order"];
const END_KEYS = ["end_time", "endTime", "ended_at", "endedAt", "end_time_unix_nano", "endTimeUnixNano", "end", "completed_at", "completedAt"];
// Only names that state their unit. A bare "duration" or "latency" is seconds in some tools
// and milliseconds in others; reading it would be a guess, so it is left alone.
const DURATION_MS_KEYS = ["duration_ms", "durationMs", "latency_ms", "latencyMs", "elapsed_ms", "elapsedMs"];
const KIND_KEYS = ["run_type", "runType", "observation_type", "observationType", "span_kind", "spanKind", "openinference.span.kind", "gen_ai.operation.name", "type", "kind"];
const NAME_KEYS = ["name", "span_name", "spanName"];
const INPUT_TOKEN_KEYS = ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"];
const OUTPUT_TOKEN_KEYS = ["output_tokens", "outputTokens", "completion_tokens", "completionTokens"];
/** Objects under which token counts are usually found. */
const TOKEN_CONTAINERS = ["", "usage", "usage_metadata", "usageMetadata", "token_usage", "tokenUsage", "usage_details", "usageDetails", "metadata.usage_metadata", "attributes"];
const ERROR_VALUE_KEYS = ["error", "exception"];
const ERROR_STATUS_KEYS = ["status", "status_code", "statusCode", "level", "state", "outcome"];
/**
 * The only objects fields are looked for in, besides the record itself. A closed list of
 * structural containers: never "inputs", "outputs" or anything else that holds content,
 * where a key that happens to be called "id" or "name" would be someone's data.
 */
const STRUCTURE_NESTS = ["span", "context", "span_context", "spanContext", "langsmith", "data", "attributes", "meta"];

const KIND_WORDS: Record<string, Kind> = {
  llm: "model", generation: "model", chat: "model", completion: "model", chat_completion: "model", text_completion: "model", model: "model",
  tool: "tool", function: "tool", function_call: "tool", tool_call: "tool", execute_tool: "tool",
  retriever: "retrieval", retrieval: "retrieval", embedding: "retrieval", embeddings: "retrieval", reranker: "retrieval",
  agent: "agent", invoke_agent: "agent",
  chain: "chain", span: "chain", task: "chain", workflow: "chain", parser: "chain", prompt: "chain", event: "chain", default: "chain", guardrail: "chain", evaluator: "chain",
};
const FAILURE_WORDS = new Set(["error", "failed", "failure", "exception", "status_code_error"]);

function isRecord(value: Json | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value at a dotted path, or undefined. Keys that themselves contain dots are tried whole first. */
export function pick(record: JsonRecord, path: string): Json | undefined {
  if (path in record) return record[path];
  let value: Json | undefined = record;
  for (const key of path.split(".")) {
    if (!isRecord(value)) return undefined;
    value = value[key];
  }
  return value;
}

/** Candidate paths for a list of key names: at the root, then in the structural containers. */
function pathsFor(keys: string[]): string[] {
  return [...keys, ...STRUCTURE_NESTS.flatMap((nest) => keys.map((key) => `${nest}.${key}`))];
}

function share(sample: JsonRecord[], path: string, test: (value: Json) => boolean): number {
  let hits = 0;
  for (const record of sample) {
    const value = pick(record, path);
    if (value !== undefined && test(value)) hits += 1;
  }
  return sample.length === 0 ? 0 : hits / sample.length;
}

const isIdLike = (value: Json): boolean => (typeof value === "string" && value !== "") || typeof value === "number";
const isTimeLike = (value: Json): boolean => toNs(value) !== null;
const isCount = (value: Json): boolean => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The first candidate path present often enough; candidates are in order of preference. */
function firstPath(sample: JsonRecord[], candidates: string[], test: (value: Json) => boolean, minShare: number): string | null {
  for (const path of candidates) if (share(sample, path, test) >= minShare && share(sample, path, test) > 0) return path;
  return null;
}

/**
 * A time as nanoseconds since the epoch, or null. Accepts ISO 8601 (to the nanosecond),
 * epoch numbers (the unit follows from the magnitude: seconds, milli, micro or nanoseconds
 * do not overlap for any date between 2001 and 2286), and LangSmith's dotted order.
 */
export function toNs(value: Json): bigint | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return epochToNs(BigInt(Math.trunc(value)));
  if (typeof value !== "string" || value === "") return null;
  if (/^\d+$/.test(value)) return epochToNs(BigInt(value));
  const dotted = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{6})Z[0-9a-f-]{36}$/.exec(value);
  if (dotted !== null) {
    const [, year, month, day, hour, minute, second, micros] = dotted;
    const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
    return BigInt(ms) * NS_PER_MS + BigInt(micros!) * 1000n;
  }
  const iso = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  if (iso === null) return null;
  const ms = Date.parse(`${iso[1]!.replace(" ", "T")}${iso[3] ?? "Z"}`);
  if (Number.isNaN(ms)) return null;
  return BigInt(ms) * NS_PER_MS + BigInt((iso[2] ?? "").padEnd(9, "0") || "0");
}

function epochToNs(value: bigint): bigint | null {
  if (value >= 10n ** 18n && value < 10n ** 19n) return value;
  if (value >= 10n ** 15n && value < 10n ** 16n) return value * 1000n;
  if (value >= 10n ** 12n && value < 10n ** 13n) return value * NS_PER_MS;
  if (value >= 10n ** 9n && value < 10n ** 10n) return value * 1_000_000_000n;
  return null;
}

/** The largest array of objects in the document: the records. */
export function findRecords(document: Json): JsonRecord[] {
  let best: JsonRecord[] = [];
  const visit = (value: Json, depth: number): void => {
    if (Array.isArray(value)) {
      const records = value.filter(isRecord);
      if (records.length === value.length && records.length > best.length) best = records;
      if (depth < MAX_CONTAINER_DEPTH) for (const item of value.slice(0, SAMPLE_SIZE)) visit(item, depth + 1);
    } else if (isRecord(value) && depth < MAX_CONTAINER_DEPTH) {
      for (const child of Object.values(value)) visit(child, depth + 1);
    }
  };
  visit(document, 0);
  return best;
}

function refuse(found: Partial<Record<string, string | null>>, missing: string): never {
  const seen = Object.entries(found)
    .filter(([, path]) => path)
    .map(([role, path]) => `${role} in "${path}"`)
    .join(", ");
  throw new SpanartError(
    "UNKNOWN_FORMAT",
    `this does not read as a span tree: no ${missing}${seen === "" ? "" : ` (found ${seen})`}. Accepted: a Claude Code or Codex session, OpenTelemetry trace lines, or a JSON export of spans with an id, a parent and a start time`,
  );
}

function tokenPaths(sample: JsonRecord[], keys: string[]): string[] {
  const candidates = TOKEN_CONTAINERS.flatMap((container) => keys.map((key) => (container === "" ? key : `${container}.${key}`)));
  return candidates.filter((path) => share(sample, path, isCount) > 0);
}

/** Work out which field plays which role, from the records themselves. */
export function recognise(records: JsonRecord[]): FieldMap {
  const sample = records.slice(0, SAMPLE_SIZE);
  const id = firstPath(sample, pathsFor(ID_KEYS), isIdLike, REQUIRED_SHARE);
  if (id === null) refuse({}, "identifier on the records");
  const start = firstPath(sample, pathsFor(START_KEYS), isTimeLike, REQUIRED_SHARE);
  if (start === null) refuse({ id }, "start time");
  // A parent is absent on roots, so any presence counts; an array is a list of ancestors.
  const parent = firstPath(
    sample,
    pathsFor(PARENT_KEYS).filter((path) => path !== id),
    (value) => isIdLike(value) || (Array.isArray(value) && value.length > 0),
    0,
  );
  if (parent === null) refuse({ id, start }, "parent on any record, so there is no tree");

  const kindWord = (value: Json): boolean => typeof value === "string" && value.toLowerCase() in KIND_WORDS;
  return {
    id,
    parent,
    parentIn: "last",
    trace: firstPath(sample, pathsFor(TRACE_KEYS), isIdLike, REQUIRED_SHARE),
    start,
    end: firstPath(sample, pathsFor(END_KEYS).filter((path) => path !== start), isTimeLike, 0.5),
    durationMs: firstPath(sample, pathsFor(DURATION_MS_KEYS), (value) => typeof value === "number" && value >= 0, 0.5),
    // A "type" or "kind" field only counts when its values are words we know.
    kind: firstPath(sample, pathsFor(KIND_KEYS), kindWord, 0),
    // Often only tools are named, so any presence counts.
    name: firstPath(sample, pathsFor(NAME_KEYS), (value) => typeof value === "string", 0),
    inputTokens: tokenPaths(sample, INPUT_TOKEN_KEYS),
    outputTokens: tokenPaths(sample, OUTPUT_TOKEN_KEYS),
    // Failure fields are read on the record itself only.
    errorValue: ERROR_VALUE_KEYS.filter((path) => share(sample, path, () => true) > 0),
    errorStatus: ERROR_STATUS_KEYS.filter((path) => share(sample, path, (value) => typeof value === "string") > 0),
  };
}

function firstCount(record: JsonRecord, paths: string[]): number | null {
  for (const path of paths) {
    const value = pick(record, path);
    if (value !== undefined && isCount(value)) return value as number;
  }
  return null;
}

function hasValue(value: Json | undefined): boolean {
  if (value === undefined || value === null || value === false || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function parentOf(record: JsonRecord, fields: FieldMap): string | null {
  if (fields.parent === null) return null;
  const value = pick(record, fields.parent);
  if (Array.isArray(value)) {
    const direct = fields.parentIn === "last" ? value.at(-1) : value[0];
    return direct !== undefined && direct !== null && isIdLike(direct) ? String(direct) : null;
  }
  return value !== undefined && value !== null && isIdLike(value) ? String(value) : null;
}

/** A list of ancestors can run root-first or parent-first; the tree itself says which. */
function ancestorOrder(records: JsonRecord[], fields: FieldMap): "last" | "first" {
  if (fields.parent === null) return "last";
  const depthOf = new Map<string, number>();
  let lists = 0;
  for (const record of records) {
    const value = pick(record, fields.parent);
    if (Array.isArray(value)) {
      lists += 1;
      depthOf.set(String(pick(record, fields.id)), value.length);
    }
  }
  if (lists === 0) return "last";
  // The direct parent of a record with n ancestors has n - 1 of them.
  const consistent = (order: "last" | "first"): number => {
    let agree = 0;
    for (const record of records) {
      const value = pick(record, fields.parent!);
      if (!Array.isArray(value) || value.length === 0) continue;
      const direct = order === "last" ? value.at(-1) : value[0];
      if (direct !== undefined && depthOf.get(String(direct)) === value.length - 1) agree += 1;
    }
    return agree;
  };
  return consistent("first") > consistent("last") ? "first" : "last";
}

interface Draft {
  span: RawSpan;
  hasEnd: boolean;
}

/** Without recorded ends, a span is taken to end when its next sibling starts, else with its parent. */
function estimateEnds(drafts: Draft[]): void {
  const children = new Map<string, Draft[]>();
  const byTrace = new Map<string, Draft[]>();
  for (const draft of drafts) {
    const key = `${draft.span.traceId}\n${draft.span.parentSpanId ?? ""}`;
    (children.get(key) ?? children.set(key, []).get(key)!).push(draft);
    (byTrace.get(draft.span.traceId) ?? byTrace.set(draft.span.traceId, []).get(draft.span.traceId)!).push(draft);
  }
  const latest = new Map<string, bigint>();
  for (const [traceId, list] of byTrace) latest.set(traceId, list.reduce((max, draft) => (draft.span.startNs > max ? draft.span.startNs : max), 0n));

  // Parents are settled before their children: a queue from the roots down, each record once.
  const queue = drafts.filter((draft) => draft.span.parentSpanId === null);
  for (const root of queue) if (!root.hasEnd) root.span.endNs = latest.get(root.span.traceId)!;
  for (let at = 0; at < queue.length; at++) {
    const parent = queue[at]!;
    const kids = (children.get(`${parent.span.traceId}\n${parent.span.spanId}`) ?? []).sort((a, b) => (a.span.startNs < b.span.startNs ? -1 : a.span.startNs > b.span.startNs ? 1 : 0));
    kids.forEach((kid, index) => {
      if (!kid.hasEnd) {
        const next = kids[index + 1];
        const end = next === undefined ? parent.span.endNs : next.span.startNs;
        kid.span.endNs = end > kid.span.startNs ? end : kid.span.startNs;
      }
      queue.push(kid);
    });
  }
}

/** Read records with a known field map. Used directly by profiles, and after recognise(). */
export function readRecords(records: JsonRecord[], fields: FieldMap, profile: string | null): { spans: RawSpan[]; report: ReadReport } {
  if (records.length > MAX_FILE_SPANS) throw new SpanartError("TOO_MANY_FILE_SPANS", `more than ${MAX_FILE_SPANS} records in one file`);
  const resolved: FieldMap = { ...fields, parentIn: profile === null ? ancestorOrder(records, fields) : fields.parentIn };
  let unknownKinds = 0;
  let recordedEnds = 0;
  const drafts: Draft[] = [];

  for (const record of records) {
    const idValue = pick(record, resolved.id);
    const startNs = toNs(pick(record, resolved.start) ?? null);
    if (idValue === undefined || idValue === null || !isIdLike(idValue) || startNs === null) {
      throw new SpanartError("UNKNOWN_FORMAT", `a record has no "${resolved.id}" or no readable "${resolved.start}"`);
    }
    const kindValue = resolved.kind === null ? undefined : pick(record, resolved.kind);
    const kind: Kind | undefined = typeof kindValue === "string" ? KIND_WORDS[kindValue.toLowerCase()] : undefined;
    if (kind === undefined && typeof kindValue === "string") unknownKinds += 1;
    const nameValue = resolved.name === null ? undefined : pick(record, resolved.name);
    const name = typeof nameValue === "string" ? nameValue : "";

    let endNs: bigint | null = resolved.end === null ? null : toNs(pick(record, resolved.end) ?? null);
    if (endNs === null && resolved.durationMs !== null) {
      const duration = pick(record, resolved.durationMs);
      if (typeof duration === "number" && duration >= 0) endNs = startNs + BigInt(Math.round(duration)) * NS_PER_MS;
    }
    if (endNs !== null) recordedEnds += 1;

    const failedByValue = resolved.errorValue.some((path) => hasValue(pick(record, path)));
    // A status word is only believed on a tool: wrappers often carry their child's status,
    // and counting it twice would turn one failure into a stack of them.
    const failedByStatus = kind === "tool" && resolved.errorStatus.some((path) => {
      const status = pick(record, path);
      return typeof status === "string" && FAILURE_WORDS.has(status.toLowerCase());
    });

    const attrs: RawSpan["attrs"] = {};
    if (kind === "model") attrs["gen_ai.operation.name"] = "chat";
    else if (kind === "tool") attrs["gen_ai.operation.name"] = "execute_tool";
    else if (kind === "agent") attrs["gen_ai.operation.name"] = "invoke_agent";
    else if (kind === "retrieval") attrs["gen_ai.operation.name"] = "retrieval";
    else if (kind === "chain") attrs["langsmith.span.kind"] = "chain";
    // The tool's name is kept only to choose its class; every other name is hashed below.
    if (kind === "tool" && name !== "") attrs["gen_ai.tool.name"] = name;
    const input = firstCount(record, resolved.inputTokens);
    const output = firstCount(record, resolved.outputTokens);
    if (input !== null && output !== null) {
      attrs["gen_ai.usage.input_tokens"] = input;
      attrs["gen_ai.usage.output_tokens"] = output;
    }

    const traceValue = resolved.trace === null ? undefined : pick(record, resolved.trace);
    drafts.push({
      hasEnd: endNs !== null,
      span: {
        traceId: traceValue !== undefined && traceValue !== null && isIdLike(traceValue) ? String(traceValue) : "",
        spanId: String(idValue),
        parentSpanId: parentOf(record, resolved),
        nameKey: sha256Bare(name),
        startNs,
        endNs: endNs !== null && endNs >= startNs ? endNs : startNs,
        error: failedByValue || failedByStatus,
        attrs,
      },
    });
  }

  // Without a trace field, each root and everything under it is one run.
  if (resolved.trace === null) {
    const parentOfId = new Map(drafts.map((draft) => [draft.span.spanId, draft.span.parentSpanId]));
    const rootOf = (id: string): string => {
      let current = id;
      // Bounded by the number of records: a parent cycle cannot loop forever.
      for (let hops = 0; hops <= drafts.length; hops++) {
        const parent = parentOfId.get(current);
        if (parent === null || parent === undefined) return current;
        current = parent;
      }
      throw new SpanartError("UNKNOWN_FORMAT", "the records' parents form a loop");
    };
    for (const draft of drafts) draft.span.traceId = rootOf(draft.span.spanId);
  }

  const durations = recordedEnds * 2 >= drafts.length ? "recorded" : "estimated";
  if (durations === "estimated") {
    for (const draft of drafts) draft.hasEnd = false;
    estimateEnds(drafts);
  }
  return { spans: drafts.map((draft) => draft.span), report: { profile, records: records.length, fields: resolved, durations, unknownKinds } };
}

/** Read any JSON export of a span tree, by recognising its fields. */
export function readGeneric(document: Json): { spans: RawSpan[]; report: ReadReport } {
  const records = findRecords(document);
  if (records.length === 0) refuse({}, "list of records");
  return readRecords(records, recognise(records), null);
}

/** The report in one sentence, for the page and the command line. */
export function describeReport(report: ReadReport): string {
  const { fields } = report;
  const parts = [`id in "${fields.id}"`, `parent in "${fields.parent}"`, `kind in ${fields.kind === null ? "no field" : `"${fields.kind}"`}`];
  const source = report.profile === null ? "a generic span export" : `a ${report.profile}`;
  const durations = report.durations === "estimated" ? "; no end times, so durations are estimated" : "";
  const unknown = report.unknownKinds === 0 ? "" : `; ${report.unknownKinds} records of a kind it does not know`;
  return `Read as ${source}: ${report.records} records, ${parts.join(", ")}${durations}${unknown}.`;
}
