// A piece to a URL fragment and back. A permalink carries the whole piece: the page
// redraws it from the fragment, which browsers never send to a server.
//
// The link names the season and the grammar as well as the signals. Without the season,
// every change to the renderer would silently redraw pieces people had already shared.
//
// Format "1", before compression: [season][grammar index][signals]
// Format "0" (links made before seasons existed): [signals], read as season 0, first grammar.
// Signals: [signals version][node count, varint] then per node
//   b0  depth (4 bits) | kind (3) | failed (1)
//   b1  tool class + 1, 0 = none (4 bits) | is-retry flag (1)
//   b2  dur      b3  start      b4  end      b5  tok + 1, 0 = none
//   then, for a retry, the distance back to the failed sibling as a varint
// The bytes are deflated and base64url-encoded, behind the one-character format.

import { deflateSync, inflateSync } from "fflate";
import { KINDS } from "./adapters/genai";
import { TOOL_CLASSES } from "./adapters/tool-class";
import { SpanartError } from "./errors";
import { MAX_NODES } from "./limits";
import { GRAMMARS, type Grammar } from "./render/season";
import { type RunSignals, SIGNALS_VERSION, type SignalNode, validateSignals } from "./signals";

const FORMAT = "1";
const LEGACY_FORMAT = "0";
const LEGACY_SEASON = 0;
const HEADER_BYTES = 2;
const MAX_SEASON = 255;
const BYTES_PER_NODE = 6;
const VARINT_MAX_BYTES = 2; // enough for any value below MAX_NODES (2^14)
/** Longest fragment accepted. Also bounds what inflate can be asked to expand. */
export const MAX_PERMALINK_CHARS = 4096;
const MAX_DECODED_BYTES = HEADER_BYTES + 1 + VARINT_MAX_BYTES + MAX_NODES * (BYTES_PER_NODE + VARINT_MAX_BYTES);

export interface PieceRef {
  signals: RunSignals;
  season: number;
  grammar: Grammar;
}

function pushVarint(out: number[], value: number): void {
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  out.push(rest);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function packSignals(out: number[], signals: RunSignals): void {
  out.push(signals.v);
  pushVarint(out, signals.nodes.length);
  signals.nodes.forEach((node, index) => {
    const toolClass = node.toolClass === null ? 0 : TOOL_CLASSES.indexOf(node.toolClass) + 1;
    out.push(
      node.depth | (KINDS.indexOf(node.kind) << 4) | (node.status === "error" ? 0x80 : 0),
      toolClass | (node.retryOf === null ? 0 : 0x10),
      node.dur,
      node.start,
      node.end,
      node.tok === null ? 0 : node.tok + 1,
    );
    if (node.retryOf !== null) pushVarint(out, index - node.retryOf);
  });
}

export function encodePiece(piece: PieceRef): string {
  if (!Number.isInteger(piece.season) || piece.season < 0 || piece.season > MAX_SEASON) {
    throw new SpanartError("UNKNOWN_SEASON", `season ${piece.season} does not fit a permalink`);
  }
  const out: number[] = [piece.season, GRAMMARS.indexOf(piece.grammar)];
  packSignals(out, piece.signals);
  const encoded = `${FORMAT}${toBase64Url(deflateSync(Uint8Array.from(out), { level: 9 }))}`;
  if (encoded.length > MAX_PERMALINK_CHARS) {
    throw new SpanartError("PERMALINK_TOO_LONG", `${encoded.length} characters, limit ${MAX_PERMALINK_CHARS}`);
  }
  return encoded;
}

class ByteReader {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}

  byte(): number {
    const value = this.bytes[this.at++];
    if (value === undefined) throw new SpanartError("PERMALINK_DECODE", "the link is cut short");
    return value;
  }

  varint(): number {
    let value = 0;
    for (let shift = 0; shift < 7 * VARINT_MAX_BYTES; shift += 7) {
      const next = this.byte();
      value |= (next & 0x7f) << shift;
      if ((next & 0x80) === 0) return value;
    }
    throw new SpanartError("PERMALINK_DECODE", "a number in the link is too long");
  }

  get done(): boolean {
    return this.at === this.bytes.length;
  }
}

function unpackSignals(reader: ByteReader): RunSignals {
  if (reader.byte() !== SIGNALS_VERSION) throw new SpanartError("PERMALINK_DECODE", "the link is for another signals version");
  const count = reader.varint();
  if (count < 1 || count > MAX_NODES) throw new SpanartError("PERMALINK_DECODE", "impossible node count");

  const nodes: SignalNode[] = [];
  for (let index = 0; index < count; index++) {
    const b0 = reader.byte();
    const b1 = reader.byte();
    const dur = reader.byte();
    const start = reader.byte();
    const end = reader.byte();
    const tok = reader.byte();
    const kind = KINDS[(b0 >> 4) & 0x7];
    const toolClass = (b1 & 0xf) === 0 ? null : TOOL_CLASSES[(b1 & 0xf) - 1];
    if (kind === undefined || toolClass === undefined) throw new SpanartError("PERMALINK_DECODE", "unknown kind or tool class");
    nodes.push({
      depth: b0 & 0xf,
      kind,
      toolClass,
      start,
      end,
      dur,
      tok: tok === 0 ? null : tok - 1,
      status: (b0 & 0x80) !== 0 ? "error" : "ok",
      retryOf: (b1 & 0x10) !== 0 ? index - reader.varint() : null,
    });
  }
  if (!reader.done) throw new SpanartError("PERMALINK_DECODE", "trailing bytes after the last node");
  // Everything decoded is untrusted: the same validation as any other signals applies.
  return validateSignals({ v: SIGNALS_VERSION, nodes });
}

/** Decodes the link only. Whether this build knows the season is the renderer's call. */
export function decodePiece(encoded: string): PieceRef {
  if (encoded.length > MAX_PERMALINK_CHARS) {
    throw new SpanartError("PERMALINK_TOO_LONG", `${encoded.length} characters, limit ${MAX_PERMALINK_CHARS}`);
  }
  const format = encoded.slice(0, 1);
  if (format !== FORMAT && format !== LEGACY_FORMAT) throw new SpanartError("PERMALINK_DECODE", "unknown permalink format");

  let bytes: Uint8Array;
  try {
    bytes = inflateSync(fromBase64Url(encoded.slice(1)));
  } catch {
    throw new SpanartError("PERMALINK_DECODE", "the link is damaged");
  }
  if (bytes.length > MAX_DECODED_BYTES) throw new SpanartError("PERMALINK_DECODE", "the link expands past any valid piece");

  const reader = new ByteReader(bytes);
  if (format === LEGACY_FORMAT) return { signals: unpackSignals(reader), season: LEGACY_SEASON, grammar: GRAMMARS[0] };
  const season = reader.byte();
  const grammar = GRAMMARS[reader.byte()];
  if (grammar === undefined) throw new SpanartError("PERMALINK_DECODE", "unknown grammar");
  return { signals: unpackSignals(reader), season, grammar };
}
