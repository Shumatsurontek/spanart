// A synthetic Codex session log, in the shape measured on real ones: every line is
// {timestamp, ordinal, type, payload}; a turn runs from task_started to task_complete; a
// tool call and its result are two items sharing a call_id; tokens follow each model call;
// a command's failure and its kind arrive in a separate event. Nothing here is from a real
// session.

import { CANARY } from "./generate";

/** One command a call ran: its kind, from Codex's closed list, and whether it failed. */
type Command = { kind: "read" | "search" | "list_files" | "unknown"; fail?: boolean };
type Call = { name: string; ms: number; custom?: boolean; commands?: Command[]; interrupted?: boolean };
export type CodexTurnSpec = { thinkMs: number; tokens: number; calls: Call[] }[];

const BASE_MS = Date.parse("2026-02-01T09:00:00.000Z");

export class CodexBuilder {
  readonly lines: string[] = [];
  private clockMs = BASE_MS;
  private ordinal = 0;
  private nextCall = 1;
  private nextTurn = 1;

  /** `leak` plants the canary everywhere content can live. */
  constructor(private readonly leak: boolean = false) {
    this.record("session_meta", { id: "session", cwd: this.text, instructions: this.text, base_instructions: { text: this.text } });
  }

  private get text(): string {
    return this.leak ? CANARY : "x";
  }

  private record(type: string, payload: Record<string, unknown>): void {
    this.lines.push(JSON.stringify({ timestamp: new Date(this.clockMs).toISOString(), ordinal: this.ordinal++, type, payload }));
  }

  /** Records that carry nothing the adapter reads, some of them large. */
  noise(): this {
    this.record("turn_context", { cwd: this.text, model: "some-model", summary: this.text });
    this.record("world_state", { files: [{ name: this.text, content: this.text }] });
    // Mentions a tool call inside its content: must not be mistaken for one.
    this.record("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: `{"type":"function_call","name":"${this.text}"}` }] });
    return this;
  }

  /** Items replayed when a session resumes, before any turn starts. */
  replayed(): this {
    this.record("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: this.text }] });
    this.record("response_item", { type: "function_call", name: "exec_command", call_id: "replayed", arguments: this.text });
    return this;
  }

  turn(steps: CodexTurnSpec, end: "task_complete" | "turn_aborted" | "none" = "task_complete"): this {
    const turnId = `turn_${this.nextTurn++}`;
    this.clockMs += 1_000;
    this.record("event_msg", { type: "task_started", turn_id: turnId, started_at: this.clockMs, model_context_window: 200_000 });
    this.record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: this.text }] });
    for (const step of steps) {
      this.clockMs += step.thinkMs;
      this.record("response_item", { type: "reasoning", summary: [{ type: "summary_text", text: this.text }], encrypted_content: this.text });
      if (step.calls.length === 0) this.record("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: this.text }] });
      const calls = step.calls.map((call) => ({ call, id: `call_${this.nextCall++}` }));
      for (const { call, id } of calls) {
        if (call.custom) this.record("response_item", { type: "custom_tool_call", name: call.name, call_id: id, status: "completed", input: this.text });
        else this.record("response_item", { type: "function_call", name: call.name, call_id: id, arguments: JSON.stringify({ cmd: this.text }) });
      }
      this.tokens(turnId, step.tokens);
      for (const { call, id } of calls) {
        this.clockMs += call.ms;
        for (const command of call.commands ?? []) {
          this.record("event_msg", {
            type: "item_completed",
            turn_id: turnId,
            item: {
              type: "CommandExecution",
              id: `item_${id}`,
              status: command.fail === true ? "failed" : "completed",
              exit_code: command.fail === true ? 1 : 0,
              command: ["bash", "-lc", this.text],
              cwd: this.text,
              aggregated_output: this.text,
              // A nested name: a file's here, never a tool's.
              parsed_cmd: [{ type: command.kind, cmd: this.text, name: this.text, path: this.text }],
            },
          });
        }
        if (call.interrupted === true) continue;
        this.record("response_item", { type: call.custom ? "custom_tool_call_output" : "function_call_output", call_id: id, output: [{ type: "input_text", text: this.text }] });
      }
    }
    this.clockMs += 200;
    if (end !== "none") this.record("event_msg", { type: end, turn_id: turnId, completed_at: this.clockMs, last_agent_message: this.text, reason: this.text });
    return this;
  }

  /** Tokens are reported twice by recent versions: an event, then a record. Same figures. */
  private tokens(turnId: string, total: number): void {
    const usage = { input_tokens: total - 200, cached_input_tokens: total - 400, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: total };
    this.record("event_msg", { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage, model_context_window: 200_000 }, rate_limits: { plan_type: this.text } });
    this.record("token_usage_record", { turn_id: turnId, response_id: `resp_${this.ordinal}`, usage, turn_token_usage: usage, thread_token_usage: usage });
  }

  /** A web search: one item, with no separate result. */
  webSearch(): this {
    this.record("response_item", { type: "web_search_call", status: "completed", action: { type: "search", query: this.text } });
    return this;
  }

  build(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

export const CODEX_TURNS: CodexTurnSpec[] = [
  [
    { thinkMs: 2_000, tokens: 18_000, calls: [{ name: "exec_command", ms: 60, commands: [{ kind: "read" }] }, { name: "exec_command", ms: 90, commands: [{ kind: "search" }, { kind: "read" }] }] },
    { thinkMs: 1_500, tokens: 21_000, calls: [{ name: "apply_patch", ms: 40, custom: true }] },
    { thinkMs: 800, tokens: 22_000, calls: [] },
  ],
  [
    { thinkMs: 1_000, tokens: 9_000, calls: [{ name: "exec", ms: 300, custom: true, commands: [{ kind: "unknown", fail: true }] }] },
    { thinkMs: 1_200, tokens: 11_000, calls: [{ name: "exec", ms: 250, custom: true, commands: [{ kind: "unknown" }] }] },
    { thinkMs: 600, tokens: 12_000, calls: [] },
  ],
  [{ thinkMs: 500, tokens: 4_000, calls: [] }],
];

export function codexFixture(leak = false): string {
  const builder = new CodexBuilder(leak).noise();
  for (const turn of CODEX_TURNS) builder.turn(turn).noise();
  return builder.build();
}
