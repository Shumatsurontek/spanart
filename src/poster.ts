// The printed poster. A pure function from pieces to an indexed image, with no canvas, so
// the browser preview and the file sent to the printer are the same pixels: what was
// ordered is what is printed, and the order server can redraw it from signals alone.
//
// Nothing on a poster is free text. Titles and figures are computed from the signals, the
// rest are fixed words, so nothing arbitrary can be printed under the spanart name.

import type { GardenRef } from "./codec";
import { SpanartError } from "./errors";
import { sha256Hex } from "./hash";
import { render, seasonOf } from "./render";
import { drawText, textHeight, textWidth } from "./render/pixel-font";
import type { IndexedImage } from "./render/png";
import type { RunSignals } from "./signals";
import { type Traits, describeTraits } from "./traits";

/** The poster in art pixels, 3:4. */
export const POSTER_WIDTH = 600;
export const POSTER_HEIGHT = 800;
/**
 * Art pixel to print pixel: 3600 x 4800, exactly the file the printer's 30 x 40 cm
 * (12 x 16 in) products expect at 300 dpi, so nothing is resampled on its side.
 */
export const PRINT_SCALE = 6;
/** Plants on one poster. A larger garden keeps its largest runs. */
export const MAX_POSTER_PLANTS = 64;

/** What the garden is a garden of. A closed list: it only picks the title. */
export const POSTER_KINDS = ["month", "session"] as const;
export type PosterKind = (typeof POSTER_KINDS)[number];
const GARDEN_TITLE: Record<PosterKind, string> = { month: "A MONTH, GROWN", session: "A SESSION, GROWN" };

const MARGIN = 36;
/** Leaves exactly the plant's width between the two margins. */
const SINGLE_MARGIN = 44;
const SINGLE_PLANT_SCALE = 8;
const TITLE_SCALES = [4, 3, 2] as const;
const GARDEN_TITLE_SCALE = 5;
const SMALL = 2;
const LINE_GAP = 10;
const TOP_SPECIES = 3;
/** Clear space kept above the footer line. */
const FOOTER_GAP = 22;
/** Garden grids, densest last: columns, plant scale, gap between plants. */
const GRIDS = [
  { capacity: 4, columns: 2, scale: 4, gap: 16 },
  { capacity: 16, columns: 4, scale: 2, gap: 5 },
  { capacity: MAX_POSTER_PLANTS, columns: 8, scale: 1, gap: 2 },
] as const;

export interface Poster {
  image: IndexedImage;
  /** sha256 over the size and the pixels: the same poster has the same digest anywhere. */
  digest: string;
  /** Plants actually drawn, at most MAX_POSTER_PLANTS. */
  plants: number;
}

class Sheet {
  readonly pixels: Uint8Array;
  constructor(paper: number) {
    this.pixels = new Uint8Array(POSTER_WIDTH * POSTER_HEIGHT).fill(paper);
  }

  text(text: string, x: number, y: number, scale: number, color: number): void {
    drawText(this.pixels, POSTER_WIDTH, POSTER_HEIGHT, text, x, y, scale, color);
  }

  textRight(text: string, right: number, y: number, scale: number, color: number): void {
    this.text(text, right - textWidth(text, scale), y, scale, color);
  }

