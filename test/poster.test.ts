import { describe, expect, test } from "bun:test";
import { showcaseSignals } from "../fixtures/showcase";
import { type ErrorCode, SpanartError } from "../src/errors";
import { MAX_POSTER_PLANTS, POSTER_HEIGHT, POSTER_WIDTH, PRINT_SCALE, composePoster } from "../src/poster";
import { seasonOf } from "../src/render";
import { drawText, textWidth } from "../src/render/pixel-font";
import { encodePng } from "../src/render/png";

const SEASON = 0;
const pieces = showcaseSignals();

function expectCode(run: () => unknown, code: ErrorCode): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SpanartError);
    expect((error as SpanartError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, but nothing was thrown`);
}

describe("poster", () => {
  test("is deterministic: the same pieces give the same sheet", () => {
    for (const garden of [[pieces[0]!], pieces.slice(0, 3), pieces]) {
      const first = composePoster({ season: SEASON, pieces: garden }, "month");
      const again = composePoster({ season: SEASON, pieces: garden }, "month");
      expect(again.digest).toBe(first.digest);
      expect(first.image.width).toBe(POSTER_WIDTH);
      expect(first.image.height).toBe(POSTER_HEIGHT);
      expect(first.image.pixels.length).toBe(POSTER_WIDTH * POSTER_HEIGHT);
      expect(Math.max(...first.image.pixels)).toBeLessThan(seasonOf(SEASON).palette.length);
      // Golden digest: an unintended change to a poster layout shows up here.
      expect(first.digest).toMatchSnapshot();
    }
  });

  test("one piece and many pieces are different sheets, and so are the two garden titles", () => {
    const single = composePoster({ season: SEASON, pieces: [pieces[0]!] }, "month");
    const month = composePoster({ season: SEASON, pieces }, "month");
    const session = composePoster({ season: SEASON, pieces }, "session");
    expect(single.plants).toBe(1);
    expect(month.plants).toBe(pieces.length);
    expect(new Set([single.digest, month.digest, session.digest]).size).toBe(3);
  });

  test("a large garden keeps its largest runs; an empty one is refused; an unknown season too", () => {
    const many = Array.from({ length: MAX_POSTER_PLANTS + 30 }, (_, i) => pieces[i % pieces.length]!);
    expect(composePoster({ season: SEASON, pieces: many }, "month").plants).toBe(MAX_POSTER_PLANTS);
    expectCode(() => composePoster({ season: SEASON, pieces: [] }, "month"), "GARDEN_SIZE");
    expectCode(() => composePoster({ season: 9, pieces }, "month"), "UNKNOWN_SEASON");
  });

  test("encodes at print definition within the size bound", () => {
    const png = encodePng(composePoster({ season: SEASON, pieces }, "month").image, PRINT_SCALE);
    const view = new DataView(png.buffer);
    expect(view.getUint32(16)).toBe(3600);
    expect(view.getUint32(20)).toBe(4800);
  });
});

describe("pixel font", () => {
  test("measures and draws, in capitals", () => {
    expect(textWidth("", 2)).toBe(0);
    expect(textWidth("AB", 1)).toBe(11);
    expect(textWidth("AB", 3)).toBe(33);
    const lower = new Uint8Array(20 * 10);
    const upper = new Uint8Array(20 * 10);
    drawText(lower, 20, 10, "ab", 1, 1, 1, 7);
    drawText(upper, 20, 10, "AB", 1, 1, 1, 7);
    expect(Buffer.from(lower).equals(Buffer.from(upper))).toBe(true);
    expect(lower.filter((value) => value === 7).length).toBeGreaterThan(20);
  });

  test("clips at the edges instead of writing out of bounds", () => {
    const pixels = new Uint8Array(8 * 8);
    drawText(pixels, 8, 8, "WWW", -3, -2, 2, 1);
    expect(pixels.length).toBe(64);
  });

  test("a character it was never given is a bug, not something to print blank", () => {
    expect(() => drawText(new Uint8Array(100), 10, 10, "é", 0, 0, 1, 1)).toThrow("assertion failed");
  });

  test("every title spanart can produce is drawable", async () => {
    const { describeTraits } = await import("../src/traits");
    for (const signals of pieces) {
      const title = describeTraits(signals).title;
      expect(() => drawText(new Uint8Array(600 * 20), 600, 20, title, 0, 0, 1, 1)).not.toThrow();
    }
  });
});

test("a poster ordered from just the pieces it shows is the same sheet as its preview", async () => {
  const { posterPieces } = await import("../src/poster");
  const many = Array.from({ length: MAX_POSTER_PLANTS + 30 }, (_, i) => pieces[(i * 3) % pieces.length]!);
  const preview = composePoster({ season: SEASON, pieces: many }, "month");
  const ordered = composePoster({ season: SEASON, pieces: posterPieces({ season: SEASON, pieces: many }) }, "month");
  expect(ordered.digest).toBe(preview.digest);
});
