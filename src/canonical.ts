import canonicalize from "canonicalize";
import { assert } from "./errors";
import { sha256Hex } from "./hash";
import type { RunSignals } from "./signals";

export { sha256Hex };

/** RFC 8785 (JCS) bytes of the signals: the exact input of the digest. */
export function canonicalSignals(signals: RunSignals): string {
  const canonical = canonicalize(signals);
  assert(typeof canonical === "string", "signals are plain JSON");
  return canonical;
}

export function signalsDigest(signals: RunSignals): string {
  return sha256Hex(canonicalSignals(signals));
}
