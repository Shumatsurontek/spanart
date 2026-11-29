// The order server: one Cloudflare Worker between the page, the chain and the printer.
//
//   POST /order               the page sends the shape of the runs and a delivery address;
//                             we answer what to pay, to whom, and the message to sign
//   POST /intent              the paying wallet's signature: only its transfer can pay
//   POST /confirm             a transaction hash; we read the chain and, if it pays, print
//   POST /status              where an order stands, for a page that was closed and reopened
//   POST /prodigi/callback/:t the printer reports on an order; a stuck one goes to a person
//   GET  /artwork/:id/:t      the printer fetches the file
//   GET  /admin/...           paid orders a person has to look at
//   scheduled                 finds payments whose page was closed, retries the printer
//
// It holds no wallet key and no contract: buyers pay the merchant's wallet directly, and
// this server only reads the chain. It never receives a session log. The one piece of
// personal data it holds, the delivery address, is encrypted and removed once printed.
// It redraws every poster itself from the signals, so what is printed is what the buyer
// previewed and nothing else can be printed.

import { decodeGarden } from "../../src/codec";
import { SpanartError } from "../../src/errors";
import { POSTER_KINDS, PRINT_SCALE, type PosterKind, composePoster } from "../../src/poster";
import { priceOf } from "../../src/price";
import { encodePng } from "../../src/render/png";
import { type Transfer, type Verdict, chainOf, isAddress, isTxHash, verifyPayment } from "./chain";
import type { Deps, Env } from "./env";
import { MAX_FULFIL_ATTEMPTS, type Order, clearOpen, countTry, listAttention, loadArtwork, loadOrder, nextOpenOrders, noteWalletOrder, persist, saveArtwork, walletOrderIds } from "./orders";
import { createPrintOrder, readPrintOrder } from "./prodigi";
import { ProviderError, type ShippingAddress, sameString } from "./shared";
import { seal, unseal } from "./vault";

/** A garden link is at most 60,000 characters; anything much larger is not an order. */
const MAX_ORDER_BYTES = 90_000;
const MAX_SMALL_BODY_BYTES = 4_000;
/** Log queries made for one order in one sweep. */
const MAX_RANGES_PER_SWEEP = 4;
/** Blocks the sweep leaves to the page before looking itself: about five minutes on Base. */
export const SWEEP_GRACE_BLOCKS = 150n;
const FIELD_LIMITS = { name: 100, line1: 120, line2: 120, city: 80, state: 80, postalCode: 20, email: 200 } as const;

const PRODIGI_SANDBOX = "https://api.sandbox.prodigi.com/";

/**
 * The settings this server cannot run safely without. A wrong one is a deployment mistake,
 * not something a request can fix, so it stops everything before any order is taken.
 */
function chainConfig(env: Env): { token: string; testnet: boolean; minConfirmations: bigint; logRange: bigint } {
  const chain = chainOf(env.CHAIN_ID);
  const whole = (value: string) => /^[1-9]\d{0,6}$/.test(value);
  if (chain === null) throw new Error(`assertion failed: CHAIN_ID ${env.CHAIN_ID} is a chain this server knows`);
  if (!isAddress(env.PAY_TO)) throw new Error("assertion failed: PAY_TO is an address");
  if (!whole(env.MIN_CONFIRMATIONS) || !whole(env.LOG_RANGE_BLOCKS)) throw new Error("assertion failed: MIN_CONFIRMATIONS and LOG_RANGE_BLOCKS are positive whole numbers");
  // Test money must never buy a real print.
  if (chain.testnet && !env.PRODIGI_BASE_URL.startsWith(PRODIGI_SANDBOX)) throw new Error("assertion failed: a test network is used with the printer's sandbox only");
  return { token: chain.token, testnet: chain.testnet, minConfirmations: BigInt(env.MIN_CONFIRMATIONS), logRange: BigInt(env.LOG_RANGE_BLOCKS) };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function cors(env: Env): Record<string, string> {
  return { "access-control-allow-origin": env.SITE_ORIGIN, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" };
}

function isPosterKind(value: unknown): value is PosterKind {
  return typeof value === "string" && (POSTER_KINDS as readonly string[]).includes(value);
}

/** The message the paying wallet signs. Shown by the wallet, so it says what it is for. */
export function orderMessage(order: Pick<Order, "id" | "amountUsdc">): string {
  return `spanart order ${order.id}\n${order.amountUsdc} USDC on Base for one printed poster.`;
}

/** undefined: not acceptable. null: absent, and allowed to be. */
function field(value: unknown, max: number, required: boolean): string | null | undefined {
  if (value === undefined || value === null || value === "") return required ? undefined : null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) return undefined;
  if (trimmed === "") return required ? undefined : null;
  return trimmed;
}

/** A delivery address from untrusted input, or null when it is not one we can ship to. */
function parseShipping(input: unknown, env: Env): ShippingAddress | null {
  if (typeof input !== "object" || input === null) return null;
  const raw = input as Record<string, unknown>;
  const name = field(raw.name, FIELD_LIMITS.name, true);
  const line1 = field(raw.line1, FIELD_LIMITS.line1, true);
  const line2 = field(raw.line2, FIELD_LIMITS.line2, false);
  const city = field(raw.city, FIELD_LIMITS.city, true);
  const state = field(raw.state, FIELD_LIMITS.state, false);
  const postalCode = field(raw.postalCode, FIELD_LIMITS.postalCode, true);
  const email = field(raw.email, FIELD_LIMITS.email, false);
  const country = typeof raw.country === "string" ? raw.country.toUpperCase() : "";
  const allowed = env.ALLOWED_COUNTRIES.split(",").map((code) => code.trim());
  if (!name || !line1 || !city || !postalCode || line2 === undefined || state === undefined || email === undefined) return null;
  if (!allowed.includes(country) || (email !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) return null;
  return { name, email, line1, line2, city, state, postalCode, country };
}

async function readBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  const raw = await request.text();
  if (raw.length > maxBytes) return json({ error: "TOO_LARGE" }, 413);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Falls through to the refusal below.
  }
  return json({ error: "BAD_REQUEST" }, 400);
}

