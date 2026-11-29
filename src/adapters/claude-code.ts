// Claude Code session logs (~/.claude/projects/<project>/<session>.jsonl) to spans.
//
// The output is the same RawSpan shape the OTLP parser produces, carrying the same
// gen_ai attributes, so reduction, retries, bounds and rendering are shared: there is
// one pipeline, with two ways in.
//
// Format, established on real logs:
//   - an assistant message is written as several lines sharing message.id, one content
//     block per line, with the same usage repeated on each
//   - a tool result is a user line holding a tool_result block that names its tool_use
//   - sub-agent transcripts live in separate files, so a sub-agent appears here as a
//     single delegate tool call
//
// One piece is one turn (a prompt up to the last event before the next prompt): whole
// sessions run to thousands of tool calls, far past MAX_NODES.

import { z } from "zod";
import { SpanartError } from "../errors";
import { sha256Bare } from "../hash";
import type { RawSpan } from "../otlp";

export const SESSION_ADAPTER_ID = "claude-code/0";

/** Lines accepted from one session file. The largest real log measured had 22,444. */
export const MAX_SESSION_LINES = 500_000;
/** Turns accepted from one session file. */
export const MAX_TURNS = 5_000;

const NS_PER_MS = 1_000_000n;
const SEQUENCE_DIGITS = 7;

// Read by projection: zod drops every key not named here, so prompts, answers, tool
// inputs and tool outputs are gone before any code below runs.
const Block = z.object({
  type: z.string(),
  id: z.string().optional(),
  name: z.string().optional(),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().nullish(),
});

const Count = z.number().int().nonnegative().nullish();

const Line = z.object({
  type: z.enum(["user", "assistant"]),
  timestamp: z.string(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  message: z.object({
    id: z.string().optional(),
    usage: z
      .object({
        input_tokens: Count,
        output_tokens: Count,
        cache_read_input_tokens: Count,
        cache_creation_input_tokens: Count,
      })
      .optional(),
    // A string body is a prompt: its text is replaced by an empty list on the way in.
    content: z.union([z.string().transform(() => []), z.array(Block)]),
  }),
});

interface ModelCall {
  sequence: number;
  startNs: bigint;
  endNs: bigint;
  inputTokens: number;
  outputTokens: number;
}

interface ToolCall {
  sequence: number;
  name: string;
  startNs: bigint;
  endNs: bigint;
  failed: boolean;
}

interface TurnDraft {
  ordinal: number;
  startNs: bigint;
  lastNs: bigint;
  sequence: number;
  models: Map<string, ModelCall>;
  tools: Map<string, ToolCall>;
}

export interface SessionTurn {
  /** 1-based position of the prompt in the session. */
  ordinal: number;
  spans: RawSpan[];
}

function toNs(timestamp: string, lineNo: number): bigint {
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) throw new SpanartError("SESSION_PARSE", `line ${lineNo}: unreadable timestamp`);
  return BigInt(ms) * NS_PER_MS;
}

