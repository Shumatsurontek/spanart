// What a session log gives, whatever tool wrote it: turns, each a prompt answered by model
// calls and tool calls. Shared by the session adapters so that a turn becomes the same spans
// whether it came from Claude Code or from Codex, and reduction, retries, bounds and
// rendering stay one pipeline.

import { sha256Bare } from "../hash";
import type { RawSpan } from "../otlp";

/** Lines accepted from one session file. The largest real log measured had 22,444. */
export const MAX_SESSION_LINES = 500_000;
/** Turns accepted from one session file. */
export const MAX_TURNS = 5_000;

const SEQUENCE_DIGITS = 7;
export const NS_PER_MS = 1_000_000n;

export interface ModelCall {
  sequence: number;
  startNs: bigint;
  endNs: bigint;
  inputTokens: number;
  outputTokens: number;
}

export interface ToolCall {
  sequence: number;
  name: string;
  startNs: bigint;
  endNs: bigint;
  failed: boolean;
}

export interface TurnDraft {
  ordinal: number;
  startNs: bigint;
  lastNs: bigint;
  /** Next position in the turn: model and tool calls share one order. */
  sequence: number;
  models: Map<string, ModelCall>;
  tools: Map<string, ToolCall>;
}

export interface SessionTurn {
  /** 1-based position of the prompt in the session. */
  ordinal: number;
  spans: RawSpan[];
}

export function later(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function newTurn(ordinal: number, atNs: bigint): TurnDraft {
  return { ordinal, startNs: atNs, lastNs: atNs, sequence: 0, models: new Map(), tools: new Map() };
}

export function turnSpans(turn: TurnDraft): SessionTurn {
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
