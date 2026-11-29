import { beforeEach, describe, expect, test } from "bun:test";
import { showcaseSignals } from "../fixtures/showcase";
import { encodeGarden } from "../src/codec";
import { composePoster } from "../src/poster";
import type { BucketLike, Deps, Env, KvLike } from "../worker/src/env";
import { handle } from "../worker/src/index";
import { MAX_FULFIL_ATTEMPTS, type Order } from "../worker/src/orders";

const SITE_ORIGIN = "https://example.test";
const WEBHOOK_SECRET = "whsec_test_not_a_real_secret";
const PRINTER_SECRET = "printer_test_not_a_real_secret";
const NOW = 1_800_000_000_000;
const BUYER = { name: "Ada Example", email: "ada@example.test", line1: "1 Rue de Test", city: "Paris", postal_code: "75001", country: "FR" };

class FakeKv implements KvLike {
  readonly values = new Map<string, string>();
  readonly ttl = new Map<string, number | undefined>();
  async get(key: string) {
    return this.values.get(key) ?? null;
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.values.set(key, value);
    this.ttl.set(key, options?.expirationTtl);
  }
  async delete(key: string) {
    this.values.delete(key);
  }
  async list({ prefix }: { prefix: string; limit: number }) {
    return { keys: [...this.values.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })) };
  }
}

class FakeBucket implements BucketLike {
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, value: Uint8Array) {
    this.objects.set(key, value);
  }
  async get(key: string) {
    const value = this.objects.get(key);
    return value === undefined ? null : { arrayBuffer: async () => new Uint8Array(value).buffer as ArrayBuffer };
  }
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** A network where Stripe and the printer answer what the test tells them to. */
class FakeWorld {
  readonly kv = new FakeKv();
  readonly bucket = new FakeBucket();
  readonly calls: Call[] = [];
  stripeStatus = 200;
  /** Answers to successive order creations; 202 once exhausted. 0 is a network failure. */
  printerStatuses: number[] = [];
  /** What the printer says when asked about the order it accepted. */
  printOrder: { status: string; issues: unknown[]; merchantReference: string } = { status: "in_production", issues: [], merchantReference: "id-1" };
  printOrderReadStatus = 200;
  private ids = 0;

  readonly env: Env = {
    ORDERS: this.kv,
    ARTWORK: this.bucket,
    STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PRODIGI_API_KEY: "sandbox_test_not_a_real_key",
    PRODIGI_WEBHOOK_SECRET: PRINTER_SECRET,
    ADMIN_TOKEN: "admin-test-token",
    STRIPE_PRICE_ID: "price_test",
    PRODIGI_BASE_URL: "https://printer.test/v5",
    PRODIGI_SKU: "TEST-POSTER-30x40",
    PRODIGI_SHIPPING_METHOD: "standard",
    PRODIGI_ATTRIBUTES: '{"paperType":"BLP"}',
    ALLOWED_COUNTRIES: "FR, DE",
    SITE_ORIGIN,
    SITE_URL: `${SITE_ORIGIN}/spanart/`,
    PUBLIC_BASE_URL: "https://orders.test",
  };

  readonly deps: Deps = {
    now: () => NOW,
    randomId: () => `id-${++this.ids}`,
    fetch: async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      this.calls.push({ url, headers, body: String(init?.body ?? "") });
      if (url.startsWith("https://api.stripe.com/")) {
        if (this.stripeStatus !== 200) return new Response("{}", { status: this.stripeStatus });
        return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.test/pay/cs_test_1" });
      }
      if (init?.method === "GET") {
        if (this.printOrderReadStatus !== 200) return new Response("{}", { status: this.printOrderReadStatus });
        return Response.json({ data: { id: "ord_print_1", ...this.printOrder } });
      }
      const status = this.printerStatuses.shift() ?? 202;
      if (status === 0) throw new TypeError("network down");
      if (status !== 202) return new Response("{}", { status });
      return Response.json({ data: { id: "ord_print_1", status: "pending_submission" } }, { status: 202 });
    },
  };

  printerCalls(): Call[] {
    return this.calls.filter((call) => call.url === "https://printer.test/v5/orders");
  }

  order(id: string): Order {
    return JSON.parse(this.kv.values.get(`order:${id}`)!) as Order;
  }

  call(request: Request): Promise<Response> {
    return handle(request, this.env, this.deps);
  }
}

const pieces = showcaseSignals().slice(0, 3);
const garden = encodeGarden({ season: 0, pieces });

