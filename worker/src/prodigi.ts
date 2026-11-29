import type { Deps, Env } from "./env";
import { ProviderError, type ShippingAddress } from "./stripe";

const PRODIGI_TIMEOUT_MS = 20_000;

/**
 * Sends one poster to print. `orderId` is the idempotency key: a webhook replayed after a
 * timeout creates no second print.
 */
export async function createPrintOrder(env: Env, deps: Deps, orderId: string, artworkUrl: string, shipping: ShippingAddress): Promise<string> {
  const body = {
    merchantReference: orderId,
    idempotencyKey: orderId,
    shippingMethod: env.PRODIGI_SHIPPING_METHOD,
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
        // The file is already at the print area's ratio; never let the printer stretch it.
        sizing: "fitPrintArea",
        assets: [{ printArea: "default", url: artworkUrl }],
      },
    ],
  };

  let response: Response;
  try {
    response = await deps.fetch(`${env.PRODIGI_BASE_URL}/orders`, {
      method: "POST",
      headers: { "x-api-key": env.PRODIGI_API_KEY, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PRODIGI_TIMEOUT_MS),
    });
  } catch {
    throw new ProviderError("prodigi", 0);
  }
  if (!response.ok) throw new ProviderError("prodigi", response.status);
  const created = (await response.json()) as { order?: { id?: unknown } };
  if (typeof created.order?.id !== "string") throw new ProviderError("prodigi", 502);
  return created.order.id;
}
