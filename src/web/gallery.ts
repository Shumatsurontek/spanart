import { SpanartError } from "../errors";
import type { RunSet } from "../input";
import { DEFAULT_SEASON, render, seasonOf } from "../render";
import { type RunSignals, extractSignals } from "../signals";
import { type Traits, describeTraits } from "../traits";
import { canvasBlob, count, download, el, setStatus } from "./dom";
import { MAX_GARDEN_PLANTS, drawGarden } from "./garden";
import { paint } from "./paint";
import { showPiece } from "./piece-view";

/** Tiles drawn in the gallery; a long session has thousands of turns. */
const MAX_GALLERY = 300;

interface Tile {
  id: string;
  /** Position in the file, to restore the original order. */
  position: number;
  size: number;
  drawn: { signals: RunSignals; pixels: Uint8Array; traits: Traits } | null;
  /** Error code when the run could not be drawn. */
  reason: string;
}

let tiles: Tile[] = [];
let adapter = "";
let largestFirst = false;

function open(tile: Tile): void {
  if (tile.drawn === null) return;
  showPiece({ signals: tile.drawn.signals, season: DEFAULT_SEASON, grammar: "growth", adapter, label: tile.id, origin: "yours" });
  el("pieceSection").scrollIntoView({ behavior: "smooth", block: "start" });
}

function draw(): void {
  const season = seasonOf(DEFAULT_SEASON);
  // When there are too many runs, the largest are kept; the order toggle then applies to those.
  const kept = [...tiles].sort((a, b) => b.size - a.size).slice(0, MAX_GALLERY);
  const visible = largestFirst ? kept : kept.sort((a, b) => a.position - b.position);
  el("galleryNote").textContent =
    visible.length < tiles.length
      ? `Showing the ${visible.length} largest of ${tiles.length} runs.`
      : `${tiles.length} ${tiles.length === 1 ? "run" : "runs"} in this file. Each prompt grew one plant.`;
  el("sortOrder").setAttribute("aria-pressed", String(!largestFirst));
  el("sortSize").setAttribute("aria-pressed", String(largestFirst));

  const gallery = el("gallery");
  gallery.replaceChildren();
  for (const tile of visible) {
    const button = document.createElement("button");
    button.className = "tile";
    const caption = document.createElement("span");
    const detail = document.createElement("small");
    if (tile.drawn === null) {
      button.disabled = true;
      caption.textContent = tile.id;
      detail.textContent = `too large to draw (${tile.reason})`;
    } else {
      const thumb = document.createElement("canvas");
      paint(thumb, tile.drawn.pixels, season);
      thumb.setAttribute("role", "img");
      thumb.setAttribute("aria-label", tile.drawn.traits.title);
      caption.textContent = tile.drawn.traits.title;
      detail.textContent = `${tile.id} · ${tile.drawn.traits.steps} steps`;
      button.append(thumb);
      button.addEventListener("click", () => open(tile));
    }
    button.append(caption, detail);
    gallery.append(button);
  }
}

/** Draw every run of a file, show the largest as the piece, the rest as a garden. */
export function showRuns(set: RunSet): void {
  adapter = set.adapter;
  tiles = set.runs.map((run, position) => {
    try {
      const signals = extractSignals(run.spans);
      return { id: run.id, position, size: signals.nodes.length, drawn: { signals, pixels: render(signals, "growth", DEFAULT_SEASON), traits: describeTraits(signals) }, reason: "" };
    } catch (error) {
      if (!(error instanceof SpanartError)) throw error;
      return { id: run.id, position, size: run.spans.length, drawn: null, reason: error.code };
    }
  });
  const drawable = tiles.filter((tile) => tile.drawn !== null);
  if (drawable.length === 0) {
    el("gallerySection").hidden = true;
    setStatus("status", tiles.length === 0 ? "No agent run found in this file." : `No run in this file could be drawn (${tiles[0]!.reason}).`, true);
    return;
  }
  draw();
  el("gallerySection").hidden = tiles.length < 2;
  open(drawable.reduce((best, tile) => (tile.size > best.size ? tile : best)));
  setStatus("status", `${drawable.length} of ${tiles.length} ${tiles.length === 1 ? "run" : "runs"} drawn. Nothing left your browser.`);
}

export function hideGallery(): void {
  el("gallerySection").hidden = true;
}

export function wireGallery(): void {
  el("sortOrder").addEventListener("click", () => {
    largestFirst = false;
    draw();
  });
  el("sortSize").addEventListener("click", () => {
    largestFirst = true;
    draw();
  });
  el("downloadGarden").addEventListener("click", async () => {
    const drawable = tiles.filter((tile) => tile.drawn !== null);
    const plants = [...drawable]
      .sort((a, b) => b.size - a.size)
      .slice(0, MAX_GARDEN_PLANTS)
      .sort((a, b) => a.position - b.position)
      .map((tile) => ({ pixels: tile.drawn!.pixels, traits: tile.drawn!.traits }));
    download("spanart-garden.png", await canvasBlob(await drawGarden(plants, drawable.length, seasonOf(DEFAULT_SEASON))));
    count("garden");
  });
}
