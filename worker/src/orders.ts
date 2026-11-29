// Where orders are kept: one KV namespace. Two of its limits shape this file.
//
// By its documentation a key can be written once a second, the next write failing. Measured
// on a real account the limit was not applied (six writes in 300 ms went through), but it
// can be at any time. So a request changes an order in memory and writes it once, at the end
// (`persist`), and what must be recorded before risky work (a try at printing) goes to a key
// of its own.
//
// A write can take a minute to be seen from elsewhere. Nothing here relies on reading back
// what another request just wrote: the one decision that needs it, which order a transaction
// paid for, is taken in a Durable Object (ledger.ts), and sending an order to print twice is
// harmless because the printer is given the order id as its idempotency key.

import type { PosterKind } from "../../src/poster";
import type { Env } from "./env";
import { ProviderError } from "./shared";
import type { Sealed } from "./vault";

/** An order nobody paid for is forgotten a day after it was created, delivery address included. */
export const UNPAID_TTL_SECONDS = 24 * 60 * 60;
/** Times a paid order is sent to the printer before a person has to look at it. */
export const MAX_FULFIL_ATTEMPTS = 8;
/** Open orders looked at by one scheduled sweep; the next one carries on from there. */
export const SWEEP_MAX_ORDERS = 50;
/**
 * Open orders remembered for one wallet, the most recent ones. Kept small: with the page
 * size above it bounds what one sweep can ask of the store and the chain (under a thousand
 * calls even if every order on the page found its payment in that run).
 */
export const MAX_WALLET_ORDERS = 4;
const ATTENTION_LIST_LIMIT = 100;
/**
 * How long a print file is kept for the printer to fetch. It is a hundred kilobytes or so,
 * which is why it sits with the orders and not in a bucket of its own.
 */
const ARTWORK_TTL_SECONDS = 30 * 24 * 60 * 60;
const TRIES_TTL_SECONDS = 30 * 24 * 60 * 60;
/** If the sweep stops running, its place in the list is forgotten and it starts over. */
const SWEEP_CURSOR_TTL_SECONDS = 60 * 60;
/** KV refuses an expiry less than a minute away. */
const MIN_EXPIRY_AHEAD_SECONDS = 60;

/**
 * created: quoted, waiting for a payment. paid: the payment is verified, the printer does
 * not have the order yet. submitted: the printer has it. needs_attention: a person must look.
 */
export type OrderState = "created" | "paid" | "submitted" | "needs_attention";

export interface Order {
  id: string;
  state: OrderState;
  /** Encoded garden (src/codec.ts): the pieces on the poster. */
  garden: string;
  kind: PosterKind;
  /** Digest of the poster the buyer previewed; the printed file must match it. */
  posterDigest: string;
  /** Unguessable part of the artwork URL given to the printer. */
  artworkToken: string;
  createdAt: number;
  /** Chain height when the order was created: where a search for its payment starts. */
  createdBlock: string;
  /** What this order was quoted, in USDC units. The payment is checked against it. */
  amountUnits: string;
  amountUsdc: number;
  /** Times it was sent to the printer, as last counted. */
  attempts: number;
  /** The delivery address, encrypted. Removed as soon as the printer has it. */
  shipping?: Sealed;
  /** The wallet that signed for this order; only its transfer can pay for it. */
  payer?: string;
  txHash?: string;
  /** How far the scheduled sweep has searched for this order's payment. */
  scannedToBlock?: string;
  printOrderId?: string;
  /** Why a person has to look, as a code. Never free text from a provider. */
  attentionReason?: string;
}

const orderKey = (id: string) => `order:${id}`;
const attentionKey = (id: string) => `attention:${id}`;
const openKey = (id: string) => `open:${id}`;
const artworkKey = (id: string) => `artwork:${id}`;
const triesKey = (id: string) => `tries:${id}`;
const walletKey = (payer: string) => `wallet:${payer.toLowerCase()}`;
const SWEEP_CURSOR_KEY = "sweep:cursor";

/** A failure of the store (a key written twice in a second, an outage) is one to retry, never a verdict. */
async function store<Result>(work: () => Promise<Result>): Promise<Result> {
  try {
    return await work();
  } catch (error) {
    // The store's own words carry no personal data ("KV PUT failed: 429 Too Many Requests").
    console.error(`store: ${(error as Error).message.slice(0, 120)}`);
    throw new ProviderError("store", 0);
  }
}

const read = (env: Env, key: string) => store(() => env.ORDERS.get(key));
const write = (env: Env, key: string, value: string | Uint8Array, options?: { expirationTtl?: number; expiration?: number }) => store(() => env.ORDERS.put(key, value, options));
const remove = (env: Env, key: string) => store(() => env.ORDERS.delete(key));

