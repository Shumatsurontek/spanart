// The order server: one Cloudflare Worker between the page, Stripe and the printer.
//
//   POST /checkout          the page sends the shape of the runs; we answer a Stripe URL
//   POST /stripe/webhook    Stripe says it is paid; we redraw the poster and send it to print
//   POST /prodigi/callback/:t  the printer reports on an order; a stuck one goes to a person
//   GET  /artwork/:id/:t    the printer fetches the file
//   GET  /admin/attention   paid orders a person has to look at
//
// It never receives a session log, and it stores no name, email or address: those stay
// with Stripe and the printer. It redraws every poster itself from the signals, so what
// is printed is what the buyer previewed and nothing else can be printed.

import { decodeGarden } from "../../src/codec";
import { SpanartError } from "../../src/errors";
import { POSTER_KINDS, PRINT_SCALE, type PosterKind, composePoster } from "../../src/poster";
import { encodePng } from "../../src/render/png";
import type { Deps, Env } from "./env";
import { MAX_FULFIL_ATTEMPTS, type Order, flagAttention, listAttention, loadOrder, saveOrder } from "./orders";
import { createPrintOrder, readPrintOrder } from "./prodigi";
import { type CheckoutSession, ProviderError, createCheckoutSession, sameString, shippingOf, verifyWebhook } from "./stripe";

