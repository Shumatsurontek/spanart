// The page. Everything happens here, in the browser: the file is streamed, reduced to
// signals and drawn without a single request carrying any of it.

import { canonicalSignals } from "../canonical";
import { decodePiece, encodePiece } from "../codec";
import { SpanartError } from "../errors";
import { RunReader, type RunSet } from "../input";
import { type Piece, buildPiece, pieceImage, verifyPiece } from "../manifest";
import { DEFAULT_SEASON, type Grammar, isFrozen, seasonOf } from "../render";
import { encodePng } from "../render/png";
import { type RunSignals, extractSignals } from "../signals";
import { type Traits, describeTraits } from "../traits";
import { COUNTER_URL, SITE_NAME, WAITLIST_URL } from "./config";

/** Largest file read. The biggest real session log measured was about 100 MB. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** Tiles drawn in the gallery; a long session has thousands of turns. */
const MAX_GALLERY = 300;
const PNG_SCALE = 16;
const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const CARD_ART_SCALE = 8;
/** Adapter recorded for a piece opened from a link: the link carries signals, not their origin. */
const LINK_ADAPTER = "unknown (opened from a link)";

interface Shown {
  signals: RunSignals;
  season: number;
  adapter: string;
  label: string;
}

let shown: Shown | null = null;
let grammar: Grammar = "growth";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`assertion failed: #${id} is in index.html`);
  return node as T;
}

function count(event: "file_read" | "sample" | "link_opened" | "png" | "card" | "link_copied" | "mint_click"): void {
  if (COUNTER_URL !== "") navigator.sendBeacon(`${COUNTER_URL}?e=${event}`);
}

function setStatus(id: string, text: string, isError = false): void {
  const node = el(id);
  node.textContent = text;
  node.classList.toggle("error", isError);
}

/** Operating errors become a message; anything else is a bug and must stay loud. */
function report(statusId: string, error: unknown): void {
  if (error instanceof SpanartError) {
    setStatus(statusId, error.message, true);
    return;
  }
  setStatus(statusId, "Something broke on our side. The console has the details.", true);
  throw error;
}

function paint(canvas: HTMLCanvasElement, piece: Piece): void {
  const { pixels, width, height, palette } = pieceImage(piece);
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("assertion failed: 2d canvas is available");
  const image = context.createImageData(width, height);
  for (let i = 0; i < pixels.length; i++) {
    const [r, g, b] = palette[pixels[i]!]!;
    image.data.set([r, g, b, 255], i * 4);
  }
  context.putImageData(image, 0, 0);
}

