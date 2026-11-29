// A synthetic Claude Code session log, in the shape measured on real ones: an assistant
// message split over several lines sharing message.id (usage repeated), tool results as
// user lines, and plenty of unrelated lines in between. Nothing here is from a real session.

import { CANARY } from "./generate";

type Tool = { name: string; ms: number; fail?: boolean };
export type SessionTurnSpec = { thinkMs: number; tokens: number; tools: Tool[] }[];

const BASE_MS = Date.parse("2026-01-01T10:00:00.000Z");

export class SessionBuilder {
  readonly lines: string[] = [];
  private clockMs = BASE_MS;
  private nextMessage = 1;
  private nextTool = 1;

  /** `leak` plants the canary everywhere content can live. */
  constructor(private readonly leak: boolean = false) {}

  private get text(): string {
    return this.leak ? CANARY : "x";
  }

  private line(value: Record<string, unknown>): void {
    this.lines.push(JSON.stringify({ sessionId: "s", cwd: this.text, timestamp: new Date(this.clockMs).toISOString(), ...value }));
  }

  noise(): this {
    this.line({ type: "attachment", attachment: { text: this.text } });
    // Mentions a user line inside its payload: must not be mistaken for one.
    this.line({ type: "api-request-blob", blob: `{"type":"user","content":"${this.text}"}` });
    return this;
  }

  prompt(): this {
    this.clockMs += 1_000;
    this.line({ type: "user", promptId: `p${this.lines.length}`, message: { role: "user", content: this.text } });
    return this;
  }

  /** A prompt answered locally, with no model call (a slash command). */
  localCommand(): this {
    this.line({ type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: this.text }] } });
    return this.prompt();
  }

  turn(steps: SessionTurnSpec): this {
    this.prompt();
    for (const step of steps) {
      const id = `msg_${this.nextMessage++}`;
      const usage = { input_tokens: 10, cache_read_input_tokens: step.tokens - 210, cache_creation_input_tokens: 0, output_tokens: 200 };
      const assistant = (block: Record<string, unknown>) => this.line({ type: "assistant", message: { id, role: "assistant", usage, content: [block] } });

      this.clockMs += step.thinkMs;
      assistant({ type: "thinking", thinking: this.text });
      assistant({ type: "text", text: this.text });
      const calls = step.tools.map((tool) => ({ tool, id: `toolu_${this.nextTool++}` }));
      for (const call of calls) assistant({ type: "tool_use", id: call.id, name: call.tool.name, input: { command: this.text } });
      this.noise();
      for (const call of calls) {
        this.clockMs += call.tool.ms;
        this.line({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, is_error: call.tool.fail === true, content: this.text }] },
          toolUseResult: { stdout: this.text },
        });
      }
    }
    return this;
  }

  build(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

export const SESSION_TURNS: SessionTurnSpec[] = [
  [
    { thinkMs: 3_000, tokens: 22_000, tools: [{ name: "Read", ms: 40 }, { name: "Grep", ms: 90 }] },
    { thinkMs: 5_000, tokens: 26_000, tools: [{ name: "Bash", ms: 4_000, fail: true }] },
    { thinkMs: 2_500, tokens: 27_000, tools: [{ name: "Bash", ms: 6_000 }] },
    { thinkMs: 4_000, tokens: 31_000, tools: [{ name: "Edit", ms: 30 }] },
    { thinkMs: 2_000, tokens: 32_000, tools: [] },
  ],
  [{ thinkMs: 1_500, tokens: 33_000, tools: [] }],
  [
    { thinkMs: 6_000, tokens: 40_000, tools: [{ name: "WebSearch", ms: 2_000 }, { name: "Agent", ms: 90_000 }] },
    { thinkMs: 9_000, tokens: 61_000, tools: [{ name: "mcp__slack__send_message", ms: 700 }] },
    { thinkMs: 3_000, tokens: 62_000, tools: [] },
  ],
];

export function sessionFixture(leak = false): string {
  const builder = new SessionBuilder(leak).noise();
  for (const turn of SESSION_TURNS) builder.turn(turn);
  return builder.build();
}