async function createOrder(body: Record<string, unknown>, env: Env, deps: Deps): Promise<Response> {
  if (typeof body.garden !== "string" || !isPosterKind(body.kind)) return json({ error: "BAD_REQUEST" }, 400);
  const shipping = parseShipping(body.shipping, env);
  if (shipping === null) return json({ error: "BAD_ADDRESS" }, 400);

  const { token, testnet } = chainConfig(env);
  let posterDigest: string;
  let price: ReturnType<typeof priceOf>;
  try {
    // Decoding validates every signal; composing proves this build can draw the poster.
    const garden = decodeGarden(body.garden);
    posterDigest = composePoster(garden, body.kind).digest;
    price = priceOf(garden, testnet);
  } catch (error) {
    if (!(error instanceof SpanartError)) throw error;
    return json({ error: error.code }, 400);
  }

  // An endpoint of another chain would never see the payment the buyer is about to make.
  if ((await deps.chain.chainId()) !== Number(env.CHAIN_ID)) throw new Error("assertion failed: RPC_URL serves CHAIN_ID");
  const order: Order = {
    id: deps.randomId(),
    state: "created",
    garden: body.garden,
    kind: body.kind,
    posterDigest,
    artworkToken: deps.randomId(),
    createdAt: deps.now(),
    createdBlock: (await deps.chain.blockNumber()).toString(),
    amountUnits: price.units.toString(),
    amountUsdc: price.usdc,
    attempts: 0,
    shipping: await seal(shipping, env.ADDRESS_KEY),
  };
  await persist(env, deps.now(), null, order);
  return json(
    { orderId: order.id, posterDigest, usdc: price.usdc, units: order.amountUnits, tier: price.tier, chainId: Number(env.CHAIN_ID), token, payTo: env.PAY_TO, message: orderMessage(order) },
    200,
  );
}

async function recordIntent(body: Record<string, unknown>, env: Env, deps: Deps): Promise<Response> {
  const { orderId, address, signature } = body;
  if (typeof orderId !== "string" || typeof address !== "string" || !isAddress(address) || typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) {
    return json({ error: "BAD_REQUEST" }, 400);
  }
  const order = await loadOrder(env, orderId);
  if (order === null) return json({ error: "ORDER_NOT_FOUND" }, 404);
  if (order.state !== "created") return json({ state: order.state }, 200);
  if (!(await deps.chain.signed(address, orderMessage(order), signature))) return json({ error: "BAD_SIGNATURE" }, 400);
  // A different wallet than before restarts the search for its payment.
  const { scannedToBlock: _restart, ...unscanned } = order;
  await persist(env, deps.now(), order, { ...unscanned, payer: address });
  await noteWalletOrder(env, address, order.id);
  return json({ state: "created" }, 200);
}

/** An order a person has to look at, and why. */
const attention = (order: Order, reason: string): Order => ({ ...order, state: "needs_attention", attentionReason: reason });

