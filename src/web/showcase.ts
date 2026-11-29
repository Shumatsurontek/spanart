import type { ToolClass } from "../adapters/tool-class";
import { TOOL_CLASSES } from "../adapters/tool-class";
import { type PieceRef, decodePiece } from "../codec";
import { DEFAULT_SEASON, isFrozen, render, seasonOf, trace } from "../render";
import { describeTraits } from "../traits";
import { el, rgbCss } from "./dom";
import { grow, paint } from "./paint";
import { showPiece } from "./piece-view";

const TOOL_LABEL: Record<ToolClass, string> = {
  delegate: "sub-agents",
  data: "data and SQL",
  search: "search and web",
  comms: "messages",
  memory: "memory and skills",
  file: "files",
  code: "code and shell",
  other: "anything else",
};

function openExample(ref: PieceRef): void {
  showPiece({ ...ref, adapter: "synthetic example", label: "A made-up run", origin: "example" });
  el("pieceSection").scrollIntoView({ behavior: "smooth", block: "start" });
}

/** The landing page's examples, baked into the HTML at build time as permalinks. */
export function showShowcase(): void {
  const refs = (JSON.parse(el("showcaseData").textContent ?? "") as string[]).map(decodePiece);
  const [hero, ...others] = refs;
  if (hero === undefined) throw new Error("assertion failed: the build injects at least one showcase piece");

  const heroSeason = seasonOf(hero.season);
  const heroCanvas = el<HTMLCanvasElement>("heroArt");
  const heroTraits = describeTraits(hero.signals);
  grow(heroCanvas, trace(hero.signals, hero.grammar, hero.season), heroSeason);
  heroCanvas.setAttribute("aria-label", `An example plant: ${heroTraits.title}`);
  el("heroCaption").textContent = `${heroTraits.title} · ${heroTraits.steps} steps`;
  el("heroFigure").addEventListener("click", () => openExample(hero));
  el("heroFigure").style.cursor = "pointer";

  const strip = el("showcase");
  for (const ref of others) {
    const traits = describeTraits(ref.signals);
    const button = document.createElement("button");
    button.className = "tile";
    const thumb = document.createElement("canvas");
    paint(thumb, render(ref.signals, ref.grammar, ref.season), seasonOf(ref.season));
    thumb.setAttribute("role", "img");
    thumb.setAttribute("aria-label", traits.title);
    const caption = document.createElement("span");
    caption.textContent = traits.title;
    const detail = document.createElement("small");
    detail.textContent = `${traits.steps} steps`;
    button.append(thumb, caption, detail);
    button.addEventListener("click", () => openExample(ref));
    strip.append(button);
  }

  el("seasonTag").textContent = `Season ${DEFAULT_SEASON}${isFrozen(DEFAULT_SEASON) ? "" : " · preview"}`;
  const season = seasonOf(DEFAULT_SEASON);
  const legend = el("toolLegend");
  for (const toolClass of TOOL_CLASSES) {
    const chip = document.createElement("li");
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = rgbCss(season.palette[season.toolColor[toolClass]]!);
    chip.append(swatch, TOOL_LABEL[toolClass]);
    legend.append(chip);
  }
}
