// The recap card: a stretch of agent work as one landscape image to post. Composed like
// the poster, as indexed pixels with no canvas, so the command and the page draw the same
// card. Nothing on it is free text: figures come from the signals, the rest are fixed words
// and names from closed lists.

import type { GardenRef } from "./codec";
import { SpanartError } from "./errors";
import { render, seasonOf } from "./render";
import { textHeight } from "./render/pixel-font";
import type { IndexedImage } from "./render/png";
import { Sheet } from "./sheet";
import type { RunSignals } from "./signals";
import { type Traits, describeTraits } from "./traits";

/** The card in art pixels, 16:9. Drawn three times larger: 1440 x 810. */
export const RECAP_WIDTH = 480;
export const RECAP_HEIGHT = 270;
export const RECAP_SCALE = 3;
/** Plants on a card: three rows of seven. A larger garden shows a pick of its runs. */
export const MAX_RECAP_PLANTS = 21;
/** Longest stretch a card can claim. */
export const MAX_RECAP_DAYS = 366;

/** The agents whose work a card can name. A closed list: it is printed as written here. */
export const RECAP_AGENTS = ["CLAUDE CODE", "CODEX"] as const;
export type RecapAgent = (typeof RECAP_AGENTS)[number];

const MARGIN = 10;
const TITLE_SCALE = 2;
const SMALL = 1;
const LINE_GAP = 3;
const TOP_SPECIES = 3;
const GRID_TOP = 38;
/** Up to this many plants are drawn twice as large, in one row. */
const FEW_PLANTS = 3;
const GRIDS = [
  { capacity: FEW_PLANTS, columns: FEW_PLANTS, scale: 2, gap: 10 },
  { capacity: MAX_RECAP_PLANTS, columns: 7, scale: 1, gap: 2 },
] as const;

/** The plants a card of these runs shows: a pick that follows their own mix (see `pick`). */
export function recapPieces(pieces: readonly RunSignals[]): RunSignals[] {
  const traits = pieces.map(describeTraits);
  const species = new Map<string, number>();
  for (const piece of traits) species.set(piece.species, (species.get(piece.species) ?? 0) + 1);
  return pick(pieces, traits, [...species].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
}

export interface RecapOptions {
  /** The stretch the garden covers. Absent, the card is of "a garden", with no claim on time. */
  days?: number;
  agents?: readonly RecapAgent[];
}

export interface Recap {
  image: IndexedImage;
  /** sha256 over the size and the pixels. */
  digest: string;
  /** Plants drawn, at most MAX_RECAP_PLANTS. */
  plants: number;
}

const grouped = (value: number) => value.toLocaleString("en-US");

/**
 * Which plants a card shows when the garden has more than fit. The largest runs alone all
 * look alike, so the pick follows the garden instead: every species in it once, then seats
 * in proportion to how common each is, and within a species its largest runs. Back in the
 * order they happened.
 */
function pick(pieces: readonly RunSignals[], traits: readonly Traits[], species: readonly (readonly [string, number])[]): RunSignals[] {
  const seats = Math.min(MAX_RECAP_PLANTS, pieces.length);
  const given = new Map<string, number>();
  let left = seats;
  for (const [name] of species) {
    if (left === 0) break;
    given.set(name, 1);
    left -= 1;
  }
  // Highest averages: each remaining seat goes to the species with the most plants per seat
  // already held, among those with plants left to show. Ties go to the more common one.
  for (; left > 0; left--) {
    let best: string | null = null;
    let bestAverage = 0;
    for (const [name, count] of species) {
      const held = given.get(name) ?? 0;
      if (held >= count) continue;
      const average = count / (held + 1);
      if (average > bestAverage) [best, bestAverage] = [name, average];
    }
    if (best === null) break;
    given.set(best, (given.get(best) ?? 0) + 1);
  }
  const chosen: number[] = [];
  for (const [name, seatsHeld] of given) {
    const ofSpecies = pieces.map((_, position) => position).filter((position) => traits[position]!.species === name);
    ofSpecies.sort((a, b) => pieces[b]!.nodes.length - pieces[a]!.nodes.length || a - b);
    chosen.push(...ofSpecies.slice(0, seatsHeld));
  }
  return chosen.sort((a, b) => a - b).map((position) => pieces[position]!);
}

/**
 * The card of a garden. The figures count every piece given; the plants drawn are a pick
 * of them that follows the garden's own mix.
 */
export function composeRecap(garden: GardenRef, options: RecapOptions = {}): Recap {
  if (garden.pieces.length === 0) throw new SpanartError("GARDEN_SIZE", "a card needs at least one piece");
  const { days, agents = [] } = options;
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > MAX_RECAP_DAYS)) throw new Error("assertion failed: a recap covers a whole number of days, a year at most");
  if (agents.some((agent) => !RECAP_AGENTS.includes(agent))) throw new Error("assertion failed: a card names known agents only");

  const season = seasonOf(garden.season);
  const { paper, text, accent, quiet } = season.ink;
  const sheet = new Sheet(RECAP_WIDTH, RECAP_HEIGHT, paper);
  const right = RECAP_WIDTH - MARGIN;

  const traits = garden.pieces.map(describeTraits);
  const steps = traits.reduce((sum, piece) => sum + piece.steps, 0);
  const scars = traits.reduce((sum, piece) => sum + piece.scars, 0);
  const species = new Map<string, number>();
  for (const piece of traits) species.set(piece.species, (species.get(piece.species) ?? 0) + 1);
  // Most common first; the name settles a tie, so the order never depends on iteration.
  const ranked = [...species].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const top = ranked.slice(0, TOP_SPECIES);

  sheet.text(days === undefined ? "A GARDEN, GROWN" : `${days} ${days === 1 ? "DAY" : "DAYS"}, GROWN`, MARGIN, MARGIN, TITLE_SCALE, text);
  const count = garden.pieces.length;
  sheet.textRight(`${grouped(count)} ${count === 1 ? "PLANT" : "PLANTS"} · ${grouped(steps)} STEPS · ${grouped(scars)} ${scars === 1 ? "SCAR" : "SCARS"}`, right, MARGIN, SMALL, quiet);
  sheet.textRight(top.map(([name, plants]) => `${name} ×${grouped(plants)}`).join("  "), right, MARGIN + textHeight(SMALL) + LINE_GAP, SMALL, accent);

  const shown = pick(garden.pieces, traits, ranked);
  const grid = GRIDS.find((candidate) => shown.length <= candidate.capacity)!;
  const cell = season.grid * grid.scale;
  const columns = Math.min(grid.columns, shown.length);
  const rows = Math.ceil(shown.length / grid.columns);
  const left = Math.floor((RECAP_WIDTH - (columns * cell + (columns - 1) * grid.gap)) / 2);
  const footerY = RECAP_HEIGHT - MARGIN - textHeight(SMALL);
  // A garden that does not fill the card sits in the middle of it.
  const topY = GRID_TOP + Math.max(0, Math.floor((footerY - LINE_GAP - GRID_TOP - (rows * cell + (rows - 1) * grid.gap)) / 2));
  shown.forEach((signals, index) => {
    sheet.plant(render(signals, "growth", season.id), season.grid, left + (index % grid.columns) * (cell + grid.gap), topY + Math.floor(index / grid.columns) * (cell + grid.gap), grid.scale);
  });

  sheet.text("SPANART", MARGIN, footerY, SMALL, accent);
  sheet.textRight([...agents, `SEASON ${season.id}`, season.name].join(" · "), right, footerY, SMALL, quiet);
  return { image: sheet.image(season.palette), digest: sheet.digest(), plants: shown.length };
}
