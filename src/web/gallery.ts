import type { GardenRef } from "../codec";
import { SpanartError } from "../errors";
import type { RunSet } from "../input";
import { RECAP_SCALE, composeRecap } from "../recap";
import { DEFAULT_SEASON, render, seasonOf } from "../render";
import { encodePng } from "../render/png";
import { type RunSignals, extractSignals } from "../signals";
import { type Traits, describeTraits } from "../traits";
import { count, download, el, report, setStatus } from "./dom";
import { paint } from "./paint";
import { showPiece } from "./piece-view";
import { showPoster } from "./poster-view";
import type { Shown } from "./state";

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

/** A run to show: drawn from its signals, or the reason it could not be. */
interface Entry {
  id: string;
  size: number;
  signals: RunSignals | null;
  reason: string;
}

let tiles: Tile[] = [];
let adapter = "";
let seasonId = DEFAULT_SEASON;
let origin: Shown["origin"] = "yours";
let largestFirst = false;

function open(tile: Tile, scroll: boolean): void {
  if (tile.drawn === null) return;
  const drawn = tiles.filter((other) => other.drawn !== null);
  const sameSize = drawn.filter((other) => other.drawn!.traits.size === tile.drawn!.traits.size).length;
  showPiece({ signals: tile.drawn.signals, season: seasonId, grammar: "growth", adapter, label: tile.id, origin, among: { sameSize, total: drawn.length } });
  if (scroll) el("pieceSection").scrollIntoView({ behavior: "smooth", block: "start" });
}

function draw(): void {
  const season = seasonOf(seasonId);
  // When there are too many runs, the largest are kept; the order toggle then applies to those.
  const kept = [...tiles].sort((a, b) => b.size - a.size).slice(0, MAX_GALLERY);
  const visible = largestFirst ? kept : kept.sort((a, b) => a.position - b.position);
  el("galleryNote").textContent =
    visible.length < tiles.length
      ? `Showing the ${visible.length} largest of ${tiles.length} runs.`
      : `${tiles.length} ${tiles.length === 1 ? "plant" : "plants"}. Each prompt grew one.`;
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
      button.addEventListener("click", () => open(tile, true));
    }
    button.append(caption, detail);
    gallery.append(button);
  }
}

function showEntries(entries: Entry[]): void {
  const season = seasonOf(seasonId);
  tiles = entries.map((entry, position) => ({
    id: entry.id,
    position,
    size: entry.size,
    drawn: entry.signals === null ? null : { signals: entry.signals, pixels: render(entry.signals, "growth", season.id), traits: describeTraits(entry.signals) },
    reason: entry.reason,
  }));
  const drawable = tiles.filter((tile) => tile.drawn !== null);
  if (drawable.length === 0) {
    el("gallerySection").hidden = true;
    setStatus("status", tiles.length === 0 ? "This file was read, but it holds no run that reached a model." : `No run in this file could be drawn (${tiles[0]!.reason}).`, true);
    return;
  }
  draw();
  el("gallerySection").hidden = tiles.length < 2;
  // The largest run opens first; the page stays where the reader is.
  open(drawable.reduce((best, tile) => (tile.size > best.size ? tile : best)), false);
  setStatus("status", `${drawable.length} of ${tiles.length} ${tiles.length === 1 ? "run" : "runs"} drawn. Nothing left your browser.`);
}

/** Draw every run of a file: the largest as the piece, the rest as a garden. */
export function showRuns(set: RunSet): void {
  adapter = set.adapter;
  seasonId = DEFAULT_SEASON;
  origin = "yours";
  el("galleryHeading").textContent = "This session's garden";
  // How the file was read, when that took any interpretation: a wrong reading must be visible.
  el("readNote").textContent = set.notes.join(" ");
  showEntries(
    set.runs.map((run) => {
      try {
        const signals = extractSignals(run.spans);
        return { id: run.id, size: signals.nodes.length, signals, reason: "" };
      } catch (error) {
        if (!(error instanceof SpanartError)) throw error;
        return { id: run.id, size: run.spans.length, signals: null, reason: error.code };
      }
    }),
  );
}

/** Draw a garden opened from a link: many pieces of one season. */
export function showGarden(garden: GardenRef): void {
  adapter = "unknown (opened from a garden link)";
  seasonId = seasonOf(garden.season).id;
  origin = "garden";
  el("galleryHeading").textContent = "A garden";
  el("readNote").textContent = "";
  showEntries(garden.pieces.map((signals, index) => ({ id: `plant ${index + 1}`, size: signals.nodes.length, signals, reason: "" })));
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
  el("cardGarden").addEventListener("click", () => {
    try {
      // The card of what is on screen. It claims no stretch of time: the page cannot know one.
      const pieces = tiles.filter((tile) => tile.drawn !== null).map((tile) => tile.drawn!.signals);
      const recap = composeRecap({ season: seasonId, pieces });
      download("spanart-card.png", new Blob([new Uint8Array(encodePng(recap.image, RECAP_SCALE))], { type: "image/png" }));
      count("card");
    } catch (error) {
      report("status", error);
    }
  });
  el("posterGarden").addEventListener("click", () => {
    const pieces = tiles.filter((tile) => tile.drawn !== null).map((tile) => tile.drawn!.signals);
    // A garden link comes from the command line's month scan; a dropped file is one session.
    showPoster({ season: seasonId, pieces }, origin === "garden" ? "month" : "session");
  });
}
