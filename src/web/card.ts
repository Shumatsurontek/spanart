import { isFrozen } from "../render";
import type { Traits } from "../traits";
import { SITE_NAME } from "./config";
import { context2d } from "./dom";
import { paint } from "./paint";
import type { Rendered } from "./state";

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const ART_SIDE = 512;
const DISPLAY = '"Pixelify Sans", ui-monospace, Menlo, monospace';
const MONO = "ui-monospace, Menlo, Consolas, monospace";

export function traitRows(traits: Traits): [string, string][] {
  return [
    ["Steps", String(traits.steps)],
    ["Scars", String(traits.scars)],
    ["Regrowth", String(traits.regrowth)],
    ["Canopy", traits.canopy],
    ["Branches", String(traits.branches)],
  ];
}

/** The piece with its title and traits, at the size link previews use (1200 x 630). */
export async function drawCard(rendered: Rendered): Promise<HTMLCanvasElement> {
  // Canvas text falls back silently when a web font is not loaded yet.
  await document.fonts.load(`600 52px ${DISPLAY}`);
  const { piece, traits, season, shown } = rendered;
  const card = document.createElement("canvas");
  card.width = CARD_WIDTH;
  card.height = CARD_HEIGHT;
  const context = context2d(card);
  const art = document.createElement("canvas");
  paint(art, piece.pixels, season);

  const margin = (CARD_HEIGHT - ART_SIDE) / 2;
  context.fillStyle = "#0b0c1e";
  context.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  // The same stacked pixel frame as on the page.
  context.fillStyle = "#232b5c";
  context.fillRect(margin - 24, margin - 24, ART_SIDE + 48, ART_SIDE + 48);
  context.fillStyle = "#0b0c1e";
  context.fillRect(margin - 20, margin - 20, ART_SIDE + 40, ART_SIDE + 40);
  context.fillStyle = "#3b3f7a";
  context.fillRect(margin - 16, margin - 16, ART_SIDE + 32, ART_SIDE + 32);
  context.fillStyle = "#151a3a";
  context.fillRect(margin - 12, margin - 12, ART_SIDE + 24, ART_SIDE + 24);
  context.imageSmoothingEnabled = false;
  context.drawImage(art, margin, margin, ART_SIDE, ART_SIDE);

  const left = margin + ART_SIDE + 64;
  const width = CARD_WIDTH - left - margin;
  context.textBaseline = "top";
  context.fillStyle = "#ffb347";
  context.font = `600 20px ${MONO}`;
  context.fillText(`SEASON ${shown.season}${isFrozen(shown.season) ? "" : " · PREVIEW"}`, left, margin - 4, width);
  context.fillStyle = "#f6f4ff";
  context.font = `600 52px ${DISPLAY}`;
  context.fillText(traits.title, left, margin + 30, width);

  context.font = `26px ${MONO}`;
  let y = margin + 126;
  for (const [name, value] of traitRows(traits)) {
    context.fillStyle = "#9da1d6";
    context.fillText(name, left, y);
    context.fillStyle = "#f6f4ff";
    context.fillText(value, left + 190, y);
    y += 44;
  }
  context.fillStyle = "#f6f4ff";
  context.font = `600 34px ${DISPLAY}`;
  context.fillText(SITE_NAME, left, CARD_HEIGHT - margin - 70);
  context.fillStyle = "#9da1d6";
  context.font = `20px ${MONO}`;
  context.fillText(`${location.host}${location.pathname}`, left, CARD_HEIGHT - margin - 24, width);
  return card;
}
