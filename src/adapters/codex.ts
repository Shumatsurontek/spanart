// Codex session logs (~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl) to spans.
//
// Format, established on real logs (132 files from July to November 2026, read locally):
//   - every line is {timestamp, ordinal, type, payload}; the first is a session_meta
//   - a turn runs from an event_msg "task_started" to "task_complete" or "turn_aborted"
//   - what the model wrote is a run of response_items (reasoning, message by the assistant,
//     function_call, custom_tool_call, ...). A tool's result is a "..._output" item naming
//     the call by call_id, and the next thing the model writes belongs to a new model call
//   - tokens come after each model call, in a token_usage_record or an older token_count
//   - whether a command failed is said by an event_msg "item_completed", which does not
//     name the call: it is attributed to the call still waiting for its result
//   - nearly every tool call is the same "exec". The same event says what kind of command
//     ran, from a closed list (read, search, list_files, unknown), and that is what tells a
//     turn spent reading from one spent running things
//
// One piece is one turn, as for Claude Code.

import { z } from "zod";
import { SpanartError } from "../errors";
import { MAX_SESSION_LINES, MAX_TURNS, type ModelCall, NS_PER_MS, type SessionTurn, type ToolCall, type TurnDraft, later, newTurn, turnSpans } from "./turns";

export const CODEX_ADAPTER_ID = "codex/0";

/** The top-level type sits at the start of a line; content, megabytes of it, comes after. */
const HEAD_CHARS = 160;
const FIRST_TYPE = /"type"\s*:\s*"([a-z_]+)"/;
/**
 * Records known to carry nothing read here, skipped without being parsed: some run to
 * megabytes. Only these: a line whose first type is anything else is parsed.
 */
const SKIPPED_TYPES = new Set(["session_meta", "turn_context", "world_state", "compacted", "inter_agent_communication_metadata", "retained_context"]);

/** Items the model wrote. Any of them, after a tool result or at the start of a turn, opens a model call. */
const AUTHORED = new Set(["reasoning", "agent_message", "function_call", "custom_tool_call", "web_search_call", "tool_search_call"]);
/** Calls with a name and a result to wait for. */
const NAMED_CALLS = new Set(["function_call", "custom_tool_call"]);
/** Calls the log records in one item, with no separate result. Their name is their type. */
const INLINE_CALLS: Readonly<Record<string, string>> = { web_search_call: "web_search", tool_search_call: "tool_search" };
const TURN_ENDS = new Set(["task_complete", "turn_aborted"]);
/** Kinds of command that are not running code. Anything else, "unknown" included, is. */
const READING = new Set(["read", "list_files"]);
const SEARCHING = "search";

const Count = z.number().int().nonnegative().nullish();
const Usage = z.object({ input_tokens: Count, output_tokens: Count }).nullish();

// Read by projection: zod drops every key not named here, so prompts, answers, commands,
// tool arguments and tool outputs are gone before any code below runs. `name` is read at
// this level only, where it is a tool's name: deeper, a "name" can be a file's.
const Line = z.object({
  timestamp: z.string(),
  type: z.string(),
  payload: z
    .object({
      type: z.string().nullish(),
      role: z.string().nullish(),
      name: z.string().nullish(),
      call_id: z.string().nullish(),
      // Of a command, only how it ended and which kind it was: never the command itself.
      item: z.object({ status: z.string().nullish(), parsed_cmd: z.array(z.object({ type: z.string().nullish() })).nullish() }).nullish(),
      usage: Usage,
      info: z.object({ last_token_usage: Usage }).nullish(),
    })
    .nullish(),
});
type Payload = NonNullable<z.infer<typeof Line>["payload"]>;

interface Draft extends TurnDraft {
  /** The model call being written, until a tool result closes it. */
  writing: ModelCall | null;
  /** The last model call, for the tokens that arrive after it. */
  lastModel: ModelCall | null;
  /** Calls waiting for their result, oldest first. */
  waiting: string[];
  lastTool: ToolCall | null;
  /** The kinds of command each call ran, as far as the log says. */
  commands: Map<ToolCall, Set<string>>;
}

/**
 * A call that only read or searched is named for it, so it is classed as file or search work
 * and not as code. One command of another kind and it stays what it was: running things.
 */
function nameByCommands(turn: Draft): void {
  for (const [call, kinds] of turn.commands) {
    if ([...kinds].some((kind) => kind !== SEARCHING && !READING.has(kind))) continue;
    call.name = `${call.name} ${kinds.has(SEARCHING) ? "search" : "read"}`;
  }
}

export class CodexParser {
  private lineNo = 0;
  private turnCount = 0;
  private current: Draft | null = null;
  private readonly turns: Draft[] = [];

