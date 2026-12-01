import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexBuilder, codexFixture } from "../fixtures/codex";
import { CANARY } from "../fixtures/generate";
import { sessionFixture } from "../fixtures/session";
import { CODEX_ADAPTER_ID, parseCodexSession } from "../src/adapters/codex";
import { MAX_TURNS } from "../src/adapters/turns";
import { canonicalSignals, signalsDigest } from "../src/canonical";
import { SpanartError, type ErrorCode } from "../src/errors";
import { readRuns } from "../src/input";
import { collectMonth } from "../src/month";
import { extractSignals } from "../src/signals";
import { describeTraits } from "../src/traits";

function expectCode(run: () => unknown, code: ErrorCode): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SpanartError);
    expect((error as SpanartError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, but nothing was thrown`);
}

const bigintSafe = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);
const op = (span: { attrs: Record<string, unknown> }) => span.attrs["gen_ai.operation.name"];
const toolsOf = (text: string, turn = 0) => parseCodexSession(text)[turn]!.spans.filter((span) => op(span) === "execute_tool");

describe("codex session adapter", () => {
  test("one run per turn, with its model calls and tool calls", () => {
    const turns = parseCodexSession(codexFixture());
    expect(turns.map((turn) => turn.ordinal)).toEqual([1, 2, 3]);
    const count = (turn: number, operation: string) => turns[turn]!.spans.filter((span) => op(span) === operation).length;
    // A model call is what the model wrote between two tool results.
    expect([count(0, "chat"), count(1, "chat"), count(2, "chat")]).toEqual([3, 3, 1]);
    expect([count(0, "execute_tool"), count(1, "execute_tool"), count(2, "execute_tool")]).toEqual([3, 2, 0]);
    expect(readRuns(codexFixture())).toMatchObject({ adapter: CODEX_ADAPTER_ID, notes: [] });
    expect(readRuns(codexFixture()).runs.map((run) => run.id)).toEqual(["turn-1", "turn-2", "turn-3"]);
  });

  test("a tool call lasts from the call to its result; a model call's tokens are the last reported", () => {
    const [first] = parseCodexSession(codexFixture());
    const tools = first!.spans.filter((span) => op(span) === "execute_tool");
    expect(tools.map((span) => Number(span.endNs - span.startNs) / 1e6)).toEqual([60, 150, 40]);
    const models = first!.spans.filter((span) => op(span) === "chat");
    // Reported twice (an event, then a record) with the same figures: read once, not added.
    expect(models.map((span) => [span.attrs["gen_ai.usage.input_tokens"], span.attrs["gen_ai.usage.output_tokens"]])).toEqual([
      [17_800, 200],
      [20_800, 200],
      [21_800, 200],
    ]);
  });

  test("a failed command marks the call that was waiting, and the next one is seen as its retry", () => {
    const tools = toolsOf(codexFixture(), 1);
    expect(tools.map((span) => span.error)).toEqual([true, false]);
    const { nodes } = extractSignals(parseCodexSession(codexFixture())[1]!.spans);
    expect(nodes.filter((node) => node.kind === "tool").map((node) => [node.status, node.retryOf !== null])).toEqual([
      ["error", false],
      ["ok", true],
    ]);
    expect(describeTraits(extractSignals(parseCodexSession(codexFixture())[1]!.spans))).toMatchObject({ scars: 1, regrowth: 1 });
  });

  test("a call that only read or searched is file or search work; one other command and it is code", () => {
    const classes = (calls: Parameters<CodexBuilder["turn"]>[0][number]["calls"]) => {
      const text = new CodexBuilder().turn([{ thinkMs: 100, tokens: 1_000, calls }]).build();
      return extractSignals(parseCodexSession(text)[0]!.spans)
        .nodes.filter((node) => node.kind === "tool")
        .map((node) => node.toolClass);
    };
    expect(classes([{ name: "exec", ms: 10, custom: true, commands: [{ kind: "read" }, { kind: "list_files" }] }])).toEqual(["file"]);
    expect(classes([{ name: "exec", ms: 10, custom: true, commands: [{ kind: "read" }, { kind: "search" }] }])).toEqual(["search"]);
    expect(classes([{ name: "exec", ms: 10, custom: true, commands: [{ kind: "read" }, { kind: "unknown" }] }])).toEqual(["code"]);
    expect(classes([{ name: "exec", ms: 10, custom: true }])).toEqual(["code"]);
    expect(classes([{ name: "apply_patch", ms: 10, custom: true }, { name: "write_stdin", ms: 10 }, { name: "spawn_agent", ms: 10 }, { name: "update_plan", ms: 10 }])).toEqual([
      "file",
      "code",
      "delegate",
      "other",
    ]);
  });

  test("a web search is a tool call of its own, with no result to wait for", () => {
    const text = new CodexBuilder().turn([{ thinkMs: 100, tokens: 1_000, calls: [] }], "none").webSearch().build();
    const { nodes } = extractSignals(parseCodexSession(text)[0]!.spans);
    expect(nodes.filter((node) => node.kind === "tool").map((node) => node.toolClass)).toEqual(["search"]);
  });

  test("what is replayed before a turn is not a run; an aborted or unfinished turn still is", () => {
    const text = new CodexBuilder()
      .replayed()
      .turn([{ thinkMs: 100, tokens: 1_000, calls: [{ name: "exec_command", ms: 50, interrupted: true }] }], "turn_aborted")
      .replayed()
      .turn([{ thinkMs: 100, tokens: 1_000, calls: [] }], "none")
      .build();
    const turns = parseCodexSession(text);
    expect(turns.map((turn) => turn.ordinal)).toEqual([1, 2]);
    // An interrupted call keeps no duration.
    const [interrupted] = turns[0]!.spans.filter((span) => op(span) === "execute_tool");
    expect(interrupted!.endNs).toBe(interrupted!.startNs);
  });

  test("content never reaches the spans or the signals", () => {
    const text = codexFixture(true);
    expect(text.split(CANARY).length).toBeGreaterThan(60);
    const turns = parseCodexSession(text);
    expect(JSON.stringify(turns, bigintSafe)).not.toContain(CANARY);
    for (const turn of turns) expect(canonicalSignals(extractSignals(turn.spans))).not.toContain(CANARY);
    // The canary changes no signal: content has no influence on the piece.
    expect(turns.map((turn) => signalsDigest(extractSignals(turn.spans)))).toEqual(
      parseCodexSession(codexFixture()).map((turn) => signalsDigest(extractSignals(turn.spans))),
    );
  });

  test("errors name the line, never its content", () => {
    const badDate = `${codexFixture()}{"timestamp":"not a date ${CANARY}","ordinal":1,"type":"event_msg","payload":{"type":"task_started"}}\n`;
    const badShape = `{"timestamp":"2026-01-01T00:00:00Z","ordinal":1,"type":"response_item","payload":{"type":"function_call","name":{"${CANARY}":1}}}`;
    const notJson = `{"timestamp":"2026-01-01T00:00:00Z","ordinal":1,"type":"event_msg" ${CANARY}`;
    for (const text of [badDate, badShape, notJson]) {
      try {
        parseCodexSession(text);
        throw new Error("expected a parse error");
      } catch (error) {
        expect(error).toBeInstanceOf(SpanartError);
        expect((error as SpanartError).code).toBe("SESSION_PARSE");
        expect((error as Error).message).not.toContain(CANARY);
      }
    }
  });

  test("a line laid out another way is parsed, not skipped on a guess", () => {
    // Pretty-printed with spaces: the fast path does not recognise its start.
    const spaced = (type: string, payload: unknown) => `{ "timestamp": "2026-01-01T00:00:0${type.length % 10}Z", "type": "${type}", "payload": ${JSON.stringify(payload)} }`;
    const text = [spaced("event_msg", { type: "task_started" }), spaced("response_item", { type: "reasoning" }), spaced("response_item", { type: "function_call", name: "exec_command", call_id: "c" })].join("\n");
    expect(parseCodexSession(text)[0]!.spans.length).toBe(3);
  });

  test("TOO_MANY_TURNS", () => {
    const lines = Array.from({ length: MAX_TURNS + 1 }, (_, n) => JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", ordinal: n, type: "event_msg", payload: { type: "task_started" } }));
    expectCode(() => parseCodexSession(lines.join("\n")), "TOO_MANY_TURNS");
  });
});

describe("the month across agents", () => {
  const NOW = Date.parse("2026-03-01T00:00:00Z");
  /** A home folder with sessions where each agent keeps them. */
  function home(): { claude: string; codex: string } {
    const root = mkdtempSync(join(tmpdir(), "spanart-month-"));
    const claude = join(root, ".claude", "projects");
    const codex = join(root, ".codex", "sessions");
    mkdirSync(join(claude, "project-a"), { recursive: true });
    mkdirSync(join(codex, "2026", "02", "27"), { recursive: true });
    const put = (path: string, text: string, daysAgo: number) => {
      writeFileSync(path, text);
      utimesSync(path, new Date(NOW - daysAgo * 86_400_000), new Date(NOW - daysAgo * 86_400_000));
    };
    put(join(claude, "project-a", "session.jsonl"), sessionFixture(), 3);
    put(join(codex, "2026", "02", "27", "rollout-recent.jsonl"), codexFixture(), 2);
    put(join(codex, "2026", "02", "27", "rollout-old.jsonl"), codexFixture(), 60);
    // A log one folder too high is not where Codex writes: it is not read.
    put(join(codex, "2026", "stray.jsonl"), codexFixture(), 1);
    return { claude, codex };
  }

  test("reads each agent's sessions from where it keeps them, in the order the work happened", () => {
    const { claude, codex } = home();
    const sources = [
      { name: "Claude Code", root: claude, depth: 1 },
      { name: "Codex", root: codex, depth: 3 },
    ];
    const month = collectMonth(sources, 30, NOW);
    expect([...month.sources]).toEqual([
      ["Claude Code", 1],
      ["Codex", 1],
    ]);
    expect(month.files).toBe(2);
    const claudeTurns = readRuns(sessionFixture()).runs.length;
    expect(month.turns).toBe(claudeTurns + 3);
    // Whichever agent ran them, the plants are in the order the work started.
    expect(month.pieces.map((piece) => piece.order)).toEqual(month.pieces.map((_, position) => position));
    expect(month.pieces.map((piece) => piece.at)).toEqual([...month.pieces.map((piece) => piece.at)].sort((a, b) => a - b));
    // The Claude Code fixture is dated January, the Codex one February.
    const codexStart = Date.parse("2026-02-01T00:00:00Z");
    expect(month.pieces.filter((piece) => piece.at >= codexStart).length).toBe(3);
    expect(month.pieces.slice(-3).every((piece) => piece.at >= codexStart)).toBe(true);
  });

  test("an agent that is not installed is skipped; none at all is said", () => {
    const { codex } = home();
    const missing = { name: "Claude Code", root: join(codex, "nowhere"), depth: 1 };
    expect([...collectMonth([missing, { name: "Codex", root: codex, depth: 3 }], 30, NOW).sources.keys()]).toEqual(["Codex"]);
    expectCode(() => collectMonth([missing], 30, NOW), "NO_SESSIONS");
  });
});
