// Every bound is named and enforced by an error, never by silent truncation:
// a truncated run would still hash and render, and nobody could tell it was cut.

/** Spans accepted from one input file, across all traces. */
export const MAX_FILE_SPANS = 100_000;
/** Raw spans accepted for one trace before reduction. */
export const MAX_SPANS_RAW = 5_000;
/** Raw nesting accepted before reduction. Also bounds recursion depth. */
export const MAX_DEPTH_RAW = 256;
/** Nodes kept in the signals after prune and fold. */
export const MAX_NODES = 512;
/** Deepest node kept in the signals (root is depth 0). */
export const MAX_DEPTH = 12;

/** Time is quantized to this many buckets across the root span. */
export const TIME_BUCKETS = 64;
/** Duration bucket is floor(log2(ms)), capped here (2^23 ms is about 2.3 hours). */
export const MAX_DUR_BUCKET = 23;
/** Token bucket is floor(log2(tokens)), capped here (2^23 is about 8M tokens). */
export const MAX_TOK_BUCKET = 23;

/** Side of the square pixel grid. */
export const GRID = 64;
