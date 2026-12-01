// One way in for every input format, fed line by line so a browser can stream a
// 100 MB session log without holding it as one string.
//
//   OpenTelemetry trace lines   every line is an object with "resourceSpans"
//   Claude Code session log     every line is an object with a "type" and a "sessionId"
//   Codex session log           the first line is an object of type "session_meta"
//   any other JSON              read whole, by profile or by the generic engine

import { SESSION_ADAPTER_ID, SessionParser } from "./adapters/claude-code";
import { CODEX_ADAPTER_ID, CodexParser } from "./adapters/codex";
import { ADAPTER_ID as OTLP_ADAPTER_ID } from "./adapters/genai";
import { type Json, describeReport } from "./adapters/generic";
import { readJsonDocument } from "./adapters/profiles";
import { SpanartError } from "./errors";
import { MAX_FILE_SPANS } from "./limits";
import { type RawSpan, groupByTrace, parseOtlpJsonl } from "./otlp";

const ID_PREFIX = 12;
/** Largest JSON export read whole. Session logs and trace lines are streamed, not held. */
export const MAX_JSON_CHARS = 256 * 1024 * 1024;

export interface Run {
  /** Short handle to select the run: a trace id prefix, or "turn-<n>". */
  id: string;
  spans: RawSpan[];
}

export interface RunSet {
  adapter: string;
  runs: Run[];
  /** How the file was read, when that involved any interpretation. Shown to the person. */
  notes: string[];
}

type Mode = "otlp" | "session" | "codex" | "json";

function modeOf(firstLine: string): Mode {
  if (firstLine.includes('"resourceSpans"')) return "otlp";
  // A session log line is a complete object naming its session; anything else that is
  // JSON (one long line, or indented over many) is read whole.
  try {
    const first = JSON.parse(firstLine) as { type?: unknown; sessionId?: unknown; payload?: unknown } | null;
    if (first !== null && typeof first === "object" && typeof first.type === "string" && typeof first.sessionId === "string") return "session";
    if (first !== null && typeof first === "object" && first.type === "session_meta" && typeof first.payload === "object") return "codex";
  } catch {
    // Not a complete object on its own: the first line of an indented document.
  }
  return "json";
}

function runsByTrace(spans: RawSpan[]): Run[] {
  return [...groupByTrace(spans)].map(([traceId, traceSpans]) => ({ id: traceId.slice(0, ID_PREFIX), spans: traceSpans }));
}

export class RunReader {
  private mode: Mode | null = null;
  private readonly otlpSpans: RawSpan[] = [];
  private readonly session = new SessionParser();
  private readonly codex = new CodexParser();
  private readonly jsonLines: string[] = [];
  private jsonChars = 0;

  push(line: string): void {
    if (this.mode === null) {
      if (line.trim() === "") return;
      this.mode = modeOf(line);
    }
    if (this.mode === "session") {
      this.session.push(line);
      return;
    }
    if (this.mode === "codex") {
      this.codex.push(line);
      return;
    }
    if (this.mode === "json") {
      this.jsonChars += line.length + 1;
      if (this.jsonChars > MAX_JSON_CHARS) throw new SpanartError("TOO_MANY_FILE_SPANS", `a JSON export larger than ${MAX_JSON_CHARS / (1024 * 1024)} MB`);
      this.jsonLines.push(line);
      return;
    }
    for (const span of parseOtlpJsonl(line)) {
      if (this.otlpSpans.length >= MAX_FILE_SPANS) {
        throw new SpanartError("TOO_MANY_FILE_SPANS", `more than ${MAX_FILE_SPANS} spans in one file`);
      }
      this.otlpSpans.push(span);
    }
  }

  private finishJson(): RunSet {
    let document: Json;
    try {
      document = JSON.parse(this.jsonLines.join("\n")) as Json;
    } catch {
      // Not one document: perhaps one record per line.
      try {
        document = this.jsonLines.filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Json);
      } catch {
        throw new SpanartError("UNKNOWN_FORMAT", "this file is not JSON. Accepted: a Claude Code or Codex session, OpenTelemetry trace lines, or a JSON export of spans");
      }
    }
    const read = readJsonDocument(document);
    return { adapter: read.adapter, runs: runsByTrace(read.spans), notes: [describeReport(read.report)] };
  }

  finish(): RunSet {
    if (this.mode === "json") return this.finishJson();
    if (this.mode === "session") {
      return {
        adapter: SESSION_ADAPTER_ID,
        runs: this.session.finish().map((turn) => ({ id: `turn-${turn.ordinal}`, spans: turn.spans })),
        notes: [],
      };
    }
    if (this.mode === "codex") {
      return { adapter: CODEX_ADAPTER_ID, runs: this.codex.finish().map((turn) => ({ id: `turn-${turn.ordinal}`, spans: turn.spans })), notes: [] };
    }
    if (this.mode === null) throw new SpanartError("UNKNOWN_FORMAT", "this file is empty");
    return { adapter: OTLP_ADAPTER_ID, runs: runsByTrace(this.otlpSpans), notes: [] };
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
