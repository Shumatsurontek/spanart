import type { GardenRef } from "../codec";
import { type Poster, type PosterKind, POSTER_HEIGHT, POSTER_WIDTH, PRINT_SCALE, composePoster } from "../poster";
import { encodePng } from "../render/png";
import { ORDER_URL, SHIP_TO } from "./config";
import { count, download, el, report, setStatus } from "./dom";
import { type Shipping, placeOrder, posterPrice, resumeOrder } from "./order";
import { foundWallets, watchWallets } from "./wallet";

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
/** One order at a time: a second click while the wallet is open must not start another. */
let ordering = false;

function shownPoster(): ShownPoster {
  if (current === null) throw new Error("assertion failed: a poster is shown before its buttons are used");
  return current;
}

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
    const open = ORDER_URL !== "";
    el("posterNote").textContent = open ? "" : `Prints open soon. What you see is exactly what would be printed (${poster.digest.slice(0, 12)}…).`;
    const orderButton = el<HTMLButtonElement>("orderPrint");
    orderButton.hidden = !open;
    if (open) orderButton.textContent = `Order the print · ${posterPrice(garden).usdc} USDC`;
    el("orderForm").hidden = true;
    setStatus("posterStatus", "");
    el("posterSection").hidden = false;
    el("posterSection").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    report("pieceStatus", error);
  }
}

/** Open the order form: where it ships, which wallet pays, and what leaves the browser. */
function openOrderForm(): void {
  const { garden } = shownPoster();
  const price = posterPrice(garden);
  const wallets = foundWallets();
  const walletChoice = el<HTMLSelectElement>("orderWallet");
  walletChoice.replaceChildren(...wallets.map((wallet, index) => new Option(wallet.name, String(index))));
  el("walletField").hidden = wallets.length < 2;

  const pay = el<HTMLButtonElement>("payOrder");
  pay.textContent = `Pay ${price.usdc} USDC`;
  pay.disabled = wallets.length === 0;
  // This is the only moment anything about a run leaves the browser, and the buyer is told
  // so before the button that does it.
  el("orderTerms").textContent =
    wallets.length === 0
      ? "No wallet was found in this browser. The print is paid in USDC on Base: install a wallet extension, or open this page in the browser of your wallet app."
      : `${price.usdc} USDC on Base, delivery included, paid from your wallet straight to us. Ordering sends our server the shape of these runs, so it can redraw this exact poster, and your address, which goes to the printer and is deleted from our side once they have it. A payment on Base cannot be reversed by your bank; refunds are made by hand.`;
  el("orderForm").hidden = false;
  const first = el<HTMLFormElement>("orderForm").elements.namedItem("name");
  if (first instanceof HTMLInputElement) first.focus();
}

async function submitOrder(form: HTMLFormElement): Promise<void> {
  if (ordering) return;
  const { garden, kind, poster } = shownPoster();
  const fields = new FormData(form);
  const text = (name: string) => String(fields.get(name) ?? "").trim();
  const wallet = foundWallets()[Number(text("wallet") || "0")];
  if (wallet === undefined) throw new Error("assertion failed: the pay button is disabled without a wallet");
  const shipping: Shipping = { name: text("name"), line1: text("line1"), line2: text("line2"), city: text("city"), postalCode: text("postalCode"), country: text("country"), email: text("email") };

  ordering = true;
  el<HTMLButtonElement>("payOrder").disabled = true;
  try {
    // Once a payment has left the wallet, the form goes: paying again would be a second order.
    if ((await placeOrder(garden, kind, poster, shipping, wallet, "posterStatus")) === "sent") form.hidden = true;
  } finally {
    ordering = false;
    el<HTMLButtonElement>("payOrder").disabled = false;
  }
}

export function wirePosterView(): void {
  // A page that sells nothing has no business asking which wallets are installed.
  if (ORDER_URL !== "") watchWallets();
  el<HTMLSelectElement>("orderCountry").replaceChildren(...SHIP_TO.map(([code, name]) => new Option(name, code)));
  el("orderPrint").addEventListener("click", openOrderForm);
  el<HTMLFormElement>("orderForm").addEventListener("submit", (event) => {
    // The browser has already checked the required fields.
    event.preventDefault();
    void submitOrder(event.currentTarget as HTMLFormElement);
  });
  el("downloadPoster").addEventListener("click", () => {
    download("spanart-poster.png", pngBlob(shownPoster().poster, PREVIEW_DOWNLOAD_SCALE));
    count("poster");
  });
  // An order left in progress by a reload or a closed tab.
  void resumeOrder("status");
}
