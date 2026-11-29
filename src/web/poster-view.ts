import { type GardenRef, encodeGarden } from "../codec";
import { SpanartError } from "../errors";
import { type Poster, type PosterKind, POSTER_HEIGHT, POSTER_WIDTH, PRINT_SCALE, composePoster, posterPieces } from "../poster";
import { encodePng } from "../render/png";
import { ORDER_URL } from "./config";
import { count, download, el, report, setStatus } from "./dom";

/** The free download is the poster at a third of print definition. */
const PREVIEW_DOWNLOAD_SCALE = 2;
const CM_PER_INCH = 2.54;
const ORDER_TIMEOUT_MS = 20_000;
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

/**
 * Send the shape of the pieces on this poster to the order server and go to its payment
 * page. This is the only moment anything about a run leaves the browser, and the buyer
 * is told so next to the button.
 */
async function order(): Promise<void> {
  if (current === null) throw new Error("assertion failed: a poster is shown before it is ordered");
  const { garden, kind, poster } = current;
  setStatus("posterStatus", "Preparing your order…");
  try {
    // Only the pieces the poster shows are sent; the server redraws the same sheet from them.
    const payload = { garden: encodeGarden({ season: garden.season, pieces: posterPieces(garden) }), kind };
    const response = await fetch(`${ORDER_URL}/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ORDER_TIMEOUT_MS),
    });
    const answer = (await response.json()) as { url?: unknown; posterDigest?: unknown; error?: unknown };
    if (!response.ok || typeof answer.url !== "string") {
      setStatus("posterStatus", `The order could not be started (${typeof answer.error === "string" ? answer.error : response.status}). Nothing was charged.`, true);
      return;
    }
    if (answer.posterDigest !== poster.digest) {
      // The server would print a different sheet than the one on screen: stop before payment.
      setStatus("posterStatus", "The order server would print a different poster than this preview. Reload the page and try again. Nothing was charged.", true);
      return;
    }
    count("order_click");
    location.assign(answer.url);
  } catch (error) {
    if (error instanceof SpanartError) report("posterStatus", error);
    // A network failure or a timeout: an operating condition, said plainly.
    else if (error instanceof TypeError || (error as Error).name === "TimeoutError") setStatus("posterStatus", "The order server did not answer. Nothing was charged; try again in a moment.", true);
    else throw error;
  }
}

const RETURN_MESSAGE: Record<string, string> = {
  paid: "Thank you, your order is paid. It goes to print as soon as the payment is confirmed.",
  cancelled: "The order was cancelled. Nothing was charged.",
};

/** After Stripe sends the buyer back with ?order=paid or ?order=cancelled. */
function showOrderReturn(): void {
  const params = new URLSearchParams(location.search);
  const message = RETURN_MESSAGE[params.get("order") ?? ""];
  if (message === undefined) return;
  setStatus("status", message);
  params.delete("order");
  const query = params.toString();
  history.replaceState(null, "", `${location.pathname}${query === "" ? "" : `?${query}`}${location.hash}`);
}

export function wirePosterView(): void {
  el("orderPrint").addEventListener("click", (event) => {
    event.preventDefault();
    void order();
  });
  showOrderReturn();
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
