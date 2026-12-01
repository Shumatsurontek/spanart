// Tool name to tool class. Shared by every adapter, so a tool lands in the same class
// whether the run came from OTLP or from a session log.

export const TOOL_CLASSES = ["delegate", "data", "search", "comms", "memory", "file", "code", "other"] as const;
export type ToolClass = (typeof TOOL_CLASSES)[number];

// First match wins, so the order is part of the mapping. Specific classes come before
// "code", whose keywords ("run", "exec") also appear in names like execute_query.
const KEYWORDS: ReadonlyArray<readonly [ToolClass, readonly string[]]> = [
  ["delegate", ["subagent", "delegate", "agent", "task", "handoff"]],
  ["data", ["sql", "query", "bigquery", "database", "metabase", "table", "dataset"]],
  ["search", ["search", "web", "fetch", "browse", "crawl", "lookup"]],
  ["comms", ["slack", "email", "gmail", "message", "notify", "calendar", "feedback"]],
  ["memory", ["memory", "remember", "recall", "knowledge", "skill"]],
  ["file", ["file", "read", "write", "edit", "glob", "grep", "artifact"]],
  ["code", ["code", "exec", "run", "python", "bash", "shell", "sandbox", "repl"]],
];

// Names the keywords get wrong: too short to match safely ("ls" is inside "tools" and
// "skills"), matching a keyword by accident (a todo list is not a file, stopping a
// background task is not delegating, typing into a running command is not writing a file),
// or matching none (a patch edits files, an image is one).
const EXACT: Record<string, ToolClass> = { ls: "file", todowrite: "other", taskstop: "other", write_stdin: "code", apply_patch: "file", view_image: "file" };

export function classifyTool(toolName: string | null): ToolClass {
  if (toolName === null) return "other";
  const name = toolName.toLowerCase();
  const exact = EXACT[name];
  if (exact !== undefined) return exact;
  for (const [toolClass, keywords] of KEYWORDS) {
    if (keywords.some((keyword) => name.includes(keyword))) return toolClass;
  }
  return "other";
}
