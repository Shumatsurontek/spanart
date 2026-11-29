// The Worker's bindings. Storage is typed structurally (only the calls used here), so the
// same code runs against Cloudflare's KV and against in-memory fakes in tests.

import type { ChainReader } from "./chain";
import type { Ledger, LedgerNamespace } from "./ledger";

export interface KvLike {
  get(key: string): Promise<string | null>;
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  /** `expiration` is a time, in seconds since the epoch; `expirationTtl` a delay from now. */
  put(key: string, value: string | Uint8Array, options?: { expirationTtl?: number; expiration?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  /** One page of keys. `list_complete` false means there are more, from `cursor`. */
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{ keys: { name: string }[]; list_complete?: boolean; cursor?: string }>;
}

export interface Env {
  /** Orders, and the print files while the printer may still fetch them. */
  ORDERS: KvLike;
  /** The Durable Object that decides which order a transaction paid for (ledger.ts). */
  LEDGER: LedgerNamespace;

  // Secrets, set with `wrangler secret put`. Never committed. No private key of any wallet
  // is ever held here: the Worker only reads the chain.
  /** The sandbox key starts with `test_`; the live key belongs to the live base URL only. */
  PRODIGI_API_KEY: string;
  /** Unguessable part of the URL the printer calls back. Its callbacks are not signed. */
  PRODIGI_CALLBACK_TOKEN: string;
  /** 32 random bytes, base64: encrypts a delivery address while its order is open. */
  ADDRESS_KEY: string;
  ADMIN_TOKEN: string;

  // Plain configuration, in wrangler.toml.
  /** 84532 for Base Sepolia while testing, 8453 for Base. */
  CHAIN_ID: string;
  /** A JSON-RPC endpoint of that chain. */
  RPC_URL: string;
  /** The wallet that receives payments. A public address, never a key. */
  PAY_TO: string;
  /** Blocks on top of a payment before it counts. */
  MIN_CONFIRMATIONS: string;
  /** Widest block range the RPC endpoint accepts in one log query. Providers differ a lot. */
  LOG_RANGE_BLOCKS: string;
  /** https://api.sandbox.prodigi.com/v4.0 while testing, https://api.prodigi.com/v4.0 live. */
  PRODIGI_BASE_URL: string;
  /** The 30 x 40 cm poster in Prodigi's catalogue. */
  PRODIGI_SKU: string;
  /** Budget, Standard, StandardPlus, Express or Overnight. */
  PRODIGI_SHIPPING_METHOD: string;
  /** Product attributes as JSON, e.g. {"paperType":"BLP"} for the budget poster. "{}" for none. */
  PRODIGI_ATTRIBUTES: string;
  /** Comma-separated ISO country codes posters are shipped to. */
  ALLOWED_COUNTRIES: string;
  /** The page's origin, the only one allowed to call the order routes. */
  SITE_ORIGIN: string;
  /** This Worker's public URL, without a trailing slash: the printer fetches artwork from it. */
  PUBLIC_BASE_URL: string;
}

/** What the outside world provides. Injected so tests control time, ids, the network and the chain. */
export interface Deps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  now: () => number;
  randomId: () => string;
  chain: ChainReader;
  ledger: Ledger;
}
