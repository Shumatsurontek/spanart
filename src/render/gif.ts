// Animated GIF of a piece being drawn. Presentation only, like the PNG: it lives outside
// the seasons and nothing hashes it.
//
// Each frame stores just the rectangle that changed since the previous one, so a 512 px
// animation of a 64 px piece stays small.

import { assert } from "../errors";
import { type Rgb, type Trace, replayOps } from "./season";

/** Frames in one animation, backdrop included. */
export const MAX_GIF_FRAMES = 48;
const MAX_GIF_SCALE = 16;
const MAX_LZW_CODE = 4096;
const SUB_BLOCK_BYTES = 255;

export interface GifOptions {
  /** Side of the square grid the trace was drawn on. */
  grid: number;
  palette: readonly Rgb[];
  /** Each grid pixel becomes scale x scale. */
  scale: number;
  /** Hundredths of a second between frames while the piece is being drawn. */
  frameDelay: number;
  /** Hundredths of a second the finished piece stays before the loop restarts. */
  holdDelay: number;
}

/** GIF's variable-width LZW, over palette indices. */
function lzw(minCodeSize: number, indices: Uint8Array): number[] {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  const out: number[] = [];
  let codeSize = minCodeSize + 1;
  let nextCode = endCode + 1;
  let table = new Map<number, number>(); // (prefix code << 8 | next index) -> code
  let bits = 0;
  let bitCount = 0;
  const emit = (code: number): void => {
    bits |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      out.push(bits & 0xff);
      bits >>>= 8;
      bitCount -= 8;
    }
  };

  emit(clearCode);
  let prefix = indices[0]!;
  for (let i = 1; i < indices.length; i++) {
    const index = indices[i]!;
    const key = (prefix << 8) | index;
    const known = table.get(key);
    if (known !== undefined) {
      prefix = known;
      continue;
    }
    emit(prefix);
    if (nextCode === MAX_LZW_CODE) {
      // The table is full: tell the decoder to start over.
      emit(clearCode);
      table = new Map();
      codeSize = minCodeSize + 1;
      nextCode = endCode + 1;
    } else {
      // The decoder widens its codes when the one about to be assigned no longer fits.
      if (nextCode >= 1 << codeSize) codeSize += 1;
      table.set(key, nextCode++);
    }
    prefix = index;
  }
  emit(prefix);
  emit(endCode);
  if (bitCount > 0) out.push(bits & 0xff);
  return out;
}

function pushU16(out: number[], value: number): void {
  out.push(value & 0xff, (value >> 8) & 0xff);
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Smallest rectangle holding every pixel that differs, or null when nothing changed. */
function changedRect(before: Uint8Array, after: Uint8Array, grid: number): Rect | null {
  let minX = grid;
  let minY = grid;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0; i < after.length; i++) {
    if (before[i] === after[i]) continue;
    const x = i % grid;
    const y = (i - x) / grid;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function pushFrame(out: number[], pixels: Uint8Array, rect: Rect, options: GifOptions, delay: number, minCodeSize: number): void {
  const { grid, scale } = options;
  out.push(0x21, 0xf9, 0x04, 0x04); // graphic control: leave this frame in place for the next
  pushU16(out, delay);
  out.push(0x00, 0x00);

  out.push(0x2c);
  pushU16(out, rect.x * scale);
  pushU16(out, rect.y * scale);
  pushU16(out, rect.width * scale);
  pushU16(out, rect.height * scale);
  out.push(0x00);

  const scaled = new Uint8Array(rect.width * scale * rect.height * scale);
  let at = 0;
  for (let y = 0; y < rect.height * scale; y++) {
    const sourceRow = (rect.y + Math.floor(y / scale)) * grid + rect.x;
    for (let x = 0; x < rect.width * scale; x++) scaled[at++] = pixels[sourceRow + Math.floor(x / scale)]!;
  }
  const data = lzw(minCodeSize, scaled);
  out.push(minCodeSize);
  for (let start = 0; start < data.length; start += SUB_BLOCK_BYTES) {
    const block = data.slice(start, start + SUB_BLOCK_BYTES);
    out.push(block.length, ...block);
  }
  out.push(0x00);
}

/** A looping GIF: the backdrop, then the piece drawn in order, then a hold on the finished piece. */
export function encodeGif(trace: Trace, options: GifOptions): Uint8Array {
  const { grid, palette, scale } = options;
  assert(trace.pixels.length === grid * grid, "the trace covers the grid");
  assert(Number.isInteger(scale) && scale >= 1 && scale <= MAX_GIF_SCALE, "scale is an integer in 1..16");
  assert(palette.length >= 2 && palette.length <= 256, "a GIF palette holds 2 to 256 colours");
  assert(grid * scale <= 0xffff, "the image fits GIF's 16-bit size");

  // Palette size is a power of two in GIF; unused entries are padded with black.
  const tableBits = Math.max(1, Math.ceil(Math.log2(palette.length)));
  const minCodeSize = Math.max(2, tableBits);
  const out: number[] = [];
  out.push(...new TextEncoder().encode("GIF89a"));
  pushU16(out, grid * scale);
  pushU16(out, grid * scale);
  out.push(0x80 | ((tableBits - 1) << 4) | (tableBits - 1), 0x00, 0x00);
  for (let i = 0; i < 1 << tableBits; i++) out.push(...(palette[i] ?? [0, 0, 0]));
  out.push(0x21, 0xff, 0x0b, ...new TextEncoder().encode("NETSCAPE2.0"), 0x03, 0x01, 0x00, 0x00, 0x00); // loop forever

  const state = new Uint8Array(grid * grid);
  replayOps(state, trace.ops, 0, trace.revealFrom);
  const whole: Rect = { x: 0, y: 0, width: grid, height: grid };
  const animated = trace.ops.length - trace.revealFrom;
  const steps = Math.min(MAX_GIF_FRAMES - 1, animated);
  // With nothing to animate, the single frame is the piece itself and takes the hold.
  pushFrame(out, state, whole, options, steps === 0 ? options.holdDelay : options.frameDelay, minCodeSize);

  for (let step = 1; step <= steps; step++) {
    const before = state.slice();
    const from = trace.revealFrom + Math.floor(((step - 1) * animated) / steps);
    const to = trace.revealFrom + Math.floor((step * animated) / steps);
    replayOps(state, trace.ops, from, to);
    const last = step === steps;
    // A step that changed nothing still needs a frame to carry its delay; one pixel is enough.
    const rect = changedRect(before, state, grid) ?? { x: 0, y: 0, width: 1, height: 1 };
    pushFrame(out, state, rect, options, last ? options.holdDelay : options.frameDelay, minCodeSize);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}