/**
 * Redraw the poster at print definition, store it, and send it to the printer. Answers the
 * order as it now stands; the caller writes it, once.
 */
async function fulfil(env: Env, deps: Deps, order: Order): Promise<Order> {
  if (order.shipping === undefined) return attention(order, "no_shipping_address");
  const attempt: Order = { ...order, attempts: await countTry(env, order.id) };
  if (attempt.attempts > MAX_FULFIL_ATTEMPTS) return attention(attempt, "too_many_attempts");
  const poster = composePoster(decodeGarden(order.garden), order.kind);
  // The renderer changed between payment and print: never print something else than what was sold.
  if (poster.digest !== order.posterDigest) return attention(attempt, "poster_changed");
  await saveArtwork(env, order.id, encodePng(poster.image, PRINT_SCALE));
  const artworkUrl = `${env.PUBLIC_BASE_URL}/artwork/${order.id}/${order.artworkToken}.png`;
  const callbackUrl = `${env.PUBLIC_BASE_URL}/prodigi/callback/${env.PRODIGI_CALLBACK_TOKEN}`;

  try {
    const print = await createPrintOrder(env, deps, order.id, artworkUrl, callbackUrl, await unseal(order.shipping, env.ADDRESS_KEY));
    // The printer has the address now: ours is removed.
    const { shipping: _removed, ...withoutAddress } = attempt;
    const submitted: Order = { ...withoutAddress, state: "submitted", printOrderId: print.id };
    // The printer may take the order and say it will not go on by itself.
    return print.trouble === null ? submitted : attention(submitted, print.trouble);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.provider !== "prodigi") throw error;
    // The printer refused this order (an address it cannot ship to, a retired product):
    // sending it again cannot help. The address is kept so a person can place it by hand.
    if (error.permanent) return attention(attempt, `printer_refused_${error.status}`);
    // The printer is unreachable. The order stays paid, and the scheduled sweep tries again.
    return attempt;
  }
}

type Settlement = Verdict | { paid: false; pending: false; reason: "TX_ALREADY_USED" };

/**
 * Check a transaction against an order. When it pays, the order is answered as paid; the
 * caller writes it. What makes the payment stick is the ledger's claim, not that write: if
 * the request dies here, the next look at the order verifies and claims again, same answer.
 */
async function settle(env: Env, deps: Deps, order: Order, payer: string, hash: string): Promise<{ order: Order; verdict: Settlement }> {
  const { token, minConfirmations } = chainConfig(env);
  const verdict = await verifyPayment(deps.chain, hash, { token, payTo: env.PAY_TO, payer, units: BigInt(order.amountUnits), afterBlock: BigInt(order.createdBlock), minConfirmations });
  if (!verdict.paid) return { order, verdict };
  // Claimed only once verified: otherwise anyone could lock someone else's payment by naming it.
  if ((await deps.ledger.claim(hash, order.id)) !== order.id) return { order, verdict: { paid: false, pending: false, reason: "TX_ALREADY_USED" } };
  return { order: { ...order, state: "paid", txHash: hash }, verdict };
}

async function confirm(body: Record<string, unknown>, env: Env, deps: Deps): Promise<Response> {
  const { orderId, txHash } = body;
  if (typeof orderId !== "string" || typeof txHash !== "string" || !isTxHash(txHash)) return json({ error: "BAD_REQUEST" }, 400);
  const loaded = await loadOrder(env, orderId);
  if (loaded === null) return json({ error: "ORDER_NOT_FOUND" }, 404);

  let order = loaded;
  if (order.state === "created") {
    if (order.payer === undefined) return json({ error: "NOT_SIGNED" }, 409);
    const settled = await settle(env, deps, order, order.payer, txHash);
    if (!settled.verdict.paid) {
      if (settled.verdict.pending) return json({ state: "pending", confirmations: Number(settled.verdict.confirmations), needed: Number(chainConfig(env).minConfirmations) }, 202);
      return json({ error: settled.verdict.reason }, 400);
    }
    order = settled.order;
  }
  if (order.state === "paid") order = await fulfil(env, deps, order);
  await persist(env, deps.now(), loaded, order);
  // "paid" here means the printer could not be reached yet; the sweep keeps trying.
  return json({ state: order.state }, 200);
}

