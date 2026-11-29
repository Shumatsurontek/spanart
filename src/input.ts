// One way in for both input formats, fed line by line so a browser can stream a
// 100 MB session log without holding it as one string.

import { SESSION_ADAPTER_ID, SessionParser } from "./adapters/claude-code";
import { ADAPTER_ID as OTLP_ADAPTER_ID } from "./adapters/genai";
import { SpanartError } from "./errors";
import { MAX_FILE_SPANS } from "./limits";
import { type RawSpan, groupByTrace, parseOtlpJsonl } from "./otlp";

const ID_PREFIX = 12;

export interface Run {
  /** Short handle to select the run: a trace id prefix, or "turn-<n>". */
  id: string;
  spans: RawSpan[];
}

export interface RunSet {
  adapter: string;
  runs: Run[];
}

export class RunReader {
  private mode: "otlp" | "session" | null = null;
  private readonly otlpSpans: RawSpan[] = [];
  private readonly session = new SessionParser();

  push(line: string): void {
    if (this.mode === null) {
      if (line.trim() === "") return;
      // The Collector's file exporter starts every line with a resourceSpans object.
      this.mode = line.includes('"resourceSpans"') ? "otlp" : "session";
    }
    if (this.mode === "session") {
      this.session.push(line);
      return;
    }
    for (const span of parseOtlpJsonl(line)) {
      if (this.otlpSpans.length >= MAX_FILE_SPANS) {
        throw new SpanartError("TOO_MANY_FILE_SPANS", `more than ${MAX_FILE_SPANS} spans in one file`);
      }
      this.otlpSpans.push(span);
    }
  }

  finish(): RunSet {
    if (this.mode === "session") {
      return {
        adapter: SESSION_ADAPTER_ID,
        runs: this.session.finish().map((turn) => ({ id: `turn-${turn.ordinal}`, spans: turn.spans })),
      };
    }
    return {
      adapter: OTLP_ADAPTER_ID,
      runs: [...groupByTrace(this.otlpSpans)].map(([traceId, spans]) => ({ id: traceId.slice(0, ID_PREFIX), spans })),
    };
  }
}

export function readRuns(text: string): RunSet {
  const reader = new RunReader();
  for (const line of text.split("\n")) reader.push(line);
  return reader.finish();
}

/** The run whose id starts with `selector`. Exactly one must match. */
export function selectRun(set: RunSet, selector: string): Run {
  const exact = set.runs.filter((run) => run.id === selector);
  const matches = exact.length > 0 ? exact : set.runs.filter((run) => run.id.startsWith(selector));
  if (matches.length !== 1) {
    throw new SpanartError("TRACE_NOT_FOUND", `"${selector}" matches ${matches.length} runs`);
  }
  return matches[0]!;
}
