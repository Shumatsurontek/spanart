import { describe, expect, test } from "bun:test";
import { CANARY } from "../fixtures/generate";
import { sessionFixture } from "../fixtures/session";
import { showcaseSignals } from "../fixtures/showcase";
import { parseSession } from "../src/adapters/claude-code";
import { CALENDAR_HEIGHT, CALENDAR_SCALE, CALENDAR_WIDTH, MAX_CALENDAR_DAYS, composeCalendar, dayOf, summariseDays } from "../src/calendar";
import { SpanartError } from "../src/errors";
import { MAX_PROFILE_CHARS, buildProfile, decodeProfile, encodeProfile } from "../src/profile";
import { MAX_RECAP_PLANTS } from "../src/recap";
import { encodePng } from "../src/render/png";
import { extractSignals } from "../src/signals";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const pieces = showcaseSignals();
/** Runs spread over the past weeks: `n` runs, one every `everyDays` days back from now. */
const spread = (n: number, everyDays: number) => Array.from({ length: n }, (_, i) => ({ at: NOW - i * everyDays * DAY, signals: pieces[i % pieces.length]! }));

describe("days", () => {
  test("runs become one record per day, in order: how many, how many steps, the tool used most", () => {
    const [busy, quiet] = [pieces[0]!, pieces[3]!];
    const days = summariseDays([
      { at: NOW, signals: busy },
      { at: NOW - 1_000, signals: quiet },
      { at: NOW - 3 * DAY, signals: quiet },
    ]);
    const steps = (signals: typeof busy) => signals.nodes.filter((node) => node.kind === "model" || node.kind === "tool").length;
    expect(days.map((stat) => [stat.day, stat.runs, stat.steps])).toEqual([
      [dayOf(NOW) - 3, 1, steps(quiet)],
      [dayOf(NOW), 2, steps(busy) + steps(quiet)],
    ]);
    expect(days.every((stat) => stat.toolClass !== null)).toBe(true);
    // A day is a day in UTC, wherever it is computed: one millisecond before midnight is the day before.
    expect(dayOf(Date.parse("2026-01-02T00:00:00Z") - 1)).toBe(dayOf(Date.parse("2026-01-01T00:00:00Z")));
  });
});

describe("calendar", () => {
  test("the same days give the same banner, 1024 x 272 once drawn, and the layout is pinned", () => {
    const days = summariseDays(spread(60, 3));
    const first = composeCalendar(days, { season: 0, endDay: dayOf(NOW) });
    expect(composeCalendar(days, { season: 0, endDay: dayOf(NOW) }).digest).toBe(first.digest);
    expect([first.image.width, first.image.height]).toEqual([CALENDAR_WIDTH, CALENDAR_HEIGHT]);
    const view = new DataView(encodePng(first.image, CALENDAR_SCALE).buffer);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1024, 272]);
    expect(first.digest).toMatchSnapshot();
    expect(composeCalendar(days, { season: 200, endDay: dayOf(NOW) }).digest).not.toBe(first.digest);
  });

  test("the title, the figures, the months, the grid and the footer share the same two verticals", () => {
    const end = dayOf(NOW);
    // A busy day in the first week shown and one in the last: full squares at both ends of the grid.
    const firstShown = end - ((end + 4) % 7) - 52 * 7;
    const days = [
      { day: firstShown, runs: 9, steps: 900, toolClass: "code" as const },
      { day: end, runs: 9, steps: 900, toolClass: "code" as const },
    ];
    const { image } = composeCalendar(days, { season: 0, endDay: end });
    const paper = image.pixels[0]!;
    /** First and last inked column of the rows from `top` to `bottom`. */
    const span = (top: number, bottom: number): [number, number] => {
      let [first, last] = [image.width, -1];
      for (let y = top; y < bottom; y++) {
        for (let x = 0; x < image.width; x++) {
          if (image.pixels[y * image.width + x] === paper) continue;
          first = Math.min(first, x);
          last = Math.max(last, x);
        }
      }
      return [first, last];
    };
    const header = span(12, 26);
    const grid = span(46, 108);
    const footer = span(image.height - 19, image.height - 12);
    expect(grid[0]).toBe(image.width - 1 - grid[1]);
    expect(header).toEqual(grid);
    expect(footer).toEqual(grid);
  });

  test("it shows the year up to its last day, and nothing outside it", () => {
    const end = dayOf(NOW);
    const inside = summariseDays(spread(10, 7));
    const base = composeCalendar(inside, { season: 0, endDay: end });
    expect(base.activeDays).toBe(10);
    const outside = [
      { day: end + 1, runs: 5, steps: 50, toolClass: null },
      { day: end - MAX_CALENDAR_DAYS - 7, runs: 5, steps: 50, toolClass: null },
      { day: end - 20, runs: 0, steps: 0, toolClass: null },
    ];
    expect(composeCalendar([...inside, ...outside], { season: 0, endDay: end }).digest).toBe(base.digest);
    // The same days seen a week later sit one column to the left.
    expect(composeCalendar(inside, { season: 0, endDay: end + 7 }).digest).not.toBe(base.digest);
  });

  test("a day given twice, or an end that is not a day, is refused", () => {
    const stat = { day: dayOf(NOW), runs: 1, steps: 1, toolClass: null };
    expect(() => composeCalendar([stat, stat], { season: 0, endDay: dayOf(NOW) })).toThrow(SpanartError);
    expect(() => composeCalendar([stat], { season: 0, endDay: 1.5 })).toThrow("assertion failed");
    expect(() => composeCalendar([stat], { season: 9, endDay: dayOf(NOW) })).toThrow(SpanartError);
  });
});

