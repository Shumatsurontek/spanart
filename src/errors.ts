export type ErrorCode =
  | "OTLP_PARSE"
  | "TOO_MANY_FILE_SPANS"
  | "TRACE_NOT_FOUND"
  | "TOO_MANY_SPANS"
  | "DUPLICATE_SPAN"
  | "INCOMPLETE_TRACE"
  | "MULTIPLE_ROOTS"
  | "TOO_DEEP_RAW"
  | "EMPTY_RUN"
  | "TOO_MANY_NODES"
  | "TOO_DEEP"
  | "INVALID_SIGNALS"
  | "UNKNOWN_GRAMMAR"
  | "UNKNOWN_SEASON"
  | "SESSION_PARSE"
  | "TOO_MANY_SESSION_LINES"
  | "TOO_MANY_TURNS"
  | "PERMALINK_DECODE"
  | "PERMALINK_TOO_LONG"
  | "GARDEN_SIZE"
  | "TOO_MANY_SESSION_FILES"
  | "NO_SESSIONS"
  | "KEEP_FULL"
  | "INVALID_PROFILE"
  | "UNKNOWN_FORMAT";

/** An operating error with a stable code, so callers branch on the code and not on the text. */
export class SpanartError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "SpanartError";
  }
}

/** Programmer-error check: a failure here is a bug in this code, not bad input. */
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}
