// Prodigi print API, v4 (https://www.prodigi.com/print-api/docs/v4/).
//
// v4 is what this account's keys work with: sandbox keys start with `test_`, and Prodigi's
// newer v5 API does not accept them. The v5 version of this file is in the branch history.
//
// Creating an order answers at once with an outcome. Production then proceeds on its own,
// and each change of status is posted to the order's callbackUrl.

import type { Deps, Env } from "./env";
import { ProviderError, type ShippingAddress } from "./stripe";

const PRODIGI_TIMEOUT_MS = 20_000;

/** Create-order outcomes where the order exists but will not go on by itself. */
const TROUBLED_OUTCOMES = new Set(["createdwithissues", "onhold"]);

async function call(env: Env, deps: Deps, path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await deps.fetch(`${env.PRODIGI_BASE_URL}${path}`, {
      ...init,
      headers: { "x-api-key": env.PRODIGI_API_KEY, "content-type": "application/json" },
      signal: AbortSignal.timeout(PRODIGI_TIMEOUT_MS),
    });
  } catch {
    throw new ProviderError("prodigi", 0);
  }
  if (!response.ok) throw new ProviderError("prodigi", response.status);
  return response;
}

export interface PrintOrder {
  /** The printer's order id. */
  id: string;
  /** A code when a person has to look, null when the printer is carrying on. */
  trouble: string | null;
}

/**
 * Sends one poster to print. `orderId` is the idempotencyKey: a webhook replayed after a
 * timeout gets the existing order back ("AlreadyExists") and nothing new is printed.
 */
export async function createPrintOrder(env: Env, deps: Deps, orderId: string, artworkUrl: string, callbackUrl: string, shipping: ShippingAddress): Promise<PrintOrder> {
  // Some products cannot be ordered without attributes (the budget poster needs a paper type).
  const attributes = JSON.parse(env.PRODIGI_ATTRIBUTES) as Record<string, string>;
  const body = {
    merchantReference: orderId,
    idempotencyKey: orderId,
    shippingMethod: env.PRODIGI_SHIPPING_METHOD,
    callbackUrl,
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
        copies: 1,
        // Keep the whole sheet visible; never let the printer crop or stretch it.
        sizing: "fitPrintArea",
        attributes,
        assets: [{ printArea: "default", url: artworkUrl }],
      },
    ],
  };
  const response = await call(env, deps, "/orders", { method: "POST", body: JSON.stringify(body) });
  const created = (await response.json()) as { outcome?: unknown; order?: { id?: unknown } };
  if (typeof created.order?.id !== "string") throw new ProviderError("prodigi", 502);
  // The documentation writes outcomes in both cases ("Created", "created").
  const outcome = typeof created.outcome === "string" ? created.outcome.toLowerCase() : "";
  return { id: created.order.id, trouble: TROUBLED_OUTCOMES.has(outcome) ? `printer_${outcome}` : null };
}

export interface PrintOrderState {
  /** Our order id, as sent in merchantReference. */
  orderId: string | null;
  trouble: string | null;
}

/** Reads the printer's own record of an order and says whether it is stuck. */
export async function readPrintOrder(env: Env, deps: Deps, printOrderId: string): Promise<PrintOrderState> {
  const response = await call(env, deps, `/orders/${encodeURIComponent(printOrderId)}`, { method: "GET" });
  const { order } = (await response.json()) as {
    order?: { merchantReference?: unknown; status?: { stage?: unknown; issues?: unknown; details?: Record<string, unknown> } };
  };
  const status = order?.status;
  let trouble: string | null = null;
  if (status?.stage === "Cancelled") trouble = "printer_cancelled";
  else if (Object.values(status?.details ?? {}).includes("Error")) trouble = "printer_error";
  else if (Array.isArray(status?.issues) && status.issues.length > 0) trouble = "printer_issue";
  return { orderId: typeof order?.merchantReference === "string" ? order.merchantReference : null, trouble };
}