/** A garden link is at most 60,000 characters; anything much larger is not an order. */
const MAX_CHECKOUT_BYTES = 80_000;
const PAID_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function cors(env: Env): Record<string, string> {
  return { "access-control-allow-origin": env.SITE_ORIGIN, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" };
}

function isPosterKind(value: unknown): value is PosterKind {
  return typeof value === "string" && (POSTER_KINDS as readonly string[]).includes(value);
}

async function checkout(request: Request, env: Env, deps: Deps): Promise<Response> {
  const headers = cors(env);
  if (request.headers.get("origin") !== env.SITE_ORIGIN) return json({ error: "FORBIDDEN_ORIGIN" }, 403, headers);
  const text = await request.text();
  if (text.length > MAX_CHECKOUT_BYTES) return json({ error: "TOO_LARGE" }, 413, headers);

  let body: { garden?: unknown; kind?: unknown };
  try {
    body = JSON.parse(text) as { garden?: unknown; kind?: unknown };
  } catch {
    return json({ error: "BAD_REQUEST" }, 400, headers);
  }
  if (typeof body.garden !== "string" || !isPosterKind(body.kind)) return json({ error: "BAD_REQUEST" }, 400, headers);

  let posterDigest: string;
  try {
    // Decoding validates every signal; composing proves this build can draw the poster.
    posterDigest = composePoster(decodeGarden(body.garden), body.kind).digest;
  } catch (error) {
    if (!(error instanceof SpanartError)) throw error;
    return json({ error: error.code }, 400, headers);
  }

  const order: Order = {
    id: deps.randomId(),
    state: "created",
    garden: body.garden,
    kind: body.kind,
    posterDigest,
    artworkToken: deps.randomId(),
    createdAt: deps.now(),
    attempts: 0,
  };
  await saveOrder(env, order);
  try {
    const session = await createCheckoutSession(env, deps, order.id);
    await saveOrder(env, { ...order, stripeSessionId: session.id });
    return json({ url: session.url, posterDigest }, 200, headers);
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    // Nothing was paid; the unpaid order simply expires.
    return json({ error: "PAYMENT_UNAVAILABLE" }, 502, headers);
  }
}

/** Redraw the poster at print definition, store it, and send it to the printer. */
async function fulfil(env: Env, deps: Deps, order: Order, session: CheckoutSession): Promise<Response> {
  const shipping = shippingOf(session);
  if (shipping === null) {
    await flagAttention(env, order.id, "no_shipping_address", order);
    return json({ received: true }, 200);
  }
  const attempt: Order = { ...order, attempts: order.attempts + 1, stripeSessionId: session.id };
  await saveOrder(env, attempt);
  if (attempt.attempts > MAX_FULFIL_ATTEMPTS) {
    await flagAttention(env, order.id, "too_many_attempts", attempt);
    return json({ received: true }, 200);
  }

  const poster = composePoster(decodeGarden(order.garden), order.kind);
  if (poster.digest !== order.posterDigest) {
    // The renderer changed between payment and print: never print something else than what was sold.
    await flagAttention(env, order.id, "poster_changed", attempt);
    return json({ received: true }, 200);
  }
  await env.ARTWORK.put(`orders/${order.id}.png`, encodePng(poster.image, PRINT_SCALE), { httpMetadata: { contentType: "image/png" } });
  const artworkUrl = `${env.PUBLIC_BASE_URL}/artwork/${order.id}/${order.artworkToken}.png`;

  try {
    const callbackUrl = `${env.PUBLIC_BASE_URL}/prodigi/callback/${env.PRODIGI_CALLBACK_TOKEN}`;
    const print = await createPrintOrder(env, deps, order.id, artworkUrl, callbackUrl, shipping);
    const submitted: Order = { ...attempt, state: "submitted", printOrderId: print.id };
    await saveOrder(env, submitted);
    // The printer took the order but says it will not go on by itself.
    if (print.trouble !== null) await flagAttention(env, order.id, print.trouble, submitted);
    return json({ received: true }, 200);
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    if (error.permanent) {
      // The printer refused this order (an address it cannot ship to, a retired product):
      // replaying it cannot help, so a person takes over.
      await flagAttention(env, order.id, `printer_refused_${error.status}`, attempt);
      return json({ received: true }, 200);
    }
    // A failure answer makes Stripe replay the webhook later; the idempotency key and the
    // attempt counter keep the replays safe and bounded.
    return json({ error: "PRINTER_UNAVAILABLE" }, 503);
  }
}

async function stripeWebhook(request: Request, env: Env, deps: Deps): Promise<Response> {
  const payload = await request.text();
  if (!(await verifyWebhook(payload, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET, deps.now()))) {
    return json({ error: "BAD_SIGNATURE" }, 400);
  }
  const event = JSON.parse(payload) as { type?: string; data?: { object?: CheckoutSession } };
  const session = event.data?.object;
  if (event.type === undefined || !PAID_EVENTS.has(event.type) || session === undefined) return json({ received: true, ignored: true }, 200);
  // A session can complete before a delayed payment method clears; the paid event follows.
  if (session.payment_status !== "paid") return json({ received: true, ignored: true }, 200);

  const orderId = session.metadata?.order_id;
  if (orderId === undefined) return json({ received: true, ignored: true }, 200);
  const order = await loadOrder(env, orderId);
  if (order === null) {
    // Money was taken for an order we no longer hold: a person must refund or rebuild it.
    await flagAttention(env, orderId, "paid_order_missing", null);
    return json({ received: true }, 200);
  }
  if (order.state !== "created") return json({ received: true, already: order.state }, 200);
  return fulfil(env, deps, order, session);
}

/**
 * The printer posts every change of an order's status here. The call is not signed, so
 * nothing in it is believed: the address carries a secret token, and the order is read back
 * from the printer with our own key before anything is concluded. This is where a paid
 * order that will not be printed is caught instead of going unnoticed.
 */
async function prodigiCallback(request: Request, env: Env, deps: Deps, token: string): Promise<Response> {
  if (env.PRODIGI_CALLBACK_TOKEN === "" || !sameString(token, env.PRODIGI_CALLBACK_TOKEN)) return json({ error: "NOT_FOUND" }, 404);
  let printOrderId: unknown;
  try {
    printOrderId = ((await request.json()) as { data?: { order?: { id?: unknown } } }).data?.order?.id;
  } catch {
    return json({ error: "BAD_REQUEST" }, 400);
  }
  if (typeof printOrderId !== "string") return json({ received: true, ignored: true }, 200);

  let state: Awaited<ReturnType<typeof readPrintOrder>>;
  try {
    state = await readPrintOrder(env, deps, printOrderId);
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    // Could not read the order now: answer an error so the delivery is tried again.
    return json({ error: "PRINTER_UNAVAILABLE" }, 503);
  }
  if (state.orderId === null || state.trouble === null) return json({ received: true }, 200);
  const order = await loadOrder(env, state.orderId);
  if (order === null) return json({ received: true, ignored: true }, 200);
  await flagAttention(env, order.id, state.trouble, order);
  return json({ received: true }, 200);
}

async function artwork(env: Env, id: string, token: string): Promise<Response> {
  const order = await loadOrder(env, id);
  if (order === null || !sameString(order.artworkToken, token)) return new Response("not found", { status: 404 });
  const object = await env.ARTWORK.get(`orders/${id}.png`);
  if (object === null) return new Response("not found", { status: 404 });
  return new Response(await object.arrayBuffer(), { headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" } });
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/checkout") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env) });
    if (request.method === "POST") return checkout(request, env, deps);
  }
  if (url.pathname === "/stripe/webhook" && request.method === "POST") return stripeWebhook(request, env, deps);
  const callbackMatch = /^\/prodigi\/callback\/([\w-]+)$/.exec(url.pathname);
  if (callbackMatch !== null && request.method === "POST") return prodigiCallback(request, env, deps, callbackMatch[1]!);
  const artworkMatch = /^\/artwork\/([\w-]+)\/([\w-]+)\.png$/.exec(url.pathname);
  if (artworkMatch !== null && request.method === "GET") return artwork(env, artworkMatch[1]!, artworkMatch[2]!);
  if (url.pathname === "/admin/attention" && request.method === "GET") {
    const presented = request.headers.get("authorization") ?? "";
    if (env.ADMIN_TOKEN === "" || !sameString(presented, `Bearer ${env.ADMIN_TOKEN}`)) return json({ error: "UNAUTHORIZED" }, 401);
    return json({ orders: await listAttention(env) }, 200);
  }
  return json({ error: "NOT_FOUND" }, 404);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, { fetch: (input, init) => fetch(input, init), now: () => Date.now(), randomId: () => crypto.randomUUID() });
  },
};