function checkoutRequest(body: unknown, origin = SITE_ORIGIN): Request {
  return new Request("https://orders.test/checkout", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function signature(payload: string, timestampMs: number, secret: string, separator: string): Promise<string> {
  const t = Math.floor(timestampMs / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`)));
  return `t=${t}${separator}v1=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function signed(event: unknown, timestampMs = NOW, secret = WEBHOOK_SECRET): Promise<Request> {
  const payload = JSON.stringify(event);
  return new Request("https://orders.test/stripe/webhook", { method: "POST", headers: { "stripe-signature": await signature(payload, timestampMs, secret, ",") }, body: payload });
}

/** The printer writes its signature header with a space after the comma. */
async function printerSigned(event: unknown, secret = PRINTER_SECRET): Promise<Request> {
  const payload = JSON.stringify(event);
  return new Request("https://orders.test/prodigi/webhook", { method: "POST", headers: { "x-prodigi-signature": await signature(payload, NOW, secret, ", ") }, body: payload });
}

function paidEvent(orderId: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        payment_status: "paid",
        metadata: { order_id: orderId },
        customer_details: { email: BUYER.email, name: BUYER.name },
        collected_information: { shipping_details: { name: BUYER.name, address: BUYER } },
        ...overrides,
      },
    },
  };
}

let world: FakeWorld;
let orderId: string;
beforeEach(async () => {
  world = new FakeWorld();
  const response = await world.call(checkoutRequest({ garden, kind: "month" }));
  expect(response.status).toBe(200);
  orderId = "id-1";
});

describe("checkout", () => {
  test("creates an unpaid order and a Stripe session for it", async () => {
    const order = world.order(orderId);
    expect(order).toMatchObject({ state: "created", kind: "month", attempts: 0, stripeSessionId: "cs_test_1" });
    expect(order.posterDigest).toBe(composePoster({ season: 0, pieces }, "month").digest);
    expect(world.kv.ttl.get(`order:${orderId}`)).toBeGreaterThan(0);

    const [stripe] = world.calls;
    const form = new URLSearchParams(stripe!.body);
    expect(stripe!.headers.authorization).toBe("Bearer sk_test_not_a_real_key");
    expect(stripe!.headers["idempotency-key"]).toBe(`checkout-${orderId}`);
    expect(form.get("line_items[0][price]")).toBe("price_test");
    expect(form.get("metadata[order_id]")).toBe(orderId);
    expect(form.get("shipping_address_collection[allowed_countries][1]")).toBe("DE");
    expect(form.get("success_url")).toBe("https://example.test/spanart/?order=paid");
  });

  test("answers the payment URL, to the page's origin only", async () => {
    const response = await world.call(checkoutRequest({ garden, kind: "session" }));
    expect(await response.json()).toMatchObject({ url: "https://checkout.stripe.test/pay/cs_test_1" });
    expect(response.headers.get("access-control-allow-origin")).toBe(SITE_ORIGIN);
    expect((await world.call(checkoutRequest({ garden, kind: "month" }, "https://evil.test"))).status).toBe(403);
  });

  test("refuses what is not a drawable garden, without calling Stripe", async () => {
    const before = world.calls.length;
    for (const body of [{ garden: "1!!!", kind: "month" }, { garden, kind: "year" }, { garden: 3, kind: "month" }, { kind: "month" }]) {
      expect((await world.call(checkoutRequest(body))).status).toBe(400);
    }
    const raw = new Request("https://orders.test/checkout", { method: "POST", headers: { origin: SITE_ORIGIN }, body: "{not json" });
    expect((await world.call(raw)).status).toBe(400);
    const huge = new Request("https://orders.test/checkout", { method: "POST", headers: { origin: SITE_ORIGIN }, body: "x".repeat(90_000) });
    expect((await world.call(huge)).status).toBe(413);
    expect(world.calls.length).toBe(before);
  });

  test("says so when the payment provider is down", async () => {
    world.stripeStatus = 500;
    const response = await world.call(checkoutRequest({ garden, kind: "month" }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "PAYMENT_UNAVAILABLE" });
  });
});

describe("paid order", () => {
  test("is redrawn at print size and sent to the printer once", async () => {
    expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(200);
    expect(world.order(orderId)).toMatchObject({ state: "submitted", printOrderId: "ord_print_1", attempts: 1 });

    const png = world.bucket.objects.get(`orders/${orderId}.png`)!;
    const view = new DataView(png.buffer, png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([3600, 4800]);

    const [print] = world.printerCalls();
    const sent = JSON.parse(print!.body);
    expect(print!.headers["x-api-key"]).toBe("sandbox_test_not_a_real_key");
    expect(print!.headers["idempotency-key"]).toBe(orderId);
    expect(sent).toMatchObject({
      submit: true,
      shippingMethod: "standard",
      merchantReference: orderId,
      recipient: { name: BUYER.name, email: BUYER.email, address: { line1: BUYER.line1, townOrCity: "Paris", postalOrZipCode: "75001", countryCode: "FR" } },
      items: [{ sku: "TEST-POSTER-30x40", quantity: 1, sizing: "fitPrintArea", attributes: { paperType: "BLP" }, assets: [{ printArea: "default", url: `https://orders.test/artwork/${orderId}/${world.order(orderId).artworkToken}.png` }] }],
    });
    // A paid order must not expire.
    expect(world.kv.ttl.get(`order:${orderId}`)).toBeUndefined();
  });

  test("a replayed webhook prints nothing more", async () => {
    await world.call(await signed(paidEvent(orderId)));
    const replay = await world.call(await signed(paidEvent(orderId)));
    expect(await replay.json()).toEqual({ received: true, already: "submitted" });
    expect(world.printerCalls().length).toBe(1);
  });

  test("the address is read from either place Stripe puts it", async () => {
    await world.call(await signed(paidEvent(orderId, { collected_information: undefined, shipping_details: { name: BUYER.name, address: BUYER } })));
    expect(world.order(orderId).state).toBe("submitted");
  });

  test("stores no name, email or address", async () => {
    await world.call(await signed(paidEvent(orderId)));
    const stored = [...world.kv.values.values()].join("\n");
    for (const personal of [BUYER.name, BUYER.email, BUYER.line1, BUYER.postal_code]) expect(stored).not.toContain(personal);
  });

  test("the printer can fetch the file with its token, and nobody without it", async () => {
    await world.call(await signed(paidEvent(orderId)));
    const token = world.order(orderId).artworkToken;
    const ok = await world.call(new Request(`https://orders.test/artwork/${orderId}/${token}.png`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    expect((await world.call(new Request(`https://orders.test/artwork/${orderId}/wrong-token.png`))).status).toBe(404);
    expect((await world.call(new Request(`https://orders.test/artwork/unknown/${token}.png`))).status).toBe(404);
  });
});

describe("when something fails after payment", () => {
  test("a printer outage makes Stripe retry, and the retry prints exactly once", async () => {
    world.printerStatuses = [503, 0];
    expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(503);
    expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(503);
    expect(world.order(orderId)).toMatchObject({ state: "created", attempts: 2 });

    expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(200);
    expect(world.order(orderId)).toMatchObject({ state: "submitted", attempts: 3 });
    const keys = world.printerCalls().map((call) => call.headers["idempotency-key"]);
    expect(keys).toEqual([orderId, orderId, orderId]);
  });

  test("a refusal by the printer goes to a person instead of being retried", async () => {
    world.printerStatuses = [422];
    expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(200);
    expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: "printer_refused_422" });
    await world.call(await signed(paidEvent(orderId)));
    expect(world.printerCalls().length).toBe(1);

    const denied = await world.call(new Request("https://orders.test/admin/attention"));
    expect(denied.status).toBe(401);
    const listed = await world.call(new Request("https://orders.test/admin/attention", { headers: { authorization: "Bearer admin-test-token" } }));
    expect(await listed.json()).toEqual({ orders: [{ id: orderId, reason: "printer_refused_422" }] });
  });

  test("retries are bounded", async () => {
    world.printerStatuses = Array.from({ length: MAX_FULFIL_ATTEMPTS }, () => 503);
    for (let i = 0; i < MAX_FULFIL_ATTEMPTS; i++) expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(503);
    expect((await world.call(await signed(paidEvent(orderId)))).status).toBe(200);
    expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: "too_many_attempts" });
    expect(world.printerCalls().length).toBe(MAX_FULFIL_ATTEMPTS);
  });

  test("no address, a vanished order, or a poster that would print differently: a person looks", async () => {
    await world.call(await signed(paidEvent(orderId, { collected_information: null, shipping_details: null })));
    expect(world.order(orderId).attentionReason).toBe("no_shipping_address");

    await world.call(await signed(paidEvent("gone")));
    expect(world.kv.values.get("attention:gone")).toBe("paid_order_missing");

    const second = new FakeWorld();
    await second.call(checkoutRequest({ garden, kind: "month" }));
    second.kv.values.set("order:id-1", JSON.stringify({ ...second.order("id-1"), posterDigest: `0x${"0".repeat(64)}` }));
    await second.call(await signed(paidEvent("id-1")));
    expect(second.order("id-1").attentionReason).toBe("poster_changed");
    expect(second.printerCalls().length).toBe(0);
  });
});

