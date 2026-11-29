import type { PosterKind } from "../../src/poster";
import type { Env } from "./env";

/** An unpaid order is forgotten after a week; Stripe sessions expire after a day. */
const UNPAID_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Times a paid order is retried before a person has to look at it. */
export const MAX_FULFIL_ATTEMPTS = 8;
const ATTENTION_LIST_LIMIT = 100;

/**
 * An order holds the shape of the runs and identifiers, nothing else. The buyer's name,
 * email and address stay with the payment provider and the printer.
 */
export interface Order {
  id: string;
  state: "created" | "submitted" | "needs_attention";
  /** Encoded garden (src/codec.ts): the pieces on the poster. */
  garden: string;
  kind: PosterKind;
  /** Digest of the poster the buyer previewed; the printed file must match it. */
  posterDigest: string;
  /** Unguessable part of the artwork URL given to the printer. */
  artworkToken: string;
  createdAt: number;
  attempts: number;
  stripeSessionId?: string;
  printOrderId?: string;
  /** Why a person has to look, as a code. Never free text from a provider. */
  attentionReason?: string;
}

const orderKey = (id: string) => `order:${id}`;
const attentionKey = (id: string) => `attention:${id}`;

export async function loadOrder(env: Env, id: string): Promise<Order | null> {
  const raw = await env.ORDERS.get(orderKey(id));
  return raw === null ? null : (JSON.parse(raw) as Order);
}

export async function saveOrder(env: Env, order: Order): Promise<void> {
  // Only an unpaid order may expire: a paid one is kept until someone deals with it.
  const options = order.state === "created" && order.attempts === 0 ? { expirationTtl: UNPAID_TTL_SECONDS } : undefined;
  await env.ORDERS.put(orderKey(order.id), JSON.stringify(order), options);
}

/** A paid order that cannot go to print on its own. It is listed until a person clears it. */
export async function flagAttention(env: Env, id: string, reason: string, order: Order | null): Promise<void> {
  if (order !== null) await saveOrder(env, { ...order, state: "needs_attention", attentionReason: reason });
  await env.ORDERS.put(attentionKey(id), reason);
}

export async function listAttention(env: Env): Promise<{ id: string; reason: string | null }[]> {
  const { keys } = await env.ORDERS.list({ prefix: "attention:", limit: ATTENTION_LIST_LIMIT });
  return Promise.all(keys.map(async ({ name }) => ({ id: name.slice("attention:".length), reason: await env.ORDERS.get(name) })));
}
