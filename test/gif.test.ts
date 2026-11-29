import { describe, expect, test } from "bun:test";
import { FIXTURES } from "../fixtures/generate";
import { readRuns } from "../src/input";
import { seasonOf, trace } from "../src/render";
import { MAX_GIF_FRAMES, encodeGif } from "../src/render/gif";
import { extractSignals } from "../src/signals";

// A decoder written independently of the encoder, straight from the GIF89a layout, so a
// mistake in the encoder cannot hide behind the same mistake here.
interface DecodedGif {
  width: number;
  height: number;
  frames: { delay: number }[];
  /** The canvas after the last frame, as palette indices. */
  final: Uint8Array;
  loops: boolean;
}

function decodeLzw(minCodeSize: number, data: number[], pixelCount: number): number[] {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let table: number[][] = [];
  const reset = () => {
    table = Array.from({ length: clearCode + 2 }, (_, i) => (i < clearCode ? [i] : []));
    codeSize = minCodeSize + 1;
  };
  reset();
  const out: number[] = [];
  let bits = 0;
  let bitCount = 0;
  let previous: number[] | null = null;
  for (const byte of data) {
    bits |= byte << bitCount;
    bitCount += 8;
    while (bitCount >= codeSize) {
      const code = bits & ((1 << codeSize) - 1);
      bits >>>= codeSize;
      bitCount -= codeSize;
      if (code === clearCode) {
        reset();
        previous = null;
        continue;
      }
      if (code === endCode) return out;
      let entry: number[];
      if (code < table.length) entry = table[code]!;
      else if (code === table.length && previous !== null) entry = [...previous, previous[0]!];
      else throw new Error(`invalid LZW code ${code}`);
      out.push(...entry);
      if (previous !== null && table.length < 4096) {
        table.push([...previous, entry[0]!]);
        if (table.length === 1 << codeSize && codeSize < 12) codeSize += 1;
      }
      previous = entry;
      if (out.length > pixelCount) throw new Error("LZW stream longer than the frame");
    }
  }
  throw new Error("LZW stream ended without an end code");
}

function decodeGif(bytes: Uint8Array): DecodedGif {
  let at = 0;
  const u8 = () => bytes[at++]!;
  const u16 = () => u8() | (u8() << 8);
  expect(new TextDecoder().decode(bytes.subarray(0, 6))).toBe("GIF89a");
  at = 6;
  const width = u16();
  const height = u16();
  const packed = u8();
  at += 2;
  expect(packed & 0x80).toBe(0x80);
  at += 3 * (1 << ((packed & 7) + 1));

  const canvas = new Uint8Array(width * height);
  const frames: { delay: number }[] = [];
  let delay = 0;
  let loops = false;
  for (;;) {
    const marker = u8();
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = u8();
      if (label === 0xf9) {
        expect(u8()).toBe(4);
        at += 1;
        delay = u16();
        at += 2;
      } else {
        if (label === 0xff) loops = true;
        for (let size = u8(); size !== 0; size = u8()) at += size;
      }
      continue;
    }
    expect(marker).toBe(0x2c);
    const x = u16();
    const y = u16();
    const w = u16();
    const h = u16();
    expect(u8()).toBe(0);
    const minCodeSize = u8();
    const data: number[] = [];
    for (let size = u8(); size !== 0; size = u8()) for (let i = 0; i < size; i++) data.push(u8());
    const pixels = decodeLzw(minCodeSize, data, w * h);
    expect(pixels.length).toBe(w * h);
    expect(x + w).toBeLessThanOrEqual(width);
    expect(y + h).toBeLessThanOrEqual(height);
    for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) canvas[(y + row) * width + x + col] = pixels[row * w + col]!;
    frames.push({ delay });
  }
  expect(at).toBe(bytes.length);
  return { width, height, frames, final: canvas, loops };
}

const SEASON = 0;
const signalsOf = (name: string) => extractSignals(readRuns(FIXTURES[name]!()).runs[0]!.spans);
const options = (scale: number) => ({ grid: seasonOf(SEASON).grid, palette: seasonOf(SEASON).palette, scale, frameDelay: 6, holdDelay: 300 });

describe("animated gif", () => {
  for (const [name, grammar] of [["nominal", "growth"], ["wide", "growth"], ["deep", "quilt"]] as const) {
    test(`${grammar} / ${name}: decodes, and its last frame is the piece`, () => {
      const drawn = trace(signalsOf(name), grammar, SEASON);
      const scale = 3;
      const gif = decodeGif(encodeGif(drawn, options(scale)));
      const grid = seasonOf(SEASON).grid;
      expect(gif.width).toBe(grid * scale);
      expect(gif.loops).toBe(true);
      expect(gif.frames.length).toBe(Math.min(MAX_GIF_FRAMES, drawn.ops.length - drawn.revealFrom + 1));
      expect(gif.frames.at(-1)!.delay).toBe(300);
      expect(gif.frames[0]!.delay).toBe(6);

      const expected = new Uint8Array(gif.width * gif.height);
      for (let y = 0; y < gif.height; y++) {
        for (let x = 0; x < gif.width; x++) expected[y * gif.width + x] = drawn.pixels[Math.floor(y / scale) * grid + Math.floor(x / scale)]!;
      }
      expect(Buffer.from(gif.final).equals(Buffer.from(expected))).toBe(true);
    });
  }

  test("a large frame fills the code table and resets it correctly", () => {
    // Scale 16 makes a 1024 px first frame: far more than 4096 codes of varied data.
    const drawn = trace(signalsOf("wide"), "growth", SEASON);
    const gif = decodeGif(encodeGif(drawn, options(16)));
    expect(gif.width).toBe(1024);
    expect(gif.final[0]).toBe(drawn.pixels[0]!);
    expect(gif.final[gif.final.length - 1]).toBe(drawn.pixels[drawn.pixels.length - 1]!);
  });
});