describe("a published garden", () => {
  test("comes back as it was written: the days, and a pick of plants", () => {
    const profile = buildProfile(spread(80, 2), 0, NOW);
    expect(profile.plants.length).toBe(MAX_RECAP_PLANTS);
    expect(profile.days.length).toBe(80);
    const text = encodeProfile(profile);
    expect(decodeProfile(text)).toEqual(profile);
    expect(text.length).toBeLessThan(MAX_PROFILE_CHARS);
    // One day per line: its owner can read what they are about to publish.
    expect(text.split("\n").filter((line) => /^\[\d+,\d+,\d+,-?\d+\],?$/.test(line)).length).toBe(80);
  });

  test("it says a day, never an hour, and nothing of the session", () => {
    const turns = parseSession(sessionFixture(true)).map((turn, n) => ({ at: NOW - n * 3_600_000 - 1_234_567, signals: extractSignals(turn.spans) }));
    const text = encodeProfile(buildProfile(turns, 0, NOW));
    expect(text).not.toContain(CANARY);
    // No timestamp finer than a day survives: not the milliseconds, not the seconds.
    for (const turn of turns) {
      expect(text).not.toContain(String(turn.at));
      expect(text).not.toContain(String(Math.floor(turn.at / 1000)));
    }
  });

  test("only the last year is published", () => {
    const old = { at: NOW - (MAX_CALENDAR_DAYS + 5) * DAY, signals: pieces[0]! };
    const profile = buildProfile([old, ...spread(3, 1)], 0, NOW);
    expect(profile.days.length).toBe(3);
    expect(() => buildProfile([old], 0, NOW)).toThrow(SpanartError);
  });

  test("what is not a garden file is refused, and the refusal never quotes it", () => {
    const good = encodeProfile(buildProfile(spread(5, 1), 0, NOW));
    const json = JSON.parse(good);
    const bad = [
      "not json",
      "[]",
      JSON.stringify({ ...json, v: 1 }),
      JSON.stringify({ ...json, season: 999 }),
      JSON.stringify({ ...json, days: [[0, 1, 1, 99]] }),
      JSON.stringify({ ...json, days: [[0, 1, 1, 0], [0, 2, 2, 0]] }),
      JSON.stringify({ ...json, plants: [] }),
      JSON.stringify({ ...json, plants: ["sAAAA"] }),
      JSON.stringify({ ...json, plants: Array.from({ length: MAX_RECAP_PLANTS + 1 }, () => json.plants[0]) }),
      JSON.stringify({ ...json, extra: CANARY, days: [[CANARY]] }),
      `${" ".repeat(MAX_PROFILE_CHARS)}${good}`,
    ];
    for (const text of bad) {
      try {
        decodeProfile(text);
        throw new Error(`expected a refusal for ${text.slice(0, 30)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(SpanartError);
        expect((error as SpanartError).code).toBe("INVALID_PROFILE");
        expect((error as Error).message).not.toContain(CANARY);
      }
    }
  });
});
