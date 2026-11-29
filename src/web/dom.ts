import { SpanartError } from "../errors";
import { COUNTER_URL } from "./config";

export function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`assertion failed: #${id} is in index.html`);
  return node as T;
}

export type CountedEvent = "file_read" | "sample" | "link_opened" | "png" | "gif" | "card" | "poster" | "order_click" | "order_paid" | "link_copied" | "post_x" | "mint_click";

/** Sends the event name and nothing else. Off unless the deployer set an endpoint. */
export function count(event: CountedEvent): void {
  if (COUNTER_URL !== "") navigator.sendBeacon(`${COUNTER_URL}?e=${event}`);
}

export function setStatus(id: string, text: string, isError = false): void {
  const node = el(id);
  node.textContent = text;
  node.classList.toggle("error", isError);
}

/** Operating errors become a message; anything else is a bug and must stay loud. */
export function report(statusId: string, error: unknown): void {
  if (error instanceof SpanartError) {
    setStatus(statusId, error.message, true);
    return;
  }
  setStatus(statusId, "Something broke on our side. The console has the details.", true);
  throw error;
}

export function download(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("assertion failed: 2d canvas is available");
  return context;
}

export function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob === null ? reject(new Error("assertion failed: a canvas encodes to PNG")) : resolve(blob)), "image/png");
  });
}

export function prefersReducedMotion(): boolean {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function rgbCss(color: readonly [number, number, number]): string {
  return `rgb(${color[0]} ${color[1]} ${color[2]})`;
}