export async function loadOrder(env: Env, id: string): Promise<Order | null> {
  const raw = await read(env, orderKey(id));
  return raw === null ? null : (JSON.parse(raw) as Order);
}

/** On the sweep's list: signed for and waiting for its payment, or paid and not yet printed. */
const isOpen = (order: Order) => (order.state === "created" && order.payer !== undefined) || order.state === "paid";

/**
 * Write what a request changed about an order: the order once, and its markers only when
 * they change. `before` is the order as the request loaded it, null for a new one.
 */
export async function persist(env: Env, now: number, before: Order | null, after: Order): Promise<void> {
  // Only an unpaid order expires, and at a fixed time: a day after it was created, however
  // often it is written in between. A paid one is kept until it is dealt with.
  const expiry = Math.max(Math.floor(after.createdAt / 1000) + UNPAID_TTL_SECONDS, Math.floor(now / 1000) + MIN_EXPIRY_AHEAD_SECONDS);
  const lifetime = after.state === "created" ? { expiration: expiry } : undefined;
  if (before === null || JSON.stringify(before) !== JSON.stringify(after)) await write(env, orderKey(after.id), JSON.stringify(after), lifetime);

  const wasOpen = before !== null && isOpen(before);
  if (isOpen(after) && (!wasOpen || before?.state !== after.state || before.payer !== after.payer)) await write(env, openKey(after.id), "1", lifetime);
  if (!isOpen(after) && wasOpen) await remove(env, openKey(after.id));

  // A paid order that cannot go to print on its own is listed until a person clears it.
  if (after.state === "needs_attention" && after.attentionReason !== undefined && after.attentionReason !== before?.attentionReason) {
    await write(env, attentionKey(after.id), after.attentionReason);
  }
}

/**
 * Count one more try at printing an order, before the try. It has its own key so that a run
 * which dies while drawing still counts: without it, an order that fails every time would be
 * tried for ever and nobody would be told.
 */
export async function countTry(env: Env, id: string): Promise<number> {
  const tries = Number((await read(env, triesKey(id))) ?? "0") + 1;
  await write(env, triesKey(id), String(tries), { expirationTtl: TRIES_TTL_SECONDS });
  return tries;
}

export async function saveArtwork(env: Env, id: string, png: Uint8Array): Promise<void> {
  await write(env, artworkKey(id), png, { expirationTtl: ARTWORK_TTL_SECONDS });
}

export async function loadArtwork(env: Env, id: string): Promise<ArrayBuffer | null> {
  return store(() => env.ORDERS.get(artworkKey(id), "arrayBuffer"));
}

/** Remember that a wallet signed for an order, so its other open orders can be found by wallet. */
export async function noteWalletOrder(env: Env, payer: string, orderId: string): Promise<void> {
  const known = await walletOrderIds(env, payer);
  if (known.includes(orderId)) return;
  await write(env, walletKey(payer), JSON.stringify([...known, orderId].slice(-MAX_WALLET_ORDERS)), { expirationTtl: UNPAID_TTL_SECONDS });
}

/** The orders a wallet signed for in the last day, oldest first. */
export async function walletOrderIds(env: Env, payer: string): Promise<string[]> {
  const raw = await read(env, walletKey(payer));
  const ids: unknown = raw === null ? [] : JSON.parse(raw);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string").slice(-MAX_WALLET_ORDERS) : [];
}

/**
 * The next open orders for the scheduled sweep: a bounded page, and the place to carry on
 * from next time. However many orders are open, every one gets its turn.
 */
export async function nextOpenOrders(env: Env): Promise<string[]> {
  const cursor = await read(env, SWEEP_CURSOR_KEY);
  const page = await store(() => env.ORDERS.list({ prefix: "open:", limit: SWEEP_MAX_ORDERS, ...(cursor === null ? {} : { cursor }) }));
  const next = page.list_complete === false && typeof page.cursor === "string" ? page.cursor : null;
  if (next !== null) await write(env, SWEEP_CURSOR_KEY, next, { expirationTtl: SWEEP_CURSOR_TTL_SECONDS });
  else if (cursor !== null) await remove(env, SWEEP_CURSOR_KEY);
  return page.keys.map(({ name }) => name.slice("open:".length));
}

/** The marker of an order that no longer exists (it expired unpaid). */
export async function clearOpen(env: Env, id: string): Promise<void> {
  await remove(env, openKey(id));
}

export async function listAttention(env: Env): Promise<{ id: string; reason: string | null }[]> {
  const { keys } = await store(() => env.ORDERS.list({ prefix: "attention:", limit: ATTENTION_LIST_LIMIT }));
  return Promise.all(keys.map(async ({ name }) => ({ id: name.slice("attention:".length), reason: await read(env, name) })));
}