function later(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export class SessionParser {
  private lineNo = 0;
  private turnCount = 0;
  private current: TurnDraft | null = null;
  private readonly turns: TurnDraft[] = [];

  push(rawLine: string): void {
    this.lineNo += 1;
    if (this.lineNo > MAX_SESSION_LINES) {
      throw new SpanartError("TOO_MANY_SESSION_LINES", `more than ${MAX_SESSION_LINES} lines`);
    }
    // Most lines are attachments and request blobs, some megabytes long. Skip them
    // without parsing; the type is checked again on the parsed object.
    if (!rawLine.includes('"type":"user"') && !rawLine.includes('"type":"assistant"')) return;

    let json: unknown;
    try {
      json = JSON.parse(rawLine);
    } catch {
      throw new SpanartError("SESSION_PARSE", `line ${this.lineNo} is not JSON`);
    }
    const topType = (json as { type?: unknown } | null)?.type;
    if (topType !== "user" && topType !== "assistant") return;
    const parsed = Line.safeParse(json);
    if (!parsed.success) {
      // Field paths only: the message of a schema error can quote the offending value.
      const where = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
      throw new SpanartError("SESSION_PARSE", `line ${this.lineNo}: unexpected shape at ${where}`);
    }
    const line = parsed.data;
    if (line.isSidechain) return;
    const atNs = toNs(line.timestamp, this.lineNo);
    if (line.type === "user") this.onUser(line, atNs);
    else this.onAssistant(line, atNs);
  }

  private onUser(line: z.infer<typeof Line>, atNs: bigint): void {
    const results = line.message.content.filter((block) => block.type === "tool_result");
    if (results.length === 0) {
      if (line.isMeta) return;
      this.turnCount += 1;
      if (this.turnCount > MAX_TURNS) throw new SpanartError("TOO_MANY_TURNS", `more than ${MAX_TURNS} turns`);
      this.current = { ordinal: this.turnCount, startNs: atNs, lastNs: atNs, sequence: 0, models: new Map(), tools: new Map() };
      this.turns.push(this.current);
      return;
    }
    const turn = this.current;
    if (turn === null) return;
    for (const result of results) {
      // A result whose call is not in this turn belongs to work resumed from before it.
      const call = result.tool_use_id === undefined ? undefined : turn.tools.get(result.tool_use_id);
      if (call === undefined) continue;
      call.endNs = later(call.startNs, atNs);
      call.failed = result.is_error === true;
    }
    turn.lastNs = later(turn.lastNs, atNs);
  }

  private onAssistant(line: z.infer<typeof Line>, atNs: bigint): void {
    const turn = this.current;
    if (turn === null) return; // assistant output before the first prompt: a resumed session
    const messageId = line.message.id ?? `line-${this.lineNo}`;
    const call = turn.models.get(messageId);
    if (call === undefined) {
      const usage = line.message.usage;
      turn.models.set(messageId, {
        sequence: turn.sequence++,
        // The call started when the previous event ended: the log records only when
        // each block finished streaming.
        startNs: turn.lastNs,
        endNs: later(turn.lastNs, atNs),
        // Usage is repeated on every line of a message, so it is read once.
        inputTokens: (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0),
        outputTokens: usage?.output_tokens ?? 0,
      });
    } else {
      call.endNs = later(call.endNs, atNs);
    }
    for (const block of line.message.content) {
      if (block.type !== "tool_use" || block.id === undefined) continue;
      // Until its result arrives the call has no duration; an interrupted call keeps none.
      turn.tools.set(block.id, { sequence: turn.sequence++, name: block.name ?? "", startNs: atNs, endNs: atNs, failed: false });
    }
    turn.lastNs = later(turn.lastNs, atNs);
  }

  /** Turns that reached the model. A prompt handled locally (a slash command) is not a run. */
  finish(): SessionTurn[] {
    return this.turns.filter((turn) => turn.models.size > 0).map(toSpans);
  }
}

function toSpans(turn: TurnDraft): SessionTurn {
  const traceId = `turn-${turn.ordinal}`;
  const rootId = "root";
  // Zero-padded sequence ids keep log order when two events share a millisecond.
  const spanId = (sequence: number): string => sequence.toString().padStart(SEQUENCE_DIGITS, "0");
  const spans: RawSpan[] = [
    {
      traceId,
      spanId: rootId,
      parentSpanId: null,
      nameKey: sha256Bare("turn"),
      startNs: turn.startNs,
      endNs: turn.lastNs,
      error: false,
      attrs: { "gen_ai.operation.name": "invoke_agent" },
    },
  ];
  for (const call of turn.models.values()) {
    spans.push({
      traceId,
      spanId: spanId(call.sequence),
      parentSpanId: rootId,
      nameKey: sha256Bare("model"),
      startNs: call.startNs,
      endNs: call.endNs,
      error: false,
      attrs: {
        "gen_ai.operation.name": "chat",
        "gen_ai.usage.input_tokens": call.inputTokens,
        "gen_ai.usage.output_tokens": call.outputTokens,
      },
    });
  }
  for (const call of turn.tools.values()) {
    spans.push({
      traceId,
      spanId: spanId(call.sequence),
      parentSpanId: rootId,
      nameKey: sha256Bare(`tool:${call.name}`),
      startNs: call.startNs,
      endNs: call.endNs,
      error: call.failed,
      attrs: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": call.name },
    });
  }
  return { ordinal: turn.ordinal, spans };
}

export function parseSession(text: string): SessionTurn[] {
  const parser = new SessionParser();
  for (const line of text.split("\n")) parser.push(line);
  return parser.finish();
}
