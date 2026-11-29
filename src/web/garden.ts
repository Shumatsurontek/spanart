import type { Season } from "../render";
import type { Traits } from "../traits";
import { SITE_NAME } from "./config";
import { context2d } from "./dom";
import { paint } from "./paint";

/** Plants on one poster. A longer session keeps its largest runs. */
export const MAX_GARDEN_PLANTS = 144;
const WIDTH = 1200;
const MARGIN = 60;
const HEADER = 190;
const GAP = 14;
const MIN_COLUMNS = 3;
const TOP_SPECIES = 3;
const DISPLAY = '"Pixelify Sans", ui-monospace, Menlo, monospace';
const MONO = "ui-monospace, Menlo, Consolas, monospace";

export interface GardenPlant {
  pixels: Uint8Array;
  traits: Traits;
}

/** Every plant of a session on one image, with what the session added up to. */
export async function drawGarden(plants: GardenPlant[], totalRuns: number, season: Season): Promise<HTMLCanvasElement> {
  if (plants.length === 0 || plants.length > MAX_GARDEN_PLANTS) throw new Error("assertion failed: a garden holds 1 to MAX_GARDEN_PLANTS plants");
  await document.fonts.load(`600 56px ${DISPLAY}`);

  const columns = Math.max(MIN_COLUMNS, Math.ceil(Math.sqrt(plants.length)));
  const rows = Math.ceil(plants.length / columns);
  const cell = Math.floor((WIDTH - 2 * MARGIN - (columns - 1) * GAP) / columns);
  const poster = document.createElement("canvas");
  poster.width = WIDTH;
  poster.height = HEADER + rows * cell + (rows - 1) * GAP + MARGIN;
  const context = context2d(poster);
  context.fillStyle = "#0b0c1e";
  context.fillRect(0, 0, poster.width, poster.height);

  const steps = plants.reduce((sum, plant) => sum + plant.traits.steps, 0);
  const scars = plants.reduce((sum, plant) => sum + plant.traits.scars, 0);
  const species = new Map<string, number>();
  for (const plant of plants) species.set(plant.traits.species, (species.get(plant.traits.species) ?? 0) + 1);
  const top = [...species].sort((a, b) => b[1] - a[1]).slice(0, TOP_SPECIES);

  context.textBaseline = "top";
  context.fillStyle = "#f6f4ff";
  context.font = `600 56px ${DISPLAY}`;
  context.fillText("A session, grown", MARGIN, MARGIN - 8);
  context.fillStyle = "#9da1d6";
  context.font = `24px ${MONO}`;
  const shown = plants.length < totalRuns ? `the ${plants.length} largest of ${totalRuns} turns` : `${totalRuns} ${totalRuns === 1 ? "turn" : "turns"}`;
  context.fillText(`${shown} · ${steps} steps · ${scars} ${scars === 1 ? "scar" : "scars"}`, MARGIN, MARGIN + 62, WIDTH - 2 * MARGIN);
  context.fillStyle = "#ffb347";
  context.fillText(top.map(([name, count]) => `${name} ×${count}`).join("   "), MARGIN, MARGIN + 98, WIDTH - 2 * MARGIN);
  context.fillStyle = "#9da1d6";
  context.textAlign = "right";
  context.font = `600 28px ${DISPLAY}`;
  context.fillText(SITE_NAME, WIDTH - MARGIN, MARGIN);
  context.textAlign = "left";

  context.imageSmoothingEnabled = false;
  const thumb = document.createElement("canvas");
  plants.forEach((plant, index) => {
    paint(thumb, plant.pixels, season);
    const x = MARGIN + (index % columns) * (cell + GAP);
    const y = HEADER + Math.floor(index / columns) * (cell + GAP);
    context.drawImage(thumb, x, y, cell, cell);
  });
  return poster;
}