function download(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function traitRows(traits: Traits): [string, string][] {
  return [
    ["Steps", String(traits.steps)],
    ["Scars", String(traits.scars)],
    ["Regrowth", String(traits.regrowth)],
    ["Canopy", traits.canopy],
    ["Branches", String(traits.branches)],
  ];
}

function currentPiece(): { piece: Piece; traits: Traits; shown: Shown } {
  if (shown === null) throw new Error("assertion failed: a piece is shown before its buttons are used");
  return { piece: buildPiece(shown.signals, { season: shown.season, grammar, adapter: shown.adapter }), traits: describeTraits(shown.signals), shown };
}

function showPiece(next: Shown, fromLink: boolean): void {
  shown = next;
  const { piece, traits } = currentPiece();
  paint(el<HTMLCanvasElement>("art"), piece);
  el("title").textContent = traits.title;
  // An open season can still change its look; a frozen one never will.
  el("subtitle").textContent = `${next.label} · season ${next.season}${isFrozen(next.season) ? "" : " (preview: its look may still change)"}`;
  el("pieceHeading").textContent = fromLink ? "A piece someone grew" : "Your piece";

  const list = el("traits");
  list.replaceChildren();
  for (const [name, value] of traitRows(traits)) {
    const term = document.createElement("dt");
    term.textContent = name;
    const detail = document.createElement("dd");
    detail.textContent = value;
    list.append(term, detail);
  }
  el("manifest").textContent = JSON.stringify(piece.manifest, null, 2);
  el("grammarGrowth").setAttribute("aria-pressed", String(grammar === "growth"));
  el("grammarQuilt").setAttribute("aria-pressed", String(grammar === "quilt"));
  el("legend").hidden = grammar !== "growth";
  el("makeYours").hidden = !fromLink;
  el("mint").hidden = WAITLIST_URL === "" || fromLink;
  el("pieceSection").hidden = false;
}

function drawCard(piece: Piece, traits: Traits): HTMLCanvasElement {
  const card = document.createElement("canvas");
  card.width = CARD_WIDTH;
  card.height = CARD_HEIGHT;
  const context = card.getContext("2d");
  if (context === null) throw new Error("assertion failed: 2d canvas is available");
  const art = document.createElement("canvas");
  paint(art, piece);

  const artSide = seasonOf(piece.manifest.season).grid * CARD_ART_SCALE;
  const margin = (CARD_HEIGHT - artSide) / 2;
  context.fillStyle = "#0b0c1e";
  context.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  context.imageSmoothingEnabled = false;
  context.drawImage(art, margin, margin, artSide, artSide);

  const left = margin * 2 + artSide;
  context.textBaseline = "top";
  context.fillStyle = "#f6f4ff";
  context.font = "600 44px ui-monospace, Menlo, Consolas, monospace";
  context.fillText(traits.title, left, margin + 8, CARD_WIDTH - left - margin);
  context.font = "26px ui-monospace, Menlo, Consolas, monospace";
  let y = margin + 96;
  for (const [name, value] of traitRows(traits)) {
    context.fillStyle = "#8f93c9";
    context.fillText(name, left, y);
    context.fillStyle = "#f6f4ff";
    context.fillText(value, left + 200, y);
    y += 44;
  }
  context.fillStyle = "#ffb347";
  context.fillText(`${SITE_NAME} · ${location.host}`, left, CARD_HEIGHT - margin - 64, CARD_WIDTH - left - margin);
  context.fillStyle = "#8f93c9";
  context.font = "20px ui-monospace, Menlo, Consolas, monospace";
  context.fillText(piece.manifest.pixelsDigest.slice(0, 18), left, CARD_HEIGHT - margin - 26);
  return card;
}

async function readRunsFromStream(stream: ReadableStream<Uint8Array>): Promise<RunSet> {
  const reader = new RunReader();
  const chunks = stream.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  for (;;) {
    const { done, value } = await chunks.read();
    if (done) break;
    const parts = (carry + decoder.decode(value, { stream: true })).split("\n");
    carry = parts.pop() ?? "";
    for (const line of parts) reader.push(line);
  }
  reader.push(carry + decoder.decode());
  return reader.finish();
}

function showRuns(set: RunSet): void {
  const tiles: { id: string; spans: number; signals: RunSignals | null; reason: string }[] = set.runs.map((run) => {
    try {
      return { id: run.id, spans: run.spans.length, signals: extractSignals(run.spans), reason: "" };
    } catch (error) {
      if (!(error instanceof SpanartError)) throw error;
      return { id: run.id, spans: run.spans.length, signals: null, reason: error.code };
    }
  });
  const drawable = tiles.filter((tile) => tile.signals !== null);
  if (drawable.length === 0) {
    setStatus("status", tiles.length === 0 ? "No agent run found in this file." : `No run could be drawn (${tiles[0]!.reason}).`, true);
    return;
  }

  // The gallery keeps file order; when there are too many turns, the largest are kept.
  const kept = new Set([...tiles].sort((a, b) => b.spans - a.spans).slice(0, MAX_GALLERY));
  const visible = tiles.filter((tile) => kept.has(tile));
  el("galleryNote").textContent =
    visible.length < tiles.length
      ? `Showing the ${visible.length} largest of ${tiles.length} runs.`
      : `${tiles.length} ${tiles.length === 1 ? "run" : "runs"} in this file. Pick one.`;

  const gallery = el("gallery");
  gallery.replaceChildren();
  for (const tile of visible) {
    const button = document.createElement("button");
    const caption = document.createElement("span");
    if (tile.signals === null) {
      button.disabled = true;
      caption.textContent = `${tile.id}: too large to draw (${tile.reason})`;
    } else {
      const signals = tile.signals;
      const thumb = document.createElement("canvas");
      paint(thumb, buildPiece(signals, { season: DEFAULT_SEASON, grammar: "growth", adapter: set.adapter }));
      caption.textContent = `${tile.id} · ${describeTraits(signals).title}`;
      button.append(thumb);
      button.addEventListener("click", () => {
        showPiece({ signals, season: DEFAULT_SEASON, adapter: set.adapter, label: tile.id }, false);
        el("pieceSection").scrollIntoView({ behavior: "smooth" });
      });
    }
    button.append(caption);
    gallery.append(button);
  }
  el("gallerySection").hidden = set.runs.length < 2;

  const largest = drawable.reduce((best, tile) => (tile.signals!.nodes.length > best.signals!.nodes.length ? tile : best));
  showPiece({ signals: largest.signals!, season: DEFAULT_SEASON, adapter: set.adapter, label: largest.id }, false);
  setStatus("status", `${drawable.length} of ${tiles.length} runs drawn. Nothing left your browser.`);
}

async function openStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  setStatus("status", "Reading…");
  try {
    showRuns(await readRunsFromStream(stream));
  } catch (error) {
    report("status", error);
  }
}

