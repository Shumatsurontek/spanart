import { zlibSync } from "fflate";
import { assert } from "../errors";
import type { Rgb } from "./season";

// The PNG is a presentation of the piece. Its bytes depend on the deflate library, so the
// identity of a piece is pixelsDigest (the index buffer), never a hash of this file.
// That is also why this encoder lives outside the seasons.

const MAX_SCALE = 64;
/** Widest or tallest image written, after scaling. */
const MAX_SIDE = 8192;

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export interface IndexedImage {
  /** Palette indices, row-major. */
  pixels: Uint8Array;
  width: number;
  height: number;
  palette: readonly Rgb[];
}

/** Indexed-colour PNG, each pixel repeated scale x scale (nearest neighbour). */
export function encodePng(image: IndexedImage, scale: number): Uint8Array {
  const { pixels, width, height, palette } = image;
  assert(pixels.length === width * height, "pixel buffer covers the image");
  assert(palette.length > 0 && palette.length <= 256, "an indexed PNG holds 1 to 256 colours");
  assert(Number.isInteger(scale) && scale >= 1 && scale <= MAX_SCALE, "scale is an integer in 1..64");
  const outWidth = width * scale;
  const outHeight = height * scale;
  assert(outWidth <= MAX_SIDE && outHeight <= MAX_SIDE, "scaled image fits the size bound");

  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, outWidth);
  headerView.setUint32(4, outHeight);
  header[8] = 8; // bit depth
  header[9] = 3; // indexed colour

  const raw = new Uint8Array(outHeight * (outWidth + 1));
  for (let y = 0; y < outHeight; y++) {
    const rowStart = y * (outWidth + 1); // byte 0 of each row is the filter type, 0 = none
    const sourceRow = Math.floor(y / scale) * width;
    for (let x = 0; x < outWidth; x++) raw[rowStart + 1 + x] = pixels[sourceRow + Math.floor(x / scale)]!;
  }

  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk("IHDR", header),
    chunk("PLTE", Uint8Array.from(palette.flat())),
    chunk("IDAT", zlibSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
