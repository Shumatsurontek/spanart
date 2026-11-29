import type { RawSpan } from "../otlp";
import { TOOL_CLASSES, type ToolClass, classifyTool } from "./tool-class";

export { TOOL_CLASSES, type ToolClass, classifyTool };

/** Bumped whenever a mapping below changes: the same trace would then yield other signals. */
export const ADAPTER_ID = "genai/1";

export const KINDS = ["agent", "model", "tool", "retrieval", "chain", "other"] as const;
export type Kind = (typeof KINDS)[number];

export interface Classified {
  kind: Kind;
  toolClass: ToolClass | null;
  tokens: number | null;
}

// The protocol owns its enum. OTel GenAI conventions are still "Development" and have been
// renamed before, so their names stop here and never reach the signals.
const OPERATION_KIND: Record<string, Kind> = {
  chat: "model",
  text_completion: "model",
  generate_content: "model",
  execute_tool: "tool",
  invoke_agent: "agent",
  create_agent: "agent",
  embeddings: "retrieval",
  retrieval: "retrieval",
};

// LangSmith's exporter sets gen_ai.operation.name to its own run type when it has no
// OTel equivalent ("chain"), and always sets langsmith.span.kind.
const LANGSMITH_KIND: Record<string, Kind> = {
  llm: "model",
  tool: "tool",
  retriever: "retrieval",
  embedding: "retrieval",
  chain: "chain",
};

function attrString(span: RawSpan, key: keyof RawSpan["attrs"]): string | null {
  const value = span.attrs[key];
  return typeof value === "string" ? value : null;
}

function attrCount(span: RawSpan, key: keyof RawSpan["attrs"]): number | null {
  const value = span.attrs[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export function classify(span: RawSpan): Classified {
  const operation = attrString(span, "gen_ai.operation.name");
  const langsmithKind = attrString(span, "langsmith.span.kind");
  const kind: Kind =
    (operation !== null ? OPERATION_KIND[operation] : undefined) ??
    (langsmithKind !== null ? LANGSMITH_KIND[langsmithKind] : undefined) ??
    "other";

  const input = attrCount(span, "gen_ai.usage.input_tokens");
  const output = attrCount(span, "gen_ai.usage.output_tokens");
  return {
    kind,
    toolClass: kind === "tool" ? classifyTool(attrString(span, "gen_ai.tool.name")) : null,
    tokens: kind === "model" && input !== null && output !== null ? input + output : null,
  };
}
