// Exact readings of formats we hold a real sample of. A profile fixes where each field is,
// so nothing is recognised by resemblance: the same file always reads the same way. A
// profile is only added from a real export, never from a tool's documentation.

import { type FieldMap, GENERIC_ADAPTER_ID, type Json, type JsonRecord, type ReadReport, readGeneric, readRecords } from "./generic";
import type { RawSpan } from "../otlp";

interface Profile {
  name: string;
  /** The records, when the document is in this format; null otherwise. */
  records(document: Json): JsonRecord[] | null;
  fields: FieldMap;
}

function isRecord(value: Json | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A trace exported from LangSmith: { trace_id, runs: [{ inputs, outputs, error, metadata,
 * langsmith: { run_id, parent_run_ids, dotted_order, name, run_type, ... } }] }.
 * It carries start times (inside dotted_order) but no end times.
 */
const LANGSMITH_EXPORT: Profile = {
  name: "LangSmith trace export",
  records(document) {
    if (!isRecord(document) || !Array.isArray(document.runs)) return null;
    const runs = document.runs.filter(isRecord);
    const first = runs[0];
    if (runs.length !== document.runs.length || first === undefined || !isRecord(first.langsmith) || typeof first.langsmith.run_id !== "string") return null;
    return runs;
  },
  fields: {
    id: "langsmith.run_id",
    // The list runs from the root down: the direct parent is the last one.
    parent: "langsmith.parent_run_ids",
    parentIn: "last",
    trace: "langsmith.trace_id",
    start: "langsmith.dotted_order",
    end: null,
    durationMs: null,
    kind: "langsmith.run_type",
    name: "langsmith.name",
    inputTokens: ["metadata.usage_metadata.input_tokens", "outputs.usage_metadata.input_tokens"],
    outputTokens: ["metadata.usage_metadata.output_tokens", "outputs.usage_metadata.output_tokens"],
    errorValue: ["error"],
    // A tool's result message says "error" when the tool failed and the agent carried on.
    errorStatus: ["outputs.status", "outputs.output.status"],
  },
};

const PROFILES: readonly Profile[] = [LANGSMITH_EXPORT];

export interface JsonRead {
  adapter: string;
  spans: RawSpan[];
  report: ReadReport;
}

/** Read a JSON document: by its profile when it has one, otherwise by recognising its fields. */
export function readJsonDocument(document: Json): JsonRead {
  for (const profile of PROFILES) {
    const records = profile.records(document);
    if (records === null) continue;
    const slug = profile.name.toLowerCase().replaceAll(" ", "-");
    return { adapter: `${GENERIC_ADAPTER_ID}:${slug}`, ...readRecords(records, profile.fields, profile.name) };
  }
  return { adapter: GENERIC_ADAPTER_ID, ...readGeneric(document) };
}
