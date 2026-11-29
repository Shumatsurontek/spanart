import { z } from "zod";
import { type Classified, type Kind, KINDS, TOOL_CLASSES, classify } from "./adapters/genai";
import { SpanartError } from "./errors";
import {
  MAX_DEPTH,
  MAX_DEPTH_RAW,
  MAX_DUR_BUCKET,
  MAX_NODES,
  MAX_SPANS_RAW,
  MAX_TOK_BUCKET,
  TIME_BUCKETS,
} from "./limits";
import type { RawSpan } from "./otlp";

export const SIGNALS_VERSION = 0;

const SignalNodeSchema = z
  .object({
    depth: z.number().int().min(0).max(MAX_DEPTH),
    kind: z.enum(KINDS),
    toolClass: z.enum(TOOL_CLASSES).nullable(),
    start: z.number().int().min(0).max(TIME_BUCKETS - 1),
    end: z.number().int().min(0).max(TIME_BUCKETS - 1),
    dur: z.number().int().min(0).max(MAX_DUR_BUCKET),
    tok: z.number().int().min(0).max(MAX_TOK_BUCKET).nullable(),
    status: z.enum(["ok", "error"]),
    retryOf: z.number().int().min(0).nullable(),
  })
  .strict();

/** The closed list of what a run may reveal. Integers and enums only: no names, no text, no ids. */
export const RunSignalsSchema = z
  .object({
    v: z.literal(SIGNALS_VERSION),
    nodes: z.array(SignalNodeSchema).min(1).max(MAX_NODES),
  })
  .strict();

export type SignalNode = z.infer<typeof SignalNodeSchema>;
export type RunSignals = z.infer<typeof RunSignalsSchema>;

/** Kinds that are work in themselves. Anything else only matters as structure around them. */
const WORK_KINDS: ReadonlySet<Kind> = new Set(["agent", "model", "tool", "retrieval"]);

interface Reduced {
  span: RawSpan;
  cls: Classified;
  children: Reduced[];
}

function bitLength(value: bigint): number {
  return value <= 0n ? 0 : value.toString(2).length;
}

function log2Bucket(value: bigint, max: number): number {
  return Math.min(max, Math.max(0, bitLength(value) - 1));
}

function byStart(a: Reduced, b: Reduced): number {
  if (a.span.startNs !== b.span.startNs) return a.span.startNs < b.span.startNs ? -1 : 1;
  if (a.span.endNs !== b.span.endNs) return a.span.endNs < b.span.endNs ? -1 : 1;
  // Span ids are unique within a trace, so the order is total and does not depend on
  // the order spans arrived in.
  return a.span.spanId < b.span.spanId ? -1 : 1;
}

function indexTrace(spans: RawSpan[]): { root: RawSpan; childrenOf: Map<string, RawSpan[]> } {
  if (spans.length > MAX_SPANS_RAW) {
    throw new SpanartError("TOO_MANY_SPANS", `${spans.length} spans, limit ${MAX_SPANS_RAW}`);
  }
  const byId = new Map<string, RawSpan>();
  for (const span of spans) {
    if (byId.has(span.spanId)) throw new SpanartError("DUPLICATE_SPAN", "a span id appears twice");
    byId.set(span.spanId, span);
  }
  const roots: RawSpan[] = [];
  const childrenOf = new Map<string, RawSpan[]>();
  for (const span of spans) {
    if (span.parentSpanId === null) {
      roots.push(span);
      continue;
    }
    if (!byId.has(span.parentSpanId)) {
      throw new SpanartError("INCOMPLETE_TRACE", "a span's parent is missing: the run may still be exporting");
    }
    const siblings = childrenOf.get(span.parentSpanId);
    if (siblings) siblings.push(span);
    else childrenOf.set(span.parentSpanId, [span]);
  }
  if (roots.length === 0) throw new SpanartError("INCOMPLETE_TRACE", "no root span");
  if (roots.length > 1) throw new SpanartError("MULTIPLE_ROOTS", `${roots.length} root spans in one trace`);

  // Walk down from the root: bounds the raw depth (and so the recursion below) and
  // catches parent cycles, which would leave spans unreachable.
  let reached = 0;
  let level: RawSpan[] = [roots[0]!];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_DEPTH_RAW) throw new SpanartError("TOO_DEEP_RAW", `nesting beyond ${MAX_DEPTH_RAW}`);
    reached += level.length;
    level = level.flatMap((span) => childrenOf.get(span.spanId) ?? []);
  }
  if (reached !== spans.length) throw new SpanartError("INCOMPLETE_TRACE", "spans unreachable from the root");
  return { root: roots[0]!, childrenOf };
}

/**
 * Prune and fold (SPEC §3). Agent frameworks wrap every model and tool call in a stack of
 * structural spans; without this a trivial run is 26 levels deep and mostly wrappers.
 */
