import type { PosterKind } from "../../src/poster";
import type { Env } from "./env";
import type { Sealed } from "./vault";

/** An order nobody paid for is forgotten after a day, delivery address included. */
export const UNPAID_TTL_SECONDS = 24 * 60 * 60;
/** Times a paid order is sent to the printer before a person has to look at it. */
export const MAX_FULFIL_ATTEMPTS = 8;
const ATTENTION_LIST_LIMIT = 100;
/**
 * How long a print file is kept for the printer to fetch. It is a hundred kilobytes or so,
 * which is why it sits with the orders and not in a bucket of its own.
 */
const ARTWORK_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Open orders looked at by one scheduled sweep. */
export const SWEEP_MAX_ORDERS = 50;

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

export async function loadOrder(env: Env, id: string): Promise<Order | null> {
  const raw = await env.ORDERS.get(orderKey(id));
  return raw === null ? null : (JSON.parse(raw) as Order);
}

export async function saveOrder(env: Env, order: Order): Promise<void> {
  // Only an unpaid order may expire: a paid one is kept until it is dealt with.
  await env.ORDERS.put(orderKey(order.id), JSON.stringify(order), order.state === "created" ? { expirationTtl: UNPAID_TTL_SECONDS } : undefined);
}

export async function saveArtwork(env: Env, id: string, png: Uint8Array): Promise<void> {
  await env.ORDERS.put(artworkKey(id), png, { expirationTtl: ARTWORK_TTL_SECONDS });
}

export async function loadArtwork(env: Env, id: string): Promise<ArrayBuffer | null> {
  return env.ORDERS.get(artworkKey(id), "arrayBuffer");
}

/** Orders the scheduled sweep should look at: signed for, or paid and not yet printed. */
export async function markOpen(env: Env, id: string, expires: boolean): Promise<void> {
  await env.ORDERS.put(openKey(id), "1", expires ? { expirationTtl: UNPAID_TTL_SECONDS } : undefined);
}

export async function clearOpen(env: Env, id: string): Promise<void> {
  await env.ORDERS.delete(openKey(id));
}

export async function listOpen(env: Env): Promise<string[]> {
  const { keys } = await env.ORDERS.list({ prefix: "open:", limit: SWEEP_MAX_ORDERS });
  return keys.map(({ name }) => name.slice("open:".length));
}

/** A paid order that cannot go to print on its own. It is listed until a person clears it. */
export async function flagAttention(env: Env, id: string, reason: string, order: Order | null): Promise<void> {
  if (order !== null) await saveOrder(env, { ...order, state: "needs_attention", attentionReason: reason });
  await env.ORDERS.put(attentionKey(id), reason);
  await clearOpen(env, id);
}

export async function listAttention(env: Env): Promise<{ id: string; reason: string | null }[]> {
  const { keys } = await env.ORDERS.list({ prefix: "attention:", limit: ATTENTION_LIST_LIMIT });
  return Promise.all(keys.map(async ({ name }) => ({ id: name.slice("attention:".length), reason: await env.ORDERS.get(name) })));
}