  /** A square piece, each of its pixels drawn scale x scale, top-left at (x, y). */
  plant(piece: Uint8Array, grid: number, x: number, y: number, scale: number): void {
    for (let row = 0; row < grid * scale; row++) {
      const source = Math.floor(row / scale) * grid;
      const target = (y + row) * POSTER_WIDTH + x;
      for (let col = 0; col < grid * scale; col++) this.pixels[target + col] = piece[source + Math.floor(col / scale)]!;
    }
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function largestInOrder(pieces: RunSignals[], count: number): RunSignals[] {
  return pieces
    .map((signals, position) => ({ signals, position }))
    .sort((a, b) => b.signals.nodes.length - a.signals.nodes.length)
    .slice(0, count)
    .sort((a, b) => a.position - b.position)
    .map((entry) => entry.signals);
}

/** The pieces a poster of this garden shows: all of them, or the largest, in order. */
export function posterPieces(garden: GardenRef): RunSignals[] {
  return largestInOrder(garden.pieces, MAX_POSTER_PLANTS);
}

/** One piece (the plant alone, with its title) or many (a garden with its totals). */
export function composePoster(garden: GardenRef, kind: PosterKind): Poster {
  if (garden.pieces.length === 0) throw new SpanartError("GARDEN_SIZE", "a poster needs at least one piece");
  const season = seasonOf(garden.season);
  const { paper, text, accent, quiet } = season.ink;
  const sheet = new Sheet(paper);
  const pieces = largestInOrder(garden.pieces, MAX_POSTER_PLANTS);
  const traits: Traits[] = pieces.map(describeTraits);

  if (pieces.length === 1) {
    const [only] = traits;
    const side = season.grid * SINGLE_PLANT_SCALE;
    sheet.plant(render(pieces[0]!, "growth", season.id), season.grid, SINGLE_MARGIN, SINGLE_MARGIN, SINGLE_PLANT_SCALE);
    const titleScale = TITLE_SCALES.find((scale) => textWidth(only!.title, scale) <= side) ?? SMALL;
    let y = SINGLE_MARGIN + side + 28;
    sheet.text(only!.title, SINGLE_MARGIN, y, titleScale, text);
    y += textHeight(titleScale) + 18;
    sheet.text(`${plural(only!.steps, "STEP", "STEPS")} · ${plural(only!.scars, "SCAR", "SCARS")} · ${only!.regrowth} REGROWN`, SINGLE_MARGIN, y, SMALL, quiet);
    y += textHeight(SMALL) + LINE_GAP;
    sheet.text(`${only!.canopy} CANOPY · ${plural(only!.branches, "BRANCH", "BRANCHES")}`, SINGLE_MARGIN, y, SMALL, quiet);
  } else {
    const steps = traits.reduce((sum, piece) => sum + piece.steps, 0);
    const scars = traits.reduce((sum, piece) => sum + piece.scars, 0);
    const species = new Map<string, number>();
    for (const piece of traits) species.set(piece.species, (species.get(piece.species) ?? 0) + 1);
    const top = [...species].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, TOP_SPECIES);

    let y = MARGIN + 8;
    sheet.text(GARDEN_TITLE[kind], MARGIN, y, GARDEN_TITLE_SCALE, text);
    y += textHeight(GARDEN_TITLE_SCALE) + 16;
    // Three short lines rather than one long one: figures grow, the sheet does not.
    // The figures describe what is on the sheet, so a poster ordered from only the pieces
    // it shows is the same sheet as the preview composed from the whole garden.
    sheet.text(plural(pieces.length, "TURN", "TURNS"), MARGIN, y, SMALL, quiet);
    y += textHeight(SMALL) + LINE_GAP;
    sheet.text(`${plural(steps, "STEP", "STEPS")} · ${plural(scars, "SCAR", "SCARS")}`, MARGIN, y, SMALL, quiet);
    y += textHeight(SMALL) + LINE_GAP;
    sheet.text(top.map(([name, count]) => `${name} ×${count}`).join("  "), MARGIN, y, SMALL, accent);
    y += textHeight(SMALL) + 22;

    const grid = GRIDS.find((candidate) => pieces.length <= candidate.capacity)!;
    const cell = season.grid * grid.scale;
    const gridWidth = grid.columns * cell + (grid.columns - 1) * grid.gap;
    const left = Math.floor((POSTER_WIDTH - gridWidth) / 2);
    // A garden that does not fill its grid sits in the middle of the sheet, not at the top
    // above an empty third.
    const rows = Math.ceil(pieces.length / grid.columns);
    const gridHeight = rows * cell + (rows - 1) * grid.gap;
    const floor = POSTER_HEIGHT - MARGIN - textHeight(SMALL) - FOOTER_GAP;
    y += Math.max(0, Math.floor((floor - y - gridHeight) / 2));
    pieces.forEach((signals, index) => {
      const x = left + (index % grid.columns) * (cell + grid.gap);
      const top = y + Math.floor(index / grid.columns) * (cell + grid.gap);
      sheet.plant(render(signals, "growth", season.id), season.grid, x, top, grid.scale);
    });
  }

  const footerY = POSTER_HEIGHT - MARGIN - textHeight(SMALL);
  sheet.text("SPANART", MARGIN, footerY, SMALL, accent);
  sheet.textRight(`SEASON ${season.id} · ${season.name}`, POSTER_WIDTH - MARGIN, footerY, SMALL, quiet);

  const header = new Uint8Array([POSTER_WIDTH >> 8, POSTER_WIDTH & 0xff, POSTER_HEIGHT >> 8, POSTER_HEIGHT & 0xff]);
  const hashed = new Uint8Array(header.length + sheet.pixels.length);
  hashed.set(header);
  hashed.set(sheet.pixels, header.length);
  return {
    image: { pixels: sheet.pixels, width: POSTER_WIDTH, height: POSTER_HEIGHT, palette: season.palette },
    digest: sha256Hex(hashed),
    plants: pieces.length,
  };
}
