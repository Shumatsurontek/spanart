// Runs only with COLLECTOR_TEST=1 and the Collector up:
//   docker compose -f collector/docker-compose.yml up -d
//   COLLECTOR_TEST=1 bun test test/collector.integration.test.ts
// This is the test that guards the privacy boundary; rerun it on every Collector bump.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CANARY, TraceBuilder, toJsonl } from "../fixtures/generate";
import { signalsDigest } from "../src/canonical";
import { groupByTrace, parseOtlpJsonl } from "../src/otlp";
import { extractSignals } from "../src/signals";

const ENDPOINT = process.env.COLLECTOR_ENDPOINT ?? "http://127.0.0.1:4318/v1/traces";
const OUTPUT = join(import.meta.dir, "..", "data", "traces.jsonl");
const POLL_ATTEMPTS = 20;
const POLL_INTERVAL_MS = 500;
const POST_TIMEOUT_MS = 5_000;

test.skipIf(process.env.COLLECTOR_TEST !== "1")("the Collector strips content and leaves the signals intact", async () => {
  // A fresh trace id per run, so an earlier run's output cannot satisfy the assertions.
  const traceNo = 0x100000 + (Date.now() % 0xefffff);
  const leaking = toJsonl(
    new TraceBuilder(traceNo, true).build([
      { type: "model", ms: 1200, tokens: 5_000 },
      { type: "tool", name: "run_code", ms: 300, fail: "retried" },
      { type: "tool", name: "web_search", ms: 300, fail: "raised" },
      { type: "model", ms: 900, tokens: 6_000 },
    ]),
    true,
  );
  expect(leaking).toContain(CANARY);
  const expected = extractSignals(parseOtlpJsonl(leaking));

  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: leaking,
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
  expect(response.status).toBe(200);

  const traceId = `a${traceNo.toString(16)}`.padEnd(32, "0");
  let filtered: string | null = null;
  for (let attempt = 0; attempt < POLL_ATTEMPTS && filtered === null; attempt++) {
    await Bun.sleep(POLL_INTERVAL_MS);
    const text = readFileSync(OUTPUT, "utf8");
    if (text.includes(traceId)) filtered = text;
  }
  expect(filtered).not.toBeNull();

  expect(filtered).not.toContain(CANARY);
  const spans = groupByTrace(parseOtlpJsonl(filtered!)).get(traceId)!;
  // The allowlist keeps everything the adapter needs: same signals with or without it.
  expect(signalsDigest(extractSignals(spans))).toBe(signalsDigest(expected));
});
