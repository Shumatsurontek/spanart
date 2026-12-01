// Builds the static site into site/.
//   bun run build:web
//   SITE_URL=https://example.org/ bun run build:web    (absolute URL for link previews)
//   ORDER_URL=https://orders.example bun run build:web  (turns on "Order the print")

import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { showcaseSignals } from "../fixtures/showcase";
import { encodePiece } from "../src/codec";
import { READ_ATTRIBUTES } from "../src/otlp";
import { buildProfile, encodeProfile } from "../src/profile";
import { DEFAULT_SEASON, render, seasonOf } from "../src/render";
import { encodePng } from "../src/render/png";
import { SITE_URL } from "../src/site";
import { bundleEmbed } from "./build-embed";

const OG_WIDTH = 1200;
const OG_HEIGHT = 630;
const OG_SCALE = 8;
const OG_GAP = 48;
const FAVICON_SCALE = 1;

const root = join(import.meta.dir, "..");
const out = join(root, "site");
const siteUrl = process.env.SITE_URL ?? SITE_URL;
if (!siteUrl.endsWith("/")) throw new Error("SITE_URL must end with a slash");

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "fonts"), { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src", "web", "main.ts")],
  outdir: out,
  target: "browser",
  minify: true,
  // Empty by default: the page is then built without the order button.
  define: { __ORDER_URL__: JSON.stringify((process.env.ORDER_URL ?? "").replace(/\/$/, "")) },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The landing page's examples travel as permalinks: the page decodes and draws them with
// the same code path as any shared piece, so they cannot drift from what visitors get.
const season = seasonOf(DEFAULT_SEASON);
const showcase = showcaseSignals();
const links = showcase.map((signals) => encodePiece({ signals, season: season.id, grammar: "growth" }));

const html = readFileSync(join(root, "web", "index.html"), "utf8")
  .replaceAll("%SITE_URL%", siteUrl)
  .replace("%SHOWCASE%", JSON.stringify(links));
if (html.includes("%")) {
  const leftover = /%[A-Z_]+%/.exec(html);
  if (leftover) throw new Error(`unreplaced placeholder ${leftover[0]} in index.html`);
}
writeFileSync(join(out, "index.html"), html);

// The page for teams draws its demonstration with the library itself, the same file a
// product would ship, from the shapes of the made-up runs and nothing else.
writeFileSync(join(out, "teams.html"), readFileSync(join(root, "web", "teams.html"), "utf8").replaceAll("%SITE_URL%", siteUrl));
writeFileSync(join(out, "spanart.js"), await bundleEmbed());
writeFileSync(join(out, "showcase.json"), JSON.stringify({ signals: showcase, readFields: READ_ATTRIBUTES }));

// A published garden to look at before publishing one: the made-up runs, spread over a
// made-up year by fixed arithmetic (most weekdays, a quiet month, busier towards the end).
const DAY_MS = 86_400_000;
const DEMO_DAYS = 330;
const builtAt = Date.now();
const demoRuns: { at: number; signals: (typeof showcase)[number] }[] = [];
for (let back = 0; back < DEMO_DAYS; back++) {
  const weekday = (Math.floor(builtAt / DAY_MS) - back + 4) % 7;
  const quietMonth = back > 150 && back < 180;
  if (weekday === 0 || weekday === 6 || quietMonth || back % 11 === 3) continue;
  const runsThatDay = 1 + ((back * 7) % 5) + (back < 60 ? 3 : 0);
  for (let n = 0; n < runsThatDay; n++) demoRuns.push({ at: builtAt - back * DAY_MS, signals: showcase[(back + n * 3) % showcase.length]! });
}
writeFileSync(join(out, "demo-garden.json"), encodeProfile(buildProfile(demoRuns, season.id, builtAt)));
copyFileSync(join(root, "web", "style.css"), join(out, "style.css"));
copyFileSync(join(root, "web", "fonts", "PixelifySans.ttf"), join(out, "fonts", "PixelifySans.ttf"));
copyFileSync(join(root, "web", "fonts", "OFL.txt"), join(out, "fonts", "OFL.txt"));
copyFileSync(join(root, "fixtures", "session.claude.jsonl"), join(out, "sample.jsonl"));

// Link-preview image: two example plants side by side on the night background. No canvas
// in Bun, so it is composed as palette indices and written by the same PNG encoder.
const side = season.grid * OG_SCALE;
const og = new Uint8Array(OG_WIDTH * OG_HEIGHT);
const left = Math.floor((OG_WIDTH - 2 * side - OG_GAP) / 2);
const top = Math.floor((OG_HEIGHT - side) / 2);
[showcase[0]!, showcase[4]!].forEach((signals, slot) => {
  const pixels = render(signals, "growth", season.id);
  const originX = left + slot * (side + OG_GAP);
  for (let y = 0; y < side; y++) {
    const sourceRow = Math.floor(y / OG_SCALE) * season.grid;
    for (let x = 0; x < side; x++) og[(top + y) * OG_WIDTH + originX + x] = pixels[sourceRow + Math.floor(x / OG_SCALE)]!;
  }
});
writeFileSync(join(out, "og.png"), encodePng({ pixels: og, width: OG_WIDTH, height: OG_HEIGHT, palette: season.palette }, 1));
writeFileSync(
  join(out, "favicon.png"),
  encodePng({ pixels: render(showcase[3]!, "growth", season.id), width: season.grid, height: season.grid, palette: season.palette }, FAVICON_SCALE),
);

for (const output of result.outputs) console.log(`${output.path.replace(`${root}/`, "")}  ${Math.round(output.size / 1024)} KB`);
console.log(`site/ built for ${siteUrl} with ${links.length} showcase pieces`);
