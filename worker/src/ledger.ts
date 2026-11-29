// One transaction pays for one order. Deciding that takes a read and a write nothing can
// slip between. The order store (KV) cannot promise it: a write there takes up to a minute
// to be seen everywhere, so two orders signed by the same wallet could both claim one
// payment and two posters would be printed for the price of one. A Durable Object can: it
// is a single instance, and it handles one claim at a time.

import { ProviderError } from "./shared";

export interface Ledger {
  /**
   * Claim a transaction for an order. Answers the order that holds it: this one, or the one
   * that claimed it first. Claiming again for the same order is a no-op, so a retry is safe.
   */
  claim(hash: string, orderId: string): Promise<string>;
}

/** The part of a Durable Object's state used here. */
interface ObjectState {
  storage: { get(key: string): Promise<unknown>; put(key: string, value: string): Promise<void> };
}

/** The part of a Durable Object namespace binding used here. */
export interface LedgerNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

const MAX_CLAIM_BYTES = 400;

/** The Durable Object. Its storage holds one entry per transaction: the order it paid for. */
export class PaymentLedger {
  constructor(private readonly state: ObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const raw = await request.text();
    if (raw.length > MAX_CLAIM_BYTES) return new Response("too large", { status: 413 });
    const { hash, orderId } = JSON.parse(raw) as { hash?: unknown; orderId?: unknown };
    if (typeof hash !== "string" || typeof orderId !== "string" || !/^0x[0-9a-f]{64}$/.test(hash) || orderId === "") return new Response("bad claim", { status: 400 });
    // No other request to this object runs between the read and the write: the runtime holds
    // them back while storage is awaited.
    const held = await this.state.storage.get(hash);
    if (typeof held === "string") return Response.json({ orderId: held });
    await this.state.storage.put(hash, orderId);
    return Response.json({ orderId });
  }
}

/** The ledger as the rest of the Worker sees it: a call to the one object holding the claims. */
export function durableLedger(namespace: LedgerNamespace): Ledger {
  return {
    async claim(hash, orderId) {
      let response: Response;
      try {
        response = await namespace.get(namespace.idFromName("payments")).fetch("https://ledger/claim", { method: "POST", body: JSON.stringify({ hash: hash.toLowerCase(), orderId }) });
      } catch {
        // Not reaching the ledger is an outage to retry. Nothing is concluded about the payment.
        throw new ProviderError("ledger", 0);
      }
      if (!response.ok) throw new ProviderError("ledger", response.status);
      const answer = (await response.json()) as { orderId?: unknown };
      if (typeof answer.orderId !== "string") throw new ProviderError("ledger", 0);
      return answer.orderId;
    },
  };
}
