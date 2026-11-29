import type { GardenRef } from "../codec";
import { type Poster, type PosterKind, POSTER_HEIGHT, POSTER_WIDTH, PRINT_SCALE, composePoster } from "../poster";
import { encodePng } from "../render/png";
import { ORDER_URL } from "./config";
import { count, download, el, report, setStatus } from "./dom";

/** The free download is the poster at a third of print definition. */
const PREVIEW_DOWNLOAD_SCALE = 2;
const CM_PER_INCH = 2.54;
const PRINT_WIDTH_CM = 30;

interface ShownPoster {
  garden: GardenRef;
  kind: PosterKind;
  poster: Poster;
}

let current: ShownPoster | null = null;
let previewUrl: string | null = null;

function pngBlob(poster: Poster, scale: number): Blob {
  return new Blob([new Uint8Array(encodePng(poster.image, scale))], { type: "image/png" });
}

/** Compose the poster exactly as it would be printed, and show it. */
export function showPoster(garden: GardenRef, kind: PosterKind): void {
  try {
    const poster = composePoster(garden, kind);
    current = { garden, kind, poster };
    if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(pngBlob(poster, 1));
    const image = el<HTMLImageElement>("posterImage");
    image.src = previewUrl;
    image.alt = poster.plants === 1 ? "Poster of this plant" : `Poster of ${poster.plants} plants`;

    const dpi = Math.round((POSTER_WIDTH * PRINT_SCALE) / (PRINT_WIDTH_CM / CM_PER_INCH));
    el("posterTitle").textContent = poster.plants === 1 ? "This plant, on your wall" : "This garden, on your wall";
    el("posterDetail").textContent = `30 × 40 cm · ${poster.plants} ${poster.plants === 1 ? "plant" : "plants"} · ${POSTER_WIDTH * PRINT_SCALE} × ${POSTER_HEIGHT * PRINT_SCALE} px, about ${dpi} dpi`;
    el("posterNote").textContent =
      ORDER_URL === ""
        ? `Prints open soon. What you see is exactly what would be printed (${poster.digest.slice(0, 12)}…).`
        : "Ordering sends the shape of these runs to our server, so it can redraw this exact poster for the printer. Your address goes to the payment and print providers only.";
    el("orderPrint").hidden = ORDER_URL === "";
    setStatus("posterStatus", "");
    el("posterSection").hidden = false;
    el("posterSection").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    report("pieceStatus", error);
  }
}

export function wirePosterView(): void {
  el("downloadPoster").addEventListener("click", () => {
    if (current === null) throw new Error("assertion failed: a poster is shown before its buttons are used");
    download("spanart-poster.png", pngBlob(current.poster, PREVIEW_DOWNLOAD_SCALE));
    count("poster");
  });
}

/** The poster on screen, for the order flow. */
export function shownPoster(): ShownPoster | null {
  return current;
}
