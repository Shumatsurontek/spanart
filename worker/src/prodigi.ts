// Prodigi print API, v5 (https://www.prodigi.com/print-api/docs/, public OpenAPI document).
//
// Creating an order with `submit: true` answers 202 as soon as the order is accepted;
// production starts a few seconds later, and its outcome arrives separately, by webhook
// or by reading the order. A 202 therefore means "accepted", never "printed".

import type { Deps, Env } from "./env";
import { ProviderError, type ShippingAddress } from "./stripe";

const PRODIGI_TIMEOUT_MS = 20_000;

/** Order states in which the printer will not go on by itself. */
const STUCK_STATUSES = new Set(["on_hold", "failed", "cancelled"]);

async function call(env: Env, deps: Deps, path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await deps.fetch(`${env.PRODIGI_BASE_URL}${path}`, {
      ...init,
      headers: { "x-api-key": env.PRODIGI_API_KEY, "content-type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(PRODIGI_TIMEOUT_MS),
    });
  } catch {
    throw new ProviderError("prodigi", 0);
  }
  if (!response.ok) throw new ProviderError("prodigi", response.status);
  return response;
}

/**
 * Sends one poster to print and returns the printer's order id. `orderId` is the
 * Idempotency-Key: a webhook replayed after a timeout gets the existing order back and
 * queues nothing new.
 */
export async function createPrintOrder(env: Env, deps: Deps, orderId: string, artworkUrl: string, shipping: ShippingAddress): Promise<string> {
  // Some products cannot be ordered without attributes (the budget poster needs a paper type).
  const attributes = JSON.parse(env.PRODIGI_ATTRIBUTES) as Record<string, string>;
  const body = {
    merchantReference: orderId,
    shippingMethod: env.PRODIGI_SHIPPING_METHOD,
    submit: true,
    recipient: {
      name: shipping.name,
      ...(shipping.email === null ? {} : { email: shipping.email }),
      address: {
        line1: shipping.line1,
        ...(shipping.line2 === null ? {} : { line2: shipping.line2 }),
        postalOrZipCode: shipping.postalCode,
        countryCode: shipping.country,
        townOrCity: shipping.city,
        ...(shipping.state === null ? {} : { stateOrCounty: shipping.state }),
      },
    },
    items: [
      {
        merchantReference: "poster",
        sku: env.PRODIGI_SKU,
        quantity: 1,
        // Keep the whole sheet visible; never let the printer crop or stretch it.
        sizing: "fitPrintArea",
        ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
        assets: [{ printArea: "default", url: artworkUrl }],
      },
    ],
  };
  const response = await call(env, deps, "/orders", { method: "POST", headers: { "idempotency-key": orderId }, body: JSON.stringify(body) });
  const created = (await response.json()) as { data?: { id?: unknown } };
  if (typeof created.data?.id !== "string") throw new ProviderError("prodigi", 502);
  return created.data.id;
}

export interface PrintOrderState {
  /** Our order id, as sent in merchantReference. */
  orderId: string | null;
  /** A code when a person has to look, null when the printer is carrying on. */
  trouble: string | null;
}

/** Reads the printer's order and says whether it is stuck. */
export async function readPrintOrder(env: Env, deps: Deps, printOrderId: string): Promise<PrintOrderState> {
  const response = await call(env, deps, `/orders/${encodeURIComponent(printOrderId)}`, { method: "GET" });
  const { data } = (await response.json()) as { data?: { status?: unknown; merchantReference?: unknown; issues?: unknown } };
  const status = typeof data?.status === "string" ? data.status : "";
  const hasIssues = Array.isArray(data?.issues) && data.issues.length > 0;
  // A submitted order that fell back to draft with an issue was refused; a draft without
  // one has simply not been processed yet.
  const stuck = STUCK_STATUSES.has(status) || (status === "draft" && hasIssues);
  return { orderId: typeof data?.merchantReference === "string" ? data.merchantReference : null, trouble: stuck ? `printer_${status}` : null };
}
