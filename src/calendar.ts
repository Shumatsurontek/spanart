// A year of agent work as a grid of days, the way a contribution graph shows a year of
// commits. Composed as indexed pixels with no canvas, like the poster and the card.
//
// It is drawn from one small record per day, not from the runs themselves: how many runs,
// how many steps, and the kind of tool used most. That is all a published garden says about
// when its owner worked: a day, never an hour.

import { TOOL_CLASSES, type ToolClass } from "./adapters/tool-class";
import { SpanartError } from "./errors";
import { seasonOf } from "./render";
import { textHeight } from "./render/pixel-font";
import type { IndexedImage } from "./render/png";
import { Sheet } from "./sheet";
import type { RunSignals } from "./signals";

/** The banner in art pixels. Drawn three times larger: 1200 x 300. */
export const CALENDAR_WIDTH = 400;
export const CALENDAR_HEIGHT = 100;
export const CALENDAR_SCALE = 3;
/** A year and the days that complete its first week. */
export const CALENDAR_WEEKS = 53;
export const MAX_CALENDAR_DAYS = CALENDAR_WEEKS * 7;
const MS_PER_DAY = 86_400_000;

const CELL = 6;
const GAP = 1;
const GRID_TOP = 34;
const MONTHS_TOP = 24;
const MARGIN = 5;
const TITLE_SCALE = 2;
const SMALL = 1;
/**
 * Side of the square drawn for a day, out of CELL, by which quarter of the garden's own
 * active days it falls in, quietest first. Relative to the garden, as a contribution graph
 * is: a fixed scale would show a heavy user's year as one solid block.
 */
const LEVEL_SIDES = [3, 4, 5, CELL] as const;
const MONTH_LETTERS = "JFMAMJJASOND";

export interface DayStat {
  /** Days since the epoch, in UTC: the same day wherever the garden is drawn. */
  day: number;
  runs: number;
  steps: number;
  /** The tool class used most that day; null when no run called a tool. */
  toolClass: ToolClass | null;
}

export interface Calendar {
  image: IndexedImage;
  digest: string;
  activeDays: number;
}

export function dayOf(ms: number): number {
  return Math.floor(ms / MS_PER_DAY);
}

/** One record per day from runs and when they started. Days come out in order. */
export function summariseDays(runs: readonly { at: number; signals: RunSignals }[]): DayStat[] {
  const days = new Map<number, { runs: number; steps: number; classes: Map<ToolClass, number> }>();
  for (const run of runs) {
    const day = dayOf(run.at);
    const stat = days.get(day) ?? { runs: 0, steps: 0, classes: new Map() };
    stat.runs += 1;
    for (const node of run.signals.nodes) {
      if (node.kind === "model" || node.kind === "tool") stat.steps += 1;
      if (node.toolClass !== null) stat.classes.set(node.toolClass, (stat.classes.get(node.toolClass) ?? 0) + 1);
    }
    days.set(day, stat);
  }
  return [...days]
    .sort((a, b) => a[0] - b[0])
    .map(([day, stat]) => {
      // Ties go to the class listed first, so the result never depends on iteration order.
      let toolClass: ToolClass | null = null;
      for (const candidate of TOOL_CLASSES) {
        if ((stat.classes.get(candidate) ?? 0) > (toolClass === null ? 0 : stat.classes.get(toolClass)!)) toolClass = candidate;
      }
      return { day, runs: stat.runs, steps: stat.steps, toolClass };
    });
}

const grouped = (value: number) => value.toLocaleString("en-US");

/**
 * The year ending on `endDay`, one column per week (Sunday at the top), the last week on
 * the right. Days outside that year are ignored.
 */
export function composeCalendar(days: readonly DayStat[], options: { season: number; endDay: number }): Calendar {
  const { endDay } = options;
  if (!Number.isInteger(endDay) || endDay < 0) throw new Error("assertion failed: a calendar ends on a whole day");
  const season = seasonOf(options.season);
  const { paper, text, accent, quiet } = season.ink;
  const sheet = new Sheet(CALENDAR_WIDTH, CALENDAR_HEIGHT, paper);
  const right = CALENDAR_WIDTH - MARGIN;

  // 1 January 1970 was a Thursday. The last column holds the week of `endDay`.
  const weekday = (day: number) => (day + 4) % 7;
  const firstDay = endDay - weekday(endDay) - (CALENDAR_WEEKS - 1) * 7;
  const shown = days.filter((stat) => stat.day >= firstDay && stat.day <= endDay && stat.runs > 0);
  if (new Set(shown.map((stat) => stat.day)).size !== shown.length) throw new SpanartError("INVALID_SIGNALS", "a day appears twice in the calendar");

  const gridWidth = CALENDAR_WEEKS * (CELL + GAP) - GAP;
  const left = Math.floor((CALENDAR_WIDTH - gridWidth) / 2);
  const square = (column: number, row: number, side: number, color: number): void => {
    const inset = Math.floor((CELL - side) / 2);
    const x = left + column * (CELL + GAP) + inset;
    const y = GRID_TOP + row * (CELL + GAP) + inset;
    for (let dy = 0; dy < side; dy++) sheet.pixels.fill(color, (y + dy) * CALENDAR_WIDTH + x, (y + dy) * CALENDAR_WIDTH + x + side);
  };

  // Every day of the year is a faint dot; a day with work is a square, larger with more steps.
  const faint = season.toolColor.other;
  for (let day = firstDay; day <= endDay; day++) square(Math.floor((day - firstDay) / 7), weekday(day), 2, faint);
  // How many active days had fewer steps decides the size: days with equal steps look alike.
  const ranked = shown.map((stat) => stat.steps).sort((a, b) => a - b);
  for (const stat of shown) {
    const quieter = ranked.findIndex((steps) => steps >= stat.steps);
    const side = LEVEL_SIDES[Math.min(LEVEL_SIDES.length - 1, Math.floor((quieter * LEVEL_SIDES.length) / ranked.length))]!;
    square(Math.floor((stat.day - firstDay) / 7), weekday(stat.day), CELL, paper);
    square(Math.floor((stat.day - firstDay) / 7), weekday(stat.day), side, stat.toolClass === null ? quiet : season.toolColor[stat.toolClass]);
  }
  // The first letter of a month above the first week that starts in it.
  for (let column = 0, lastMonth = -1; column < CALENDAR_WEEKS; column++) {
    const month = new Date((firstDay + column * 7) * MS_PER_DAY).getUTCMonth();
    if (month !== lastMonth && column > 0) sheet.text(MONTH_LETTERS[month]!, left + column * (CELL + GAP), MONTHS_TOP, SMALL, quiet);
    lastMonth = month;
  }

  const runs = shown.reduce((sum, stat) => sum + stat.runs, 0);
  const steps = shown.reduce((sum, stat) => sum + stat.steps, 0);
  sheet.text("A YEAR, GROWN", MARGIN, MARGIN, TITLE_SCALE, text);
  sheet.textRight(`${grouped(runs)} ${runs === 1 ? "RUN" : "RUNS"} · ${grouped(steps)} STEPS · ${shown.length} ${shown.length === 1 ? "DAY" : "DAYS"}`, right, MARGIN + textHeight(TITLE_SCALE) - textHeight(SMALL), SMALL, quiet);
  const footerY = CALENDAR_HEIGHT - MARGIN - textHeight(SMALL);
  sheet.text("SPANART", MARGIN, footerY, SMALL, accent);
  sheet.textRight(`SEASON ${season.id} · ${season.name}`, right, footerY, SMALL, quiet);
  return { image: sheet.image(season.palette), digest: sheet.digest(), activeDays: shown.length };
}
