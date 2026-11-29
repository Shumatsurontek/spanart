import type { Deps, Env } from "./env";

const STRIPE_API = "https://api.stripe.com/v1";
const STRIPE_TIMEOUT_MS = 10_000;
/** Stripe's recommended tolerance between a webhook's timestamp and now. */
const SIGNATURE_TOLERANCE_SECONDS = 300;

export class ProviderError extends Error {
  constructor(
    readonly provider: "stripe" | "prodigi",
    /** HTTP status, or 0 when the call never got an answer. */
    readonly status: number,
  ) {
    super(`${provider} answered ${status === 0 ? "nothing" : status}`);
    this.name = "ProviderError";
  }

  /** A refusal of this exact request: sending it again cannot succeed. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

/** Creates a Checkout session that collects a shipping address, and returns its URL. */
export async function createCheckoutSession(env: Env, deps: Deps, orderId: string): Promise<{ id: string; url: string }> {
  const form = new URLSearchParams({
    mode: "payment",
    "line_items[0][price]": env.STRIPE_PRICE_ID,
    "line_items[0][quantity]": "1",
    success_url: `${env.SITE_URL}?order=paid`,
    cancel_url: `${env.SITE_URL}?order=cancelled`,
    client_reference_id: orderId,
    "metadata[order_id]": orderId,
  });
  env.ALLOWED_COUNTRIES.split(",").forEach((country, index) => {
    form.set(`shipping_address_collection[allowed_countries][${index}]`, country.trim());
  });

  let response: Response;
  try {
    response = await deps.fetch(`${STRIPE_API}/checkout/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        "content-type": "application/x-www-form-urlencoded",
        // A retried request for the same order returns the same session instead of a second one.
        "idempotency-key": `checkout-${orderId}`,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
  } catch {
    throw new ProviderError("stripe", 0);
  }
  if (!response.ok) throw new ProviderError("stripe", response.status);
  const session = (await response.json()) as { id?: unknown; url?: unknown };
  if (typeof session.id !== "string" || typeof session.url !== "string") throw new ProviderError("stripe", 502);
  return { id: session.id, url: session.url };
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Compares in time that depends on the length only, so a secret cannot be guessed byte by byte. */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** True when `payload` was signed by Stripe with our webhook secret, recently. */
export async function verifyWebhook(payload: string, header: string | null, secret: string, nowMs: number): Promise<boolean> {
  if (header === null) return false;
  const parts = header.split(",").map((part) => part.trim().split("="));
  const timestamp = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts.filter(([key]) => key === "v1").map(([, value]) => value ?? "");
  if (timestamp === undefined || !/^\d+$/.test(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
  return signatures.some((signature) => sameString(signature, expected));
}

export interface ShippingAddress {
  name: string;
  email: string | null;
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postalCode: string;
  country: string;
}

interface StripeAddress {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
  country?: string | null;
}

interface StripeShipping {
  name?: string | null;
  address?: StripeAddress | null;
}

export interface CheckoutSession {
  id: string;
  payment_status?: string;
  metadata?: { order_id?: string } | null;
  customer_details?: { email?: string | null; name?: string | null } | null;
  // Stripe moved the shipping address between API versions; a webhook carries whichever
  // version its endpoint was created with, so both places are read.
  shipping_details?: StripeShipping | null;
  collected_information?: { shipping_details?: StripeShipping | null } | null;
}

/** The address to ship to, or null when the session does not carry a complete one. */
export function shippingOf(session: CheckoutSession): ShippingAddress | null {
  const shipping = session.collected_information?.shipping_details ?? session.shipping_details;
  const address = shipping?.address;
  const name = shipping?.name ?? session.customer_details?.name;
  if (!address?.line1 || !address.city || !address.postal_code || !address.country || !name) return null;
  return {
    name,
    email: session.customer_details?.email ?? null,
    line1: address.line1,
    line2: address.line2 ?? null,
    city: address.city,
    state: address.state ?? null,
    postalCode: address.postal_code,
    country: address.country,
  };
}
