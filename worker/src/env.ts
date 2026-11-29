// The Worker's bindings. Storage is typed structurally (only the calls used here), so the
// same code runs against Cloudflare's KV and R2 and against in-memory fakes in tests.

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit: number }): Promise<{ keys: { name: string }[] }>;
}

export interface BucketLike {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType: string } }): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export interface Env {
  ORDERS: KvLike;
  ARTWORK: BucketLike;

  // Secrets, set with `wrangler secret put`. Never committed.
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  /** The sandbox key starts with `test_`; the live key belongs to the live base URL only. */
  PRODIGI_API_KEY: string;
  /** Unguessable part of the URL the printer calls back. Its callbacks are not signed. */
  PRODIGI_CALLBACK_TOKEN: string;
  ADMIN_TOKEN: string;

  // Plain configuration, in wrangler.toml.
  STRIPE_PRICE_ID: string;
  /** https://api.sandbox.prodigi.com/v4.0 while testing, https://api.prodigi.com/v4.0 live. */
  PRODIGI_BASE_URL: string;
  /** The 30 x 40 cm poster in Prodigi's catalogue. */
  PRODIGI_SKU: string;
  /** Budget, Standard, StandardPlus, Express or Overnight. */
  PRODIGI_SHIPPING_METHOD: string;
  /** Product attributes as JSON, e.g. {"paperType":"BLP"} for the budget poster. "{}" for none. */
  PRODIGI_ATTRIBUTES: string;
  /** Comma-separated ISO country codes Stripe may ship to. */
  ALLOWED_COUNTRIES: string;
  /** The page's origin, the only one allowed to call /checkout. */
  SITE_ORIGIN: string;
  /** The page's URL, where buyers return after paying. Ends with a slash. */
  SITE_URL: string;
  /** This Worker's public URL, without a trailing slash: the printer fetches artwork from it. */
  PUBLIC_BASE_URL: string;
}

/** What the outside world provides. Injected so tests control time, ids and the network. */
export interface Deps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  now: () => number;
  randomId: () => string;
}
