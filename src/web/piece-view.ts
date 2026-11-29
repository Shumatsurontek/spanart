import { canonicalSignals } from "../canonical";
import { pieceImage } from "../manifest";
import { type Grammar, isFrozen } from "../render";
import { encodeGif } from "../render/gif";
import { encodePng } from "../render/png";
import { drawCard, traitRows } from "./card";
import { WAITLIST_URL } from "./config";
import { canvasBlob, count, download, el, report, setStatus } from "./dom";
import { grow } from "./paint";
import { showPoster } from "./poster-view";
import { type Rendered, type Shown, permalink, renderShown } from "./state";

const PNG_SCALE = 16;
const GIF_SCALE = 8;
/** Hundredths of a second: about 3 s of growth over 48 frames, then a 3 s hold. */
const GIF_FRAME_DELAY = 6;
const GIF_HOLD_DELAY = 300;

const KICKER: Record<Shown["origin"], string> = {
  yours: "Your piece",
  link: "A piece someone grew",
  garden: "From this garden",
  example: "An example",
};

let current: Rendered | null = null;

function shownPiece(): Rendered {
  if (current === null) throw new Error("assertion failed: a piece is shown before its buttons are used");
  return current;
}

function fileBlob(bytes: Uint8Array, type: string): Blob {
  return new Blob([new Uint8Array(bytes)], { type });
}

export function showPiece(shown: Shown): void {
  const rendered = renderShown(shown);
  current = rendered;
  const { piece, traits, season } = rendered;

  const art = el<HTMLCanvasElement>("art");
  art.setAttribute("aria-label", `${traits.title}, drawn as a ${shown.grammar === "growth" ? "plant" : "tablet"}`);
  grow(art, rendered.trace, season);

  el("pieceKicker").textContent = KICKER[shown.origin];
  el("title").textContent = traits.title;
  // An open season can still change its look; a frozen one never will.
  el("subtitle").textContent = `${shown.label} · season ${shown.season}${isFrozen(shown.season) ? "" : " (preview: its look may still change)"}`;

  const chips = el("traits");
  chips.replaceChildren();
  const rows = traitRows(traits);
  // A lone plant has nothing to be compared with.
  if (shown.among !== undefined && shown.among.total > 1) {
    const { sameSize, total } = shown.among;
    rows.push(["In this garden", `${sameSize === 1 ? `the only ${traits.size}` : `one of ${sameSize} ${traits.size}s`} among ${total.toLocaleString("en")} plants`]);
  }
  for (const [name, value] of rows) {
    const chip = document.createElement("li");
    const label = document.createElement("b");
    label.textContent = name;
    chip.append(label, value);
    chips.append(chip);
  }
  el("manifest").textContent = JSON.stringify(piece.manifest, null, 2);
  el("grammarGrowth").setAttribute("aria-pressed", String(shown.grammar === "growth"));
  el("grammarQuilt").setAttribute("aria-pressed", String(shown.grammar === "quilt"));
  el("makeYours").hidden = shown.origin !== "link";
  el("mint").hidden = WAITLIST_URL === "" || (shown.origin !== "yours" && shown.origin !== "garden");
  setStatus("pieceStatus", "");

  // A run too large for a link still draws; it just cannot be shared as one.
  const postX = el<HTMLAnchorElement>("postX");
  const copy = el<HTMLButtonElement>("copyLink");
  try {
    const url = permalink(shown);
    const text = `My agent run grew into "${traits.title}".`;
    postX.href = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
    postX.hidden = false;
    copy.disabled = false;
  } catch (error) {
    postX.hidden = true;
    copy.disabled = true;
    report("pieceStatus", error);
  }
  el("pieceSection").hidden = false;
}

function setGrammar(grammar: Grammar): void {
  if (current !== null) showPiece({ ...current.shown, grammar });
}

export function wirePieceView(): void {
  el("grammarGrowth").addEventListener("click", () => setGrammar("growth"));
  el("grammarQuilt").addEventListener("click", () => setGrammar("quilt"));
  el("replay").addEventListener("click", () => {
    const { trace, season } = shownPiece();
    grow(el<HTMLCanvasElement>("art"), trace, season);
  });

  el("copyLink").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(permalink(shownPiece().shown));
      setStatus("pieceStatus", "Link copied. It redraws this exact piece for anyone who opens it.");
      count("link_copied");
    } catch (error) {
      // The clipboard can be refused by the browser; that is not a bug of ours.
      if (error instanceof DOMException) setStatus("pieceStatus", "The browser refused clipboard access. Use Post on X or a download instead.", true);
      else report("pieceStatus", error);
    }
  });
  el("postX").addEventListener("click", () => count("post_x"));

  el("downloadPng").addEventListener("click", () => {
    download("spanart.png", fileBlob(encodePng(pieceImage(shownPiece().piece), PNG_SCALE), "image/png"));
    count("png");
  });
  el("downloadGif").addEventListener("click", () => {
    const { trace, season } = shownPiece();
    const gif = encodeGif(trace, { grid: season.grid, palette: season.palette, scale: GIF_SCALE, frameDelay: GIF_FRAME_DELAY, holdDelay: GIF_HOLD_DELAY });
    download("spanart.gif", fileBlob(gif, "image/gif"));
    count("gif");
  });
  el("downloadCard").addEventListener("click", async () => {
    download("spanart-card.png", await canvasBlob(await drawCard(shownPiece())));
    count("card");
  });
  el("posterPiece").addEventListener("click", () => {
    const { shown } = shownPiece();
    showPoster({ season: shown.season, pieces: [shown.signals] }, "session");
  });
  el("downloadSignals").addEventListener("click", () => {
    download("signals.json", new Blob([canonicalSignals(shownPiece().shown.signals)], { type: "application/json" }));
  });
  el("downloadManifest").addEventListener("click", () => {
    download("manifest.json", new Blob([`${JSON.stringify(shownPiece().piece.manifest, null, 2)}\n`], { type: "application/json" }));
  });

  const mint = el<HTMLAnchorElement>("mint");
  mint.href = WAITLIST_URL;
  mint.addEventListener("click", () => count("mint_click"));
}
