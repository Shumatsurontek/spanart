import { beforeEach, describe, expect, test } from "bun:test";
import { showcaseSignals } from "../fixtures/showcase";
import { encodeGarden } from "../src/codec";
import { composePoster } from "../src/poster";
import type { BucketLike, Deps, Env, KvLike } from "../worker/src/env";
import { handle } from "../worker/src/index";
import { MAX_FULFIL_ATTEMPTS, type Order } from "../worker/src/orders";

const SITE_ORIGIN = "https://example.test";
const WEBHOOK_SECRET = "whsec_test_not_a_real_secret";
const CALLBACK_TOKEN = "callback-test-token";
const HEALTHY = { downloadAssets: "Complete", printReadyAssetsPrepared: "Complete", allocateProductionLocation: "Complete", inProduction: "InProgress", shipping: "NotStarted" };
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
  /** Answers to successive order creations; 200 once exhausted. 0 is a network failure. */
  printerStatuses: number[] = [];
  /** The outcome the printer gives when it accepts an order. */
  printerOutcome = "Created";
  /** What the printer says when asked about the order it accepted. */
  printOrder: { stage: string; issues: unknown[]; details: Record<string, string>; merchantReference: string } = { stage: "InProgress", issues: [], details: HEALTHY, merchantReference: "id-1" };
  printOrderReadStatus = 200;
  private ids = 0;

  readonly env: Env = {
    ORDERS: this.kv,
    ARTWORK: this.bucket,
    STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PRODIGI_API_KEY: "test_not_a_real_key",
    PRODIGI_CALLBACK_TOKEN: CALLBACK_TOKEN,
    ADMIN_TOKEN: "admin-test-token",
    STRIPE_PRICE_ID: "price_test",
    PRODIGI_BASE_URL: "https://printer.test/v4.0",
    PRODIGI_SKU: "TEST-POSTER-30x40",
    PRODIGI_SHIPPING_METHOD: "Standard",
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
        const { merchantReference, ...status } = this.printOrder;
        return Response.json({ outcome: "Ok", order: { id: "ord_print_1", merchantReference, status } });
      }
      const status = this.printerStatuses.shift() ?? 200;
      if (status === 0) throw new TypeError("network down");
      if (status !== 200) return new Response("{}", { status });
      return Response.json({ outcome: this.printerOutcome, order: { id: "ord_print_1", status: { stage: "InProgress", issues: [], details: {} } } });
    },
  };

  printerCalls(): Call[] {
    return this.calls.filter((call) => call.url === "https://printer.test/v4.0/orders");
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

/** The printer's callbacks are unsigned; only the token in the address lets them in. */
function printerCallback(event: unknown, token = CALLBACK_TOKEN): Request {
  return new Request(`https://orders.test/prodigi/callback/${token}`, { method: "POST", body: JSON.stringify(event) });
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
    expect(print!.headers["x-api-key"]).toBe("test_not_a_real_key");
    expect(sent).toMatchObject({
      idempotencyKey: orderId,
      shippingMethod: "Standard",
      callbackUrl: `https://orders.test/prodigi/callback/${CALLBACK_TOKEN}`,
      merchantReference: orderId,
      recipient: { name: BUYER.name, email: BUYER.email, address: { line1: BUYER.line1, townOrCity: "Paris", postalOrZipCode: "75001", countryCode: "FR" } },
      items: [{ sku: "TEST-POSTER-30x40", copies: 1, sizing: "fitPrintArea", attributes: { paperType: "BLP" }, assets: [{ printArea: "default", url: `https://orders.test/artwork/${orderId}/${world.order(orderId).artworkToken}.png` }] }],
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
    const keys = world.printerCalls().map((call) => JSON.parse(call.body).idempotencyKey);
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

describe("what the printer says", () => {
  // A CloudEvents payload, as in the printer's documentation.
  const event = { specversion: "1.0", type: "com.prodigi.order.status.stage.changed#InProgress", id: "evt_1", data: { order: { id: "ord_print_1" } } };

  test("an order it accepts with issues, or puts on hold, is kept and shown to a person", async () => {
    for (const [outcome, reason] of [["CreatedWithIssues", "printer_createdwithissues"], ["onHold", "printer_onhold"]] as const) {
      const other = new FakeWorld();
      await other.call(checkoutRequest({ garden, kind: "month" }));
      other.printerOutcome = outcome;
      expect((await other.call(await signed(paidEvent("id-1")))).status).toBe(200);
      expect(other.order("id-1")).toMatchObject({ state: "needs_attention", attentionReason: reason, printOrderId: "ord_print_1" });
    }
  });

  test("an order it already has (a replay) is a normal success", async () => {
    world.printerOutcome = "AlreadyExists";
    await world.call(await signed(paidEvent(orderId)));
    expect(world.order(orderId)).toMatchObject({ state: "submitted", printOrderId: "ord_print_1" });
  });

  describe("later, by callback", () => {
    beforeEach(async () => {
      await world.call(await signed(paidEvent(orderId)));
    });

    test("an order moving through production needs nobody", async () => {
      for (const stage of ["InProgress", "Complete"]) {
        world.printOrder = { stage, issues: [], details: HEALTHY, merchantReference: orderId };
        expect((await world.call(printerCallback(event))).status).toBe(200);
      }
      expect(world.order(orderId).state).toBe("submitted");
      expect(world.kv.values.has(`attention:${orderId}`)).toBe(false);
    });

    test("a cancellation, a failed step or an issue goes to a person, with the print order kept", async () => {
      for (const [printOrder, reason] of [
        [{ stage: "Cancelled", issues: [], details: HEALTHY }, "printer_cancelled"],
        [{ stage: "InProgress", issues: [], details: { ...HEALTHY, downloadAssets: "Error" } }, "printer_error"],
        [{ stage: "InProgress", issues: [{ errorCode: "order.items.assets.FailedToDownloaded" }], details: HEALTHY }, "printer_issue"],
      ] as const) {
        world.printOrder = { ...printOrder, issues: [...printOrder.issues], merchantReference: orderId };
        expect((await world.call(printerCallback(event))).status).toBe(200);
        expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: reason, printOrderId: "ord_print_1" });
      }
    });

    test("the callback's own content is never believed: the order is read back from the printer", async () => {
      // The payload claims a cancellation; the printer's record says the order is fine.
      const lying = { ...event, type: "com.prodigi.order.status.stage.changed#Cancelled", data: { order: { id: "ord_print_1", status: { stage: "Cancelled" } } } };
      world.printOrder = { stage: "InProgress", issues: [], details: HEALTHY, merchantReference: orderId };
      await world.call(printerCallback(lying));
      expect(world.order(orderId).state).toBe("submitted");
    });

    test("a wrong token is not found, an unreadable order is retried, someone else's order is ignored", async () => {
      world.printOrder = { stage: "Cancelled", issues: [], details: HEALTHY, merchantReference: orderId };
      expect((await world.call(printerCallback(event, "guessed-token"))).status).toBe(404);
      world.printOrderReadStatus = 500;
      expect((await world.call(printerCallback(event))).status).toBe(503);
      world.printOrderReadStatus = 200;
      world.printOrder = { stage: "Cancelled", issues: [], details: HEALTHY, merchantReference: "not-ours" };
      expect(await (await world.call(printerCallback(event))).json()).toEqual({ received: true, ignored: true });
      expect(await (await world.call(printerCallback({ ...event, data: {} }))).json()).toEqual({ received: true, ignored: true });
      expect((await world.call(new Request(`https://orders.test/prodigi/callback/${CALLBACK_TOKEN}`, { method: "POST", body: "{not json" }))).status).toBe(400);
      expect(world.order(orderId).state).toBe("submitted");
    });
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
