// The page. Everything happens here, in the browser: the file is streamed, reduced to
// signals and drawn without a single request carrying any of it.

import { decodeGarden, decodePiece } from "../codec";
import { SpanartError } from "../errors";
import { RunReader, type RunSet } from "../input";
import { verifyPiece } from "../manifest";
import { seasonOf } from "../render";
import { count, el, report, setStatus } from "./dom";
import { hideGallery, showGarden, showRuns, wireGallery } from "./gallery";
import { showPiece, wirePieceView } from "./piece-view";
import { wirePosterView } from "./poster-view";
import { openProfile } from "./profile-view";
import { showShowcase } from "./showcase";

/** Largest file read. The biggest real session log measured was about 100 MB. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;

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

async function openStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  setStatus("status", "Reading…");
  el("readNote").textContent = "";
  try {
    showRuns(await readRunsFromStream(stream));
  } catch (error) {
    report("status", error);
  }
}

/** A dropped or picked file replaces whatever link the page was opened with. */
function clearLink(): void {
  history.replaceState(null, "", location.pathname + location.search);
}

async function openFile(file: File): Promise<void> {
  if (file.size > MAX_FILE_BYTES) {
    setStatus("status", `This file is ${Math.round(file.size / 1e6)} MB; the limit is ${MAX_FILE_BYTES / (1024 * 1024)} MB.`, true);
    return;
  }
  count("file_read");
  clearLink();
  await openStream(file.stream());
}

function openLink(): void {
  const gardenMatch = /^#g=(.+)$/.exec(location.hash);
  if (gardenMatch !== null) {
    try {
      showGarden(decodeGarden(gardenMatch[1]!));
      el("pieceSection").scrollIntoView({ block: "start" });
      count("link_opened");
    } catch (error) {
      report("status", error);
    }
    return;
  }
  const match = /^#s=(.+)$/.exec(location.hash);
  if (match === null) return;
  try {
    const ref = decodePiece(match[1]!);
    showPiece({ ...ref, season: seasonOf(ref.season).id, adapter: "unknown (opened from a link)", label: "Opened from a link", origin: "link" });
    hideGallery();
    setStatus("status", "");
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
    if (mismatches.length === 0) setStatus("verifyStatus", "Verified: these signals and this season reproduce the piece.");
    else setStatus("verifyStatus", `Does not match: ${mismatches.map((line) => line.split(":")[0]).join(", ")}.`, true);
  } catch (error) {
    // Malformed JSON or a manifest of the wrong shape: an input problem, reported as such.
    if (error instanceof SpanartError) setStatus("verifyStatus", error.message, true);
    else if (error instanceof SyntaxError || (error as Error).name === "ZodError") setStatus("verifyStatus", "These files are not a valid manifest and signals.", true);
    else throw error;
  }
}

function wireFileInputs(): void {
  const fileInput = el<HTMLInputElement>("file");
  el("pick").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void openFile(file);
  });
  el("sample").addEventListener("click", async () => {
    count("sample");
    const response = await fetch("./sample.jsonl");
    if (!response.ok || response.body === null) {
      setStatus("status", "The sample could not be loaded.", true);
      return;
    }
    clearLink();
    await openStream(response.body);
  });

  // The whole page is a drop target. dragenter and dragleave fire for every child element,
  // so the overlay follows a depth counter rather than single events.
  const overlay = el("dragOverlay");
  let depth = 0;
  const carriesFile = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
  window.addEventListener("dragenter", (event) => {
    if (!carriesFile(event)) return;
    depth += 1;
    overlay.hidden = false;
  });
  window.addEventListener("dragleave", (event) => {
    if (!carriesFile(event)) return;
    depth = Math.max(0, depth - 1);
    overlay.hidden = depth > 0 ? false : true;
  });
  window.addEventListener("dragover", (event) => {
    if (carriesFile(event)) event.preventDefault();
  });
  window.addEventListener("drop", (event) => {
    if (!carriesFile(event)) return;
    event.preventDefault();
    depth = 0;
    overlay.hidden = true;
    const file = event.dataTransfer?.files[0];
    if (file) void openFile(file);
  });

  const verifyInput = el<HTMLInputElement>("verifyFiles");
  verifyInput.addEventListener("change", () => void verifyFiles([...(verifyInput.files ?? [])]));
}

showShowcase();
wirePieceView();
wirePosterView();
wireGallery();
wireFileInputs();
window.addEventListener("hashchange", openLink);
// A profile in the address comes first; a piece or a garden in the fragment otherwise.
if (!openProfile()) openLink();