describe("what the printer reports after accepting", () => {
  const event = { id: "evt_1", type: "order.updated", occurredAt: "2026-12-01T10:00:00Z", data: { orderId: "ord_print_1" } };
  beforeEach(async () => {
    await world.call(await signed(paidEvent(orderId)));
  });

  test("an order in production, or a draft not processed yet, needs nobody", async () => {
    for (const printOrder of [{ status: "in_production", issues: [] }, { status: "draft", issues: [] }, { status: "shipped", issues: [] }]) {
      world.printOrder = { ...printOrder, merchantReference: orderId };
      expect((await world.call(await printerSigned(event))).status).toBe(200);
    }
    expect(world.order(orderId).state).toBe("submitted");
    expect(world.kv.values.has(`attention:${orderId}`)).toBe(false);
  });

  test("a hold, a refusal, a failure or a cancellation goes to a person, with the print order kept", async () => {
    for (const [printOrder, reason] of [
      [{ status: "on_hold", issues: [{ code: "payment_required" }] }, "printer_on_hold"],
      [{ status: "draft", issues: [{ code: "fulfilment_issue" }] }, "printer_draft"],
      [{ status: "failed", issues: [] }, "printer_failed"],
      [{ status: "cancelled", issues: [] }, "printer_cancelled"],
    ] as const) {
      world.printOrder = { ...printOrder, issues: [...printOrder.issues], merchantReference: orderId };
      expect((await world.call(await printerSigned(event))).status).toBe(200);
      expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: reason, printOrderId: "ord_print_1" });
    }
  });

  test("a forged report is refused, an unreadable order is retried, someone else's order is ignored", async () => {
    world.printOrder = { status: "failed", issues: [], merchantReference: orderId };
    expect((await world.call(await printerSigned(event, "another_secret"))).status).toBe(400);
    world.printOrderReadStatus = 500;
    expect((await world.call(await printerSigned(event))).status).toBe(503);
    world.printOrderReadStatus = 200;
    world.printOrder = { status: "failed", issues: [], merchantReference: "not-ours" };
    expect(await (await world.call(await printerSigned(event))).json()).toEqual({ received: true, ignored: true });
    expect(await (await world.call(await printerSigned({ ...event, data: {} }))).json()).toEqual({ received: true, ignored: true });
    expect(world.order(orderId).state).toBe("submitted");
  });
});

