import { describe, expect, test } from "bun:test";
import { SessionBuilder } from "../fixtures/session";
import { showcaseSignals } from "../fixtures/showcase";
import { parseSession } from "../src/adapters/claude-code";
import { SpanartError } from "../src/errors";
import { MAX_RECAP_PLANTS, RECAP_HEIGHT, RECAP_SCALE, RECAP_WIDTH, composeRecap } from "../src/recap";
import { encodePng } from "../src/render/png";
import { type RunSignals, extractSignals } from "../src/signals";
import { describeTraits } from "../src/traits";

const SEASON = 0;
const pieces = showcaseSignals();
/** A run of `modelSteps` model calls, each with `toolsEach` tool calls. */
function plant(modelSteps: number, toolsEach: number): RunSignals {
  const turn = Array.from({ length: modelSteps }, () => ({ thinkMs: 500, tokens: 4_000, tools: Array.from({ length: toolsEach }, () => ({ name: "Read", ms: 50 })) }));
  return extractSignals(parseSession(new SessionBuilder().turn(turn).build())[0]!.spans);
}

const many = Array.from({ length: MAX_RECAP_PLANTS + 30 }, (_, index) => pieces[(index * 3) % pieces.length]!);

describe("recap card", () => {
  test("the same garden gives the same card, and the layouts are pinned", () => {
    for (const [name, garden, options] of [
      ["one", pieces.slice(0, 1), { days: 1, agents: ["CODEX"] }],
      ["few", pieces.slice(0, 3), {}],
      ["many", many, { days: 30, agents: ["CLAUDE CODE", "CODEX"] }],
    ] as const) {
      const first = composeRecap({ season: SEASON, pieces: [...garden] }, options);
      expect(composeRecap({ season: SEASON, pieces: [...garden] }, options).digest).toBe(first.digest);
      expect([first.image.width, first.image.height]).toEqual([RECAP_WIDTH, RECAP_HEIGHT]);
      // Golden digest: an unintended change to a card's layout shows up here.
      expect(`${name} ${first.digest}`).toMatchSnapshot();
    }
  });

  test("the figures count every piece, drawn or not; at most three rows of plants", () => {
    const all = composeRecap({ season: SEASON, pieces: many }, { days: 30 });
    expect(all.plants).toBe(MAX_RECAP_PLANTS);
    // One more plant of a species already full on the card: the same plants, other figures.
    const more = composeRecap({ season: SEASON, pieces: [...many, many[0]!] }, { days: 30 });
    expect(more.plants).toBe(MAX_RECAP_PLANTS);
    expect(more.digest).not.toBe(all.digest);
  });

  test("the plants shown follow the garden's mix: every species once, the common ones more", () => {
    // Twenty runs that called no tool (all foliage) for one that searched: by size alone the
    // one searching run, the largest, would lead a card of look-alikes; here it still shows.
    const quiet = plant(1, 0);
    const busy = pieces[0]!;
    const garden = [...Array.from({ length: 40 }, () => quiet), busy];
    const species = (signals: typeof quiet) => describeTraits(signals).species;
    expect(species(quiet)).not.toBe(species(busy));
    const withBusy = composeRecap({ season: SEASON, pieces: garden }, {});
    const withoutBusy = composeRecap({ season: SEASON, pieces: [...garden.slice(0, 40), quiet] }, {});
    expect(withBusy.plants).toBe(MAX_RECAP_PLANTS);
    // Same count, same species totals apart from the one plant: it is on the card.
    expect(withBusy.digest).not.toBe(withoutBusy.digest);
    // And where it sits in the garden moves it on the card: the order is the garden's.
    expect(composeRecap({ season: SEASON, pieces: [busy, ...garden.slice(0, 40)] }, {}).digest).not.toBe(withBusy.digest);
  });

  test("what it claims changes the card: the stretch, and the agents named", () => {
    const garden = { season: SEASON, pieces: pieces.slice(0, 5) };
    const digests = [composeRecap(garden), composeRecap(garden, { days: 30 }), composeRecap(garden, { days: 7 }), composeRecap(garden, { days: 30, agents: ["CODEX"] })].map((card) => card.digest);
    expect(new Set(digests).size).toBe(4);
  });

  test("it is drawn at 1440 x 810", () => {
    const png = encodePng(composeRecap({ season: SEASON, pieces: many }, { days: 30 }).image, RECAP_SCALE);
    const view = new DataView(png.buffer, png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1440, 810]);
  });

  test("an empty garden, an unknown season, a stretch or an agent it cannot name are refused", () => {
    const garden = { season: SEASON, pieces: pieces.slice(0, 2) };
    expect(() => composeRecap({ season: SEASON, pieces: [] })).toThrow(SpanartError);
    expect(() => composeRecap({ season: 9, pieces })).toThrow(SpanartError);
    for (const days of [0, 1.5, 367]) expect(() => composeRecap(garden, { days })).toThrow("assertion failed");
    // Nothing free can be printed: a name outside the closed list is a bug in the caller.
    expect(() => composeRecap(garden, { agents: ["MY BRAND" as never] })).toThrow("assertion failed");
  });
});