function reduce(span: RawSpan, childrenOf: Map<string, RawSpan[]>): Reduced | null {
  const children: Reduced[] = [];
  for (const child of childrenOf.get(span.spanId) ?? []) {
    const reduced = reduce(child, childrenOf);
    if (reduced !== null) children.push(reduced);
  }
  const cls = classify(span);
  if (!WORK_KINDS.has(cls.kind)) {
    // Prune: a wrapper with no work and no failure under it carries no signal.
    if (children.length === 0 && !span.error) return null;
    // Fold: a wrapper around a single child is replaced by it. A failed wrapper folds
    // only into a failed child, where the failure is already recorded.
    if (children.length === 1 && (!span.error || children[0]!.span.error)) return children[0]!;
  }
  children.sort(byStart);
  return { span, cls, children };
}

export function extractSignals(spans: RawSpan[]): RunSignals {
  const { root, childrenOf } = indexTrace(spans);
  const reducedRoot = reduce(root, childrenOf);
  const hasWork = (node: Reduced): boolean => WORK_KINDS.has(node.cls.kind) || node.children.some(hasWork);
  // A lone failed span (e.g. an HTTP client's own trace) survives pruning but is not a run.
  if (reducedRoot === null || !hasWork(reducedRoot)) {
    throw new SpanartError("EMPTY_RUN", "no model, tool, retrieval or agent span");
  }

  // The time window is the raw root span, so folding the root does not shift every bucket.
  const windowNs = root.endNs - root.startNs;
  const timeBucket = (atNs: bigint): number => {
    if (windowNs <= 0n) return 0;
    const bucket = Number(((atNs - root.startNs) * BigInt(TIME_BUCKETS)) / windowNs);
    return Math.min(TIME_BUCKETS - 1, Math.max(0, bucket));
  };

  const nodes: SignalNode[] = [];
  const emit = (node: Reduced, depth: number): number => {
    if (depth > MAX_DEPTH) throw new SpanartError("TOO_DEEP", `depth beyond ${MAX_DEPTH} after reduction`);
    if (nodes.length >= MAX_NODES) throw new SpanartError("TOO_MANY_NODES", `more than ${MAX_NODES} nodes after reduction`);
    const index = nodes.length;
    const start = timeBucket(node.span.startNs);
    nodes.push({
      depth,
      kind: node.cls.kind,
      toolClass: node.cls.toolClass,
      start,
      end: Math.max(start, timeBucket(node.span.endNs)),
      dur: log2Bucket((node.span.endNs - node.span.startNs) / 1_000_000n, MAX_DUR_BUCKET),
      tok: node.cls.tokens === null ? null : log2Bucket(BigInt(node.cls.tokens), MAX_TOK_BUCKET),
      status: node.span.error ? "error" : "ok",
      retryOf: null,
    });

    // Retry (SPEC §4): OTel has no retry signal, so it is defined here as the nearest
    // earlier sibling of the same kind and name, when that sibling failed.
    const lastOfName = new Map<string, { index: number; failed: boolean }>();
    for (const child of node.children) {
      const childIndex = emit(child, depth + 1);
      const nameKey = `${child.cls.kind}:${child.span.nameKey}`;
      const previous = lastOfName.get(nameKey);
      if (previous?.failed) nodes[childIndex]!.retryOf = previous.index;
      lastOfName.set(nameKey, { index: childIndex, failed: child.span.error });
    }
    return index;
  };
  emit(reducedRoot, 0);
  return validateSignals({ v: SIGNALS_VERSION, nodes });
}

/** Schema plus the structural rules a schema cannot express. Used on extraction and on verify. */
export function validateSignals(candidate: unknown): RunSignals {
  const parsed = RunSignalsSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new SpanartError("INVALID_SIGNALS", parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  }
  const { nodes } = parsed.data;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const maxDepth = i === 0 ? 0 : nodes[i - 1]!.depth + 1;
    if (i === 0 ? node.depth !== 0 : node.depth < 1 || node.depth > maxDepth) {
      throw new SpanartError("INVALID_SIGNALS", `node ${i}: depth ${node.depth} does not form a pre-order tree`);
    }
    if (node.end < node.start) throw new SpanartError("INVALID_SIGNALS", `node ${i}: end before start`);
    if ((node.kind === "tool") !== (node.toolClass !== null)) {
      throw new SpanartError("INVALID_SIGNALS", `node ${i}: toolClass is set exactly for tools`);
    }
    if (node.retryOf !== null) {
      const failed = nodes[node.retryOf];
      const sameParent =
        failed !== undefined &&
        failed.depth === node.depth &&
        nodes.slice(node.retryOf, i).every((between) => between.depth >= node.depth);
      if (node.retryOf >= i || failed?.status !== "error" || !sameParent) {
        throw new SpanartError("INVALID_SIGNALS", `node ${i}: retryOf must point to an earlier failed sibling`);
      }
    }
  }
  return parsed.data;
}