describe("webhook authenticity", () => {
  test("a wrong secret, a stale timestamp, a missing header and a changed body are refused", async () => {
    const event = paidEvent(orderId);
    expect((await world.call(await signed(event, NOW, "whsec_other"))).status).toBe(400);
    expect((await world.call(await signed(event, NOW - 10 * 60 * 1000))).status).toBe(400);
    expect((await world.call(new Request("https://orders.test/stripe/webhook", { method: "POST", body: JSON.stringify(event) }))).status).toBe(400);
    const good = await signed(event);
    const tampered = new Request(good.url, { method: "POST", headers: good.headers, body: JSON.stringify(paidEvent("id-2")) });
    expect((await world.call(tampered)).status).toBe(400);
    expect(world.printerCalls().length).toBe(0);
    expect(world.order(orderId).state).toBe("created");
  });

  test("events that are not a payment are acknowledged and ignored", async () => {
    for (const event of [{ type: "customer.created", data: { object: {} } }, paidEvent(orderId, { payment_status: "unpaid" }), paidEvent(orderId, { metadata: {} })]) {
      const response = await world.call(await signed(event));
      expect(await response.json()).toEqual({ received: true, ignored: true });
    }
    expect(world.order(orderId).state).toBe("created");
  });
});

test("anything else is not found", async () => {
  expect((await world.call(new Request("https://orders.test/"))).status).toBe(404);
  expect((await world.call(new Request("https://orders.test/checkout"))).status).toBe(404);
  expect((await world.call(new Request("https://orders.test/checkout", { method: "OPTIONS" }))).status).toBe(204);
});