  push(rawLine: string): void {
    this.lineNo += 1;
    if (this.lineNo > MAX_SESSION_LINES) throw new SpanartError("TOO_MANY_SESSION_LINES", `more than ${MAX_SESSION_LINES} lines`);
    if (rawLine.trim() === "") return;
    const firstType = FIRST_TYPE.exec(rawLine.slice(0, HEAD_CHARS))?.[1];
    if (firstType !== undefined && SKIPPED_TYPES.has(firstType)) return;

    let json: unknown;
    try {
      json = JSON.parse(rawLine);
    } catch {
      throw new SpanartError("SESSION_PARSE", `line ${this.lineNo} is not JSON`);
    }
    const parsed = Line.safeParse(json);
    if (!parsed.success) {
      // Field paths only: the message of a schema error can quote the offending value.
      const where = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
      throw new SpanartError("SESSION_PARSE", `line ${this.lineNo}: unexpected shape at ${where}`);
    }
    const { timestamp, type, payload } = parsed.data;
    if (payload === null || payload === undefined) return;
    const ms = Date.parse(timestamp);
    if (Number.isNaN(ms)) throw new SpanartError("SESSION_PARSE", `line ${this.lineNo}: unreadable timestamp`);
    const atNs = BigInt(ms) * NS_PER_MS;

    if (type === "event_msg") this.onEvent(payload, atNs);
    else if (type === "response_item") this.onItem(payload, atNs);
    else if (type === "token_usage_record") this.onTokens(payload.usage);
  }

  private onEvent(payload: Payload, atNs: bigint): void {
    const kind = payload.type ?? "";
    if (kind === "task_started") {
      this.turnCount += 1;
      if (this.turnCount > MAX_TURNS) throw new SpanartError("TOO_MANY_TURNS", `more than ${MAX_TURNS} turns`);
      // A turn started while another is open (rare: a sub-agent's) ends the open one.
      this.current = { ...newTurn(this.turnCount, atNs), writing: null, lastModel: null, waiting: [], lastTool: null, commands: new Map() };
      this.turns.push(this.current);
      return;
    }
    const turn = this.current;
    if (turn === null) return;
    if (TURN_ENDS.has(kind)) {
      turn.lastNs = later(turn.lastNs, atNs);
      this.current = null;
    } else if (kind === "token_count") {
      this.onTokens(payload.info?.last_token_usage);
    } else if (kind === "item_completed" && payload.item !== null && payload.item !== undefined) {
      // The event does not name its call. It is the one still waiting for its result, or,
      // when the result came first, the last one made.
      const waitingId = turn.waiting.at(-1);
      const call = waitingId === undefined ? turn.lastTool : (turn.tools.get(waitingId) ?? turn.lastTool);
      if (call === null) return;
      if (payload.item.status === "failed") call.failed = true;
      for (const command of payload.item.parsed_cmd ?? []) {
        const kinds = turn.commands.get(call) ?? new Set<string>();
        kinds.add(command.type ?? "unknown");
        turn.commands.set(call, kinds);
      }
    }
  }

  private onTokens(usage: z.infer<typeof Usage>): void {
    const call = this.current?.lastModel;
    if (call === null || call === undefined || usage === null || usage === undefined) return;
    // The latest figures for a call win: they are repeated, never added up. Here the input
    // count already includes what was read from the cache.
    call.inputTokens = usage.input_tokens ?? 0;
    call.outputTokens = usage.output_tokens ?? 0;
  }

  private onItem(payload: Payload, atNs: bigint): void {
    const turn = this.current;
    if (turn === null) return; // an item outside a turn: context replayed when a session resumes
    const kind = payload.type ?? "";

    if (kind.endsWith("_output")) {
      const call = payload.call_id === null || payload.call_id === undefined ? undefined : turn.tools.get(payload.call_id);
      if (call !== undefined) {
        call.endNs = later(call.startNs, atNs);
        turn.waiting = turn.waiting.filter((id) => id !== payload.call_id);
      }
      // What the model writes next is a new call.
      turn.writing = null;
    } else if (AUTHORED.has(kind) || (kind === "message" && payload.role === "assistant")) {
      if (turn.writing === null) {
        // The call started when the previous event ended: the log records only when each
        // item finished.
        turn.writing = { sequence: turn.sequence++, startNs: turn.lastNs, endNs: later(turn.lastNs, atNs), inputTokens: 0, outputTokens: 0 };
        turn.models.set(`model-${turn.writing.sequence}`, turn.writing);
        turn.lastModel = turn.writing;
      } else {
        turn.writing.endNs = later(turn.writing.endNs, atNs);
      }
      const inlineName = INLINE_CALLS[kind];
      if (NAMED_CALLS.has(kind) || inlineName !== undefined) {
        // Until its result arrives the call has no duration; an interrupted call keeps none.
        const call: ToolCall = { sequence: turn.sequence++, name: inlineName ?? payload.name ?? "", startNs: atNs, endNs: atNs, failed: false };
        const id = payload.call_id ?? `line-${this.lineNo}`;
        turn.tools.set(id, call);
        turn.lastTool = call;
        if (inlineName === undefined) turn.waiting.push(id);
      }
    }
    turn.lastNs = later(turn.lastNs, atNs);
  }

  /** Turns that reached the model. */
  finish(): SessionTurn[] {
    for (const turn of this.turns) nameByCommands(turn);
    return this.turns.filter((turn) => turn.models.size > 0).map(turnSpans);
  }
}

export function parseCodexSession(text: string): SessionTurn[] {
  const parser = new CodexParser();
  for (const line of text.split("\n")) parser.push(line);
  return parser.finish();
}
