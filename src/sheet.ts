// A sheet of indexed pixels to compose on, with no canvas: the same code draws a poster or
// a card in the browser, in the command and on a server, and gives the same pixels in each.

import { sha256Hex } from "./hash";
import { drawText, textWidth } from "./render/pixel-font";
import type { IndexedImage } from "./render/png";
import type { Rgb } from "./render/season";

export class Sheet {
  readonly pixels: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
    paper: number,
  ) {
    this.pixels = new Uint8Array(width * height).fill(paper);
  }

  text(text: string, x: number, y: number, scale: number, color: number): void {
    drawText(this.pixels, this.width, this.height, text, x, y, scale, color);
  }

  textRight(text: string, right: number, y: number, scale: number, color: number): void {
    this.text(text, right - textWidth(text, scale), y, scale, color);
  }

  /** A square piece, each of its pixels drawn scale x scale, top-left at (x, y). */
  plant(piece: Uint8Array, grid: number, x: number, y: number, scale: number): void {
    for (let row = 0; row < grid * scale; row++) {
      const source = Math.floor(row / scale) * grid;
      const target = (y + row) * this.width + x;
      for (let col = 0; col < grid * scale; col++) this.pixels[target + col] = piece[source + Math.floor(col / scale)]!;
    }
  }

  image(palette: readonly Rgb[]): IndexedImage {
    return { pixels: this.pixels, width: this.width, height: this.height, palette };
  }

  /** sha256 over the size and the pixels: the same sheet has the same digest anywhere. */
  digest(): string {
    const header = new Uint8Array([this.width >> 8, this.width & 0xff, this.height >> 8, this.height & 0xff]);
    const hashed = new Uint8Array(header.length + this.pixels.length);
    hashed.set(header);
    hashed.set(this.pixels, header.length);
    return sha256Hex(hashed);
  }
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The largest pieces, back in the order they were given. */
export function largestInOrder<Piece extends { nodes: readonly unknown[] }>(pieces: readonly Piece[], count: number): Piece[] {
  return pieces
    .map((signals, position) => ({ signals, position }))
    .sort((a, b) => b.signals.nodes.length - a.signals.nodes.length)
    .slice(0, count)
    .sort((a, b) => a.position - b.position)
    .map((entry) => entry.signals);
}
