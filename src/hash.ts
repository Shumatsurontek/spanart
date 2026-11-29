import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

// One synchronous sha256 for Bun and the browser. WebCrypto is async, which would make
// every digest, and so the whole render path, async for no benefit.

export function sha256Bare(input: Uint8Array | string): string {
  return bytesToHex(sha256(typeof input === "string" ? utf8ToBytes(input) : input));
}

/** 0x-prefixed, the form used in manifests. */
export function sha256Hex(input: Uint8Array | string): string {
  return `0x${sha256Bare(input)}`;
}