async function openFile(file: File): Promise<void> {
  if (file.size > MAX_FILE_BYTES) {
    setStatus("status", `This file is ${Math.round(file.size / 1e6)} MB; the limit is ${MAX_FILE_BYTES / (1024 * 1024)} MB.`, true);
    return;
  }
  count("file_read");
  history.replaceState(null, "", location.pathname + location.search);
  await openStream(file.stream());
}

function openLink(): void {
  const match = /^#s=(.+)$/.exec(location.hash);
  if (match === null) return;
  try {
    const ref = decodePiece(match[1]!);
    grammar = ref.grammar;
    showPiece({ signals: ref.signals, season: seasonOf(ref.season).id, adapter: LINK_ADAPTER, label: "Opened from a link" }, true);
    setStatus("status", "");
    el("gallerySection").hidden = true;
    count("link_opened");
  } catch (error) {
    report("status", error);
  }
}

async function verifyFiles(files: File[]): Promise<void> {
  if (files.length !== 2) {
    setStatus("verifyStatus", "Pick exactly two files: manifest.json and signals.json.", true);
    return;
  }
  try {
    const parsed = await Promise.all(files.map(async (file) => JSON.parse(await file.text()) as Record<string, unknown>));
    const manifest = parsed.find((value) => "protocol" in value);
    const signals = parsed.find((value) => "nodes" in value);
    if (manifest === undefined || signals === undefined) {
      setStatus("verifyStatus", "One file must be a manifest and the other its signals.", true);
      return;
    }
    const mismatches = verifyPiece(manifest, signals);
    if (mismatches.length === 0) setStatus("verifyStatus", "Verified: these signals and this renderer reproduce the piece.");
    else setStatus("verifyStatus", `Does not match: ${mismatches.map((line) => line.split(":")[0]).join(", ")}.`, true);
  } catch (error) {
    // Malformed JSON or a manifest of the wrong shape: an input problem, reported as such.
    if (error instanceof SpanartError || error instanceof SyntaxError || (error as Error).name === "ZodError") {
      setStatus("verifyStatus", "These files are not a valid manifest and signals.", true);
      return;
    }
    throw error;
  }
}

function wire(): void {
  const drop = el("drop");
  const fileInput = el<HTMLInputElement>("file");
  el("pick").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void openFile(file);
  });
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    const file = event.dataTransfer?.files[0];
    if (file) void openFile(file);
  });
  el("sample").addEventListener("click", async () => {
    count("sample");
    const response = await fetch("./sample.jsonl");
    if (!response.ok || response.body === null) {
      setStatus("status", "The sample could not be loaded.", true);
      return;
    }
    history.replaceState(null, "", location.pathname + location.search);
    await openStream(response.body);
  });

  for (const [id, value] of [["grammarGrowth", "growth"], ["grammarQuilt", "quilt"]] as const) {
    el(id).addEventListener("click", () => {
      grammar = value;
      if (shown !== null) showPiece(shown, !el("makeYours").hidden);
    });
  }
  el("downloadPng").addEventListener("click", () => {
    const { piece } = currentPiece();
    download("spanart.png", new Blob([new Uint8Array(encodePng(pieceImage(piece), PNG_SCALE))], { type: "image/png" }));
    count("png");
  });
  el("downloadCard").addEventListener("click", () => {
    const { piece, traits } = currentPiece();
    drawCard(piece, traits).toBlob((blob) => {
      if (blob === null) throw new Error("assertion failed: a canvas encodes to PNG");
      download("spanart-card.png", blob);
    }, "image/png");
    count("card");
  });
  el("copyLink").addEventListener("click", async () => {
    try {
      const { shown: current } = currentPiece();
      const url = `${location.origin}${location.pathname}#s=${encodePiece({ signals: current.signals, season: current.season, grammar })}`;
      await navigator.clipboard.writeText(url);
      setStatus("status", "Link copied. It redraws this piece for anyone who opens it.");
      count("link_copied");
    } catch (error) {
      report("status", error);
    }
  });
  el("downloadSignals").addEventListener("click", () => {
    download("signals.json", new Blob([canonicalSignals(currentPiece().shown.signals)], { type: "application/json" }));
  });
  el("downloadManifest").addEventListener("click", () => {
    download("manifest.json", new Blob([`${JSON.stringify(currentPiece().piece.manifest, null, 2)}\n`], { type: "application/json" }));
  });
  const mint = el<HTMLAnchorElement>("mint");
  mint.href = WAITLIST_URL;
  mint.addEventListener("click", () => count("mint_click"));

  const verifyInput = el<HTMLInputElement>("verifyFiles");
  verifyInput.addEventListener("change", () => void verifyFiles([...(verifyInput.files ?? [])]));

  window.addEventListener("hashchange", openLink);
  openLink();
}

wire();