/** Where an order stands. The id is unguessable and known to the buyer's page only. */
async function status(body: Record<string, unknown>, env: Env): Promise<Response> {
  if (typeof body.orderId !== "string") return json({ error: "BAD_REQUEST" }, 400);
  const order = await loadOrder(env, body.orderId);
  if (order === null) return json({ error: "ORDER_NOT_FOUND" }, 404);
  return json({ state: order.state, signed: order.payer !== undefined }, 200);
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
  try {
    const order = await loadOrder(env, state.orderId);
    if (order === null) return json({ received: true, ignored: true }, 200);
    await persist(env, deps.now(), order, attention(order, state.trouble));
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    // Callbacks come in bursts and the store takes one write a second per order: answer an
    // error so this one is delivered again.
    return json({ error: "STORE_UNAVAILABLE" }, 503);
  }
  return json({ received: true }, 200);
}

async function artwork(env: Env, id: string, token: string): Promise<Response> {
  const order = await loadOrder(env, id);
  if (order === null || !sameString(order.artworkToken, token)) return new Response("not found", { status: 404 });
  const png = await loadArtwork(env, id);
  if (png === null) return new Response("not found", { status: 404 });
  return new Response(png, { headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" } });
}

function isAdmin(request: Request, env: Env): boolean {
  return env.ADMIN_TOKEN !== "" && sameString(request.headers.get("authorization") ?? "", `Bearer ${env.ADMIN_TOKEN}`);
}

/** An order as a person needs it to place it by hand: the address is decrypted on request only. */
async function adminOrder(env: Env, id: string): Promise<Response> {
  const order = await loadOrder(env, id);
  if (order === null) return json({ error: "ORDER_NOT_FOUND" }, 404);
  const { shipping, garden: _garden, artworkToken: _token, ...rest } = order;
  return json({ order: rest, shipping: shipping === undefined ? null : await unseal(shipping, env.ADDRESS_KEY) }, 200);
}

const ORDER_ROUTES: Record<string, { maxBytes: number; handle: (body: Record<string, unknown>, env: Env, deps: Deps) => Promise<Response> }> = {
  "/order": { maxBytes: MAX_ORDER_BYTES, handle: createOrder },
  "/intent": { maxBytes: MAX_SMALL_BODY_BYTES, handle: recordIntent },
  "/confirm": { maxBytes: MAX_SMALL_BODY_BYTES, handle: confirm },
  "/status": { maxBytes: MAX_SMALL_BODY_BYTES, handle: status },
};

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const route = ORDER_ROUTES[url.pathname];
  if (route !== undefined) {
    const headers = cors(env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return json({ error: "NOT_FOUND" }, 404);
    if (request.headers.get("origin") !== env.SITE_ORIGIN) return json({ error: "FORBIDDEN_ORIGIN" }, 403, headers);
    const body = await readBody(request, route.maxBytes);
    let response: Response;
    try {
      response = body instanceof Response ? body : await route.handle(body, env, deps);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      // The chain, the ledger or the store could not be reached. Nothing is concluded about the payment.
      response = json({ error: `${error.provider.toUpperCase()}_UNAVAILABLE` }, 503);
    }
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  }
  const callbackMatch = /^\/prodigi\/callback\/([\w-]+)$/.exec(url.pathname);
  if (callbackMatch !== null && request.method === "POST") return prodigiCallback(request, env, deps, callbackMatch[1]!);
  const artworkMatch = /^\/artwork\/([\w-]+)\/([\w-]+)\.png$/.exec(url.pathname);
  if (artworkMatch !== null && request.method === "GET") return artwork(env, artworkMatch[1]!, artworkMatch[2]!);
  if (url.pathname.startsWith("/admin/") && request.method === "GET") {
    if (!isAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/admin/attention") return json({ orders: await listAttention(env) }, 200);
    const orderMatch = /^\/admin\/order\/([\w-]+)$/.exec(url.pathname);
    if (orderMatch !== null) return adminOrder(env, orderMatch[1]!);
  }
  return json({ error: "NOT_FOUND" }, 404);
}

/**
 * Whether another order of the same wallet has the better claim on a transfer. A buyer who
 * signs for an order, gives up, then starts another has two open orders and makes one
 * payment: it is for the order they started last before paying. Without this rule the older
 * order would take it, and the wrong poster would be printed.
 */
function outranked(order: Order, transfer: Transfer, rivals: readonly Order[]): boolean {
  const created = BigInt(order.createdBlock);
  return rivals.some((rival) => {
    const rivalCreated = BigInt(rival.createdBlock);
    const startedLater = rivalCreated > created || (rivalCreated === created && rival.id > order.id);
    return startedLater && rivalCreated < transfer.blockNumber && BigInt(rival.amountUnits) <= transfer.units;
  });
}

/**
 * Look on the chain, up to `upTo`, for the payment of an order whose page never confirmed
 * it. Answers the order as it now stands (paid, or searched further); the caller writes it.
 */
async function findPayment(env: Env, deps: Deps, order: Order, payer: string, rivals: readonly Order[], upTo: bigint): Promise<Order> {
  const { token, logRange } = chainConfig(env);
  let from = order.scannedToBlock === undefined ? BigInt(order.createdBlock) + 1n : BigInt(order.scannedToBlock);
  /** The earliest transfer left to a newer order. It is looked at again once that order is settled. */
  let held: bigint | null = null;
  for (let range = 0; range < MAX_RANGES_PER_SWEEP && from <= upTo; range++) {
    const to = from + logRange - 1n < upTo ? from + logRange - 1n : upTo;
    for (const transfer of await deps.chain.transfers(token, payer, env.PAY_TO, from, to)) {
      if (outranked(order, transfer, rivals)) {
        if (held === null || transfer.blockNumber < held) held = transfer.blockNumber;
        continue;
      }
      const settled = await settle(env, deps, order, payer, transfer.hash);
      if (settled.order.state === "paid") return settled.order;
    }
    from = to + 1n;
  }
  const resume = (held !== null && held < from ? held : from).toString();
  // Nothing new was read (the order is younger than what the sweep leaves to the page).
  if (resume === (order.scannedToBlock ?? (BigInt(order.createdBlock) + 1n).toString())) return order;
  return { ...order, scannedToBlock: resume };
}

/**
 * Another order of the same wallet, read to rank it against the one being looked at. One
 * that cannot be read is left out, and said: it fails loudly at its own turn, and must not
 * take the wallet's other orders down with it.
 */
async function readRival(env: Env, id: string): Promise<Order | null> {
  try {
    return await loadOrder(env, id);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    console.error(`sweep: order ${id} cannot be read: ${(error as Error).name}`);
    return null;
  }
}

/**
 * Runs on a schedule. Two jobs, both bounded: find the payment of an order whose page was
 * closed before it could confirm, and send to the printer the paid orders it could not take.
 * Each run takes the next page of open orders, so every one gets its turn however many there are.
 */
export async function sweep(env: Env, deps: Deps): Promise<void> {
  const { minConfirmations } = chainConfig(env);
  const head = await deps.chain.blockNumber();
  // A recent payment is the page's to confirm: the page knows which order it paid for, the
  // sweep can only infer it. Everything older is deep enough to count.
  const upTo = head - (SWEEP_GRACE_BLOCKS > minConfirmations ? SWEEP_GRACE_BLOCKS : minConfirmations);
  let failed = 0;

  // A wallet's other open orders, found by wallet and not in this run's page: which order a
  // payment is for must not depend on how the list happens to be cut. Read once per wallet.
  const byWallet = new Map<string, Promise<Order[]>>();
  const rivalsOf = async (order: Order, payer: string): Promise<Order[]> => {
    const wallet = payer.toLowerCase();
    if (!byWallet.has(wallet)) {
      byWallet.set(
        wallet,
        walletOrderIds(env, wallet).then(async (ids) => (await Promise.all(ids.map((id) => readRival(env, id)))).filter((other): other is Order => other !== null)),
      );
    }
    return (await byWallet.get(wallet)!).filter((other) => other.id !== order.id && other.state === "created" && other.payer?.toLowerCase() === wallet);
  };

  for (const id of await nextOpenOrders(env)) {
    try {
      const loaded = await loadOrder(env, id);
      if (loaded === null) {
        // The order expired unpaid; its marker goes with it.
        await clearOpen(env, id);
        continue;
      }
      let order = loaded;
      if (order.state === "created" && order.payer !== undefined) order = await findPayment(env, deps, order, order.payer, await rivalsOf(order, order.payer), upTo);
      if (order.state === "paid") order = await fulfil(env, deps, order);
      await persist(env, deps.now(), loaded, order);
    } catch (error) {
      // The chain or the ledger being down stops the pass: every order would fail alike.
      if (error instanceof ProviderError && error.provider !== "store") throw error;
      // Anything else is about this order only (the store takes one write a second per
      // order, and a page may be writing it right now). It must not keep the others from
      // being served.
      console.error(`sweep: order ${id} failed: ${(error as Error).name}`);
      failed++;
    }
  }
  // Fail the run so it shows as failed, after every other order has had its turn.
  if (failed > 0) throw new Error(`sweep: ${failed} order(s) failed`);
}
