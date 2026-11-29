import { beforeEach, describe, expect, test } from "bun:test";
import { SessionBuilder } from "../fixtures/session";
import { showcaseSignals } from "../fixtures/showcase";
import { parseSession } from "../src/adapters/claude-code";
import { encodeGarden } from "../src/codec";
import { composePoster } from "../src/poster";
import { priceOf } from "../src/price";
import { type RunSignals, extractSignals } from "../src/signals";
import { describeTraits } from "../src/traits";
import { type ChainLog, type ChainReader, type ChainReceipt, type Transfer, chainOf, transfersIn, verifyPayment } from "../worker/src/chain";
import type { Deps, Env, KvLike } from "../worker/src/env";
import { SWEEP_GRACE_BLOCKS, handle, orderMessage, sweep } from "../worker/src/server";
import { type Ledger, PaymentLedger, durableLedger } from "../worker/src/ledger";
import { MAX_FULFIL_ATTEMPTS, type Order, SWEEP_MAX_ORDERS } from "../worker/src/orders";
import { ProviderError } from "../worker/src/shared";
import { seal, unseal } from "../worker/src/vault";

const SITE_ORIGIN = "https://example.test";
const CALLBACK_TOKEN = "callback-test-token";
const ADMIN = { authorization: "Bearer admin-test-token" };
const HEALTHY = { downloadAssets: "Complete", printReadyAssetsPrepared: "Complete", allocateProductionLocation: "Complete", inProduction: "InProgress", shipping: "NotStarted" };
const NOW = 1_800_000_000_000;
const BUYER = { name: "Ada Example", email: "ada@example.test", line1: "1 Rue de Test", city: "Paris", postalCode: "75001", country: "fr" };

// Synthetic addresses. None of them is anyone's wallet.
// The tests run on Base itself, with the printer's sandbox: real prices, nothing printed.
const USDC = chainOf("8453")!.token;
const MERCHANT = `0x${"aa".repeat(20)}`;
const WALLET = `0x${"b1".repeat(20)}`;
const STRANGER = `0x${"c2".repeat(20)}`;
const OTHER_TOKEN = `0x${"d3".repeat(20)}`;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const HEAD = 5_000n;
const TX = `0x${"11".repeat(32)}`;
const TX_2 = `0x${"22".repeat(32)}`;
/** 32 zero bytes, base64. A test key, not a secret. */
const ADDRESS_KEY = btoa(String.fromCharCode(...new Uint8Array(32)));

/** The fake world's time. Each request, and each sweep, happens two seconds after the last. */
class Clock {
  ms = NOW;
}

/**
 * KV as Cloudflare runs it, where it matters: a key takes one write a second (the next one
 * fails), and a list comes a page at a time.
 */
class FakeKv implements KvLike {
  readonly values = new Map<string, string>();
  /** Binary values (the print files), kept apart so the text ones stay easy to read in tests. */
  readonly bytes = new Map<string, Uint8Array>();
  /** Until when each key lives, in seconds since the epoch; undefined for ever. */
  readonly expires = new Map<string, number | undefined>();
  private readonly written = new Map<string, number>();
  /** Keys whose writes fail, for tests of an outage. */
  refuses: (key: string) => boolean = () => false;
  constructor(private readonly clock: Clock) {}

  private touch(key: string): void {
    if (this.refuses(key)) throw new Error("KV PUT failed: 503 Service Unavailable");
    const last = this.written.get(key);
    if (last !== undefined && this.clock.ms - last < 1_000) throw new Error(`KV PUT failed: 429 Too Many Requests (${key})`);
    this.written.set(key, this.clock.ms);
  }
  get(key: string): Promise<string | null>;
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  async get(key: string, type?: "arrayBuffer"): Promise<string | ArrayBuffer | null> {
    if (type === undefined) return this.values.get(key) ?? null;
    const value = this.bytes.get(key);
    return value === undefined ? null : (new Uint8Array(value).buffer as ArrayBuffer);
  }
  async put(key: string, value: string | Uint8Array, options?: { expirationTtl?: number; expiration?: number }) {
    this.touch(key);
    if (typeof value === "string") this.values.set(key, value);
    else this.bytes.set(key, value);
    this.expires.set(key, options?.expiration ?? (options?.expirationTtl === undefined ? undefined : Math.floor(this.clock.ms / 1000) + options.expirationTtl));
  }
  async delete(key: string) {
    this.touch(key);
    this.values.delete(key);
    this.bytes.delete(key);
  }
  async list({ prefix, limit, cursor }: { prefix: string; limit: number; cursor?: string }) {
    const names = [...this.values.keys()].filter((name) => name.startsWith(prefix) && (cursor === undefined || name > cursor)).sort();
    const page = names.slice(0, limit);
    const complete = names.length <= limit;
    return { keys: page.map((name) => ({ name })), list_complete: complete, ...(complete ? {} : { cursor: page.at(-1)! }) };
  }
}

const topic = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
const amount = (units: bigint) => `0x${units.toString(16).padStart(64, "0")}`;
function transferLog(from: string, to: string, units: bigint, token = USDC): ChainLog {
  return { address: token, topics: [TRANSFER_TOPIC, topic(from), topic(to)], data: amount(units) };
}

/** A chain that holds what the test puts on it. */
class FakeChain implements ChainReader {
  id = 8453;
  head = HEAD;
  down = false;
  readonly receipts = new Map<string, ChainReceipt>();
  /** Signatures this chain will vouch for, as "address|message|signature". */
  readonly signatures = new Set<string>();
  logQueries: [bigint, bigint][] = [];

  private up(): void {
    if (this.down) throw new ProviderError("chain", 0);
  }
  async chainId() {
    this.up();
    return this.id;
  }
  async blockNumber() {
    this.up();
    return this.head;
  }
  async receipt(hash: string) {
    this.up();
    return this.receipts.get(hash) ?? null;
  }
  async transfers(token: string, from: string, to: string, fromBlock: bigint, toBlock: bigint) {
    this.up();
    this.logQueries.push([fromBlock, toBlock]);
    const found: Transfer[] = [];
    for (const [hash, receipt] of this.receipts) {
      if (!receipt.succeeded || receipt.blockNumber < fromBlock || receipt.blockNumber > toBlock) continue;
      found.push(...transfersIn(receipt, token, hash).filter((transfer) => transfer.from === from.toLowerCase() && transfer.to === to.toLowerCase()));
    }
    return found;
  }
  async signed(address: string, message: string, signature: string) {
    this.up();
    return this.signatures.has(`${address}|${message}|${signature}`);
  }

  /** Put a transaction on the chain. */
  mine(hash: string, logs: ChainLog[], blockNumber = HEAD + 1n, succeeded = true): void {
    this.receipts.set(hash, { succeeded, blockNumber, logs });
    if (blockNumber > this.head) this.head = blockNumber;
  }
}

class FakeLedger implements Ledger {
  readonly claims = new Map<string, string>();
  async claim(hash: string, orderId: string) {
    const held = this.claims.get(hash) ?? orderId;
    this.claims.set(hash, held);
    return held;
  }
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** A network where the chain and the printer answer what the test tells them to. */
class FakeWorld {
  readonly clock = new Clock();
  readonly kv = new FakeKv(this.clock);
  readonly chain = new FakeChain();
  readonly ledger = new FakeLedger();
  readonly calls: Call[] = [];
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
    // The ledger is injected through `deps`; the binding itself is exercised in its own tests.
    LEDGER: { idFromName: () => "payments", get: () => ({ fetch: async () => new Response("unused", { status: 500 }) }) },
    PRODIGI_API_KEY: "test_not_a_real_key",
    PRODIGI_CALLBACK_TOKEN: CALLBACK_TOKEN,
    ADDRESS_KEY,
    ADMIN_TOKEN: "admin-test-token",
    CHAIN_ID: "8453",
    RPC_URL: "https://rpc.test",
    PAY_TO: MERCHANT,
    MIN_CONFIRMATIONS: "3",
    LOG_RANGE_BLOCKS: "100",
    PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com/v4.0",
    PRODIGI_SKU: "TEST-POSTER-30x40",
    PRODIGI_SHIPPING_METHOD: "Standard",
    PRODIGI_ATTRIBUTES: '{"paperType":"BLP"}',
    ALLOWED_COUNTRIES: "FR, DE",
    SITE_ORIGIN,
    PUBLIC_BASE_URL: "https://orders.test",
  };

  readonly deps: Deps = {
    now: () => this.clock.ms,
    randomId: () => `id-${++this.ids}`,
    chain: this.chain,
    ledger: this.ledger,
    fetch: async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      this.calls.push({ url, headers, body: String(init?.body ?? "") });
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
    return this.calls.filter((call) => call.url === "https://api.sandbox.prodigi.com/v4.0/orders");
  }

  order(id: string): Order {
    return JSON.parse(this.kv.values.get(`order:${id}`)!) as Order;
  }

  call(request: Request): Promise<Response> {
    this.clock.ms += 2_000;
    return handle(request, this.env, this.deps);
  }

  sweep(): Promise<void> {
    this.clock.ms += 2_000;
    return sweep(this.env, this.deps);
  }

  post(path: string, body: unknown, origin = SITE_ORIGIN): Promise<Response> {
    return this.call(new Request(`https://orders.test${path}`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }));
  }

  /** Create an order; answers what the page is told. The order ids are id-1, id-3, id-5… */
  async quote(garden: string, kind = "month", shipping: unknown = BUYER): Promise<{ orderId: string; units: string; usdc: number; message: string; [key: string]: unknown }> {
    const response = await this.post("/order", { garden, kind, shipping });
    expect(response.status).toBe(200);
    return (await response.json()) as never;
  }

  /** Have a wallet sign for an order, as a real wallet would. */
  async sign(orderId: string, wallet = WALLET): Promise<Response> {
    const signature = `0x${"5e".repeat(65)}`;
    this.chain.signatures.add(`${wallet}|${orderMessage(this.order(orderId))}|${signature}`);
    return this.post("/intent", { orderId, address: wallet, signature });
  }

  /** Mine a payment and let it get deep enough to count. */
  pay(hash: string, units: bigint, { from = WALLET, to = MERCHANT, token = USDC, block = this.chain.head + 1n } = {}): void {
    this.chain.mine(hash, [transferLog(from, to, units, token)], block);
    this.chain.head = block + 2n;
  }

  confirm(orderId: string, txHash = TX): Promise<Response> {
    return this.post("/confirm", { orderId, txHash });
  }
}

/** A plant of a chosen size: `modelSteps` model calls, each with one tool call. */
function plant(modelSteps: number, toolsEach = 1): RunSignals {
  const turn = Array.from({ length: modelSteps }, () => ({ thinkMs: 500, tokens: 4_000, tools: Array.from({ length: toolsEach }, () => ({ name: "Read", ms: 50 })) }));
  return extractSignals(parseSession(new SessionBuilder().turn(turn).build())[0]!.spans);
}

const pieces = showcaseSignals().slice(0, 3);
const garden = encodeGarden({ season: 0, pieces });
const single = (signals: RunSignals) => encodeGarden({ season: 0, pieces: [signals] });
const GARDEN_UNITS = 79_000_000n;

/** The printer's callbacks are unsigned; only the token in the address lets them in. */
function printerCallback(event: unknown, token = CALLBACK_TOKEN): Request {
  return new Request(`https://orders.test/prodigi/callback/${token}`, { method: "POST", body: JSON.stringify(event) });
}

let world: FakeWorld;
let orderId: string;
beforeEach(async () => {
  world = new FakeWorld();
  orderId = (await world.quote(garden)).orderId;
});

/** An order that is signed for and paid on the chain, ready to be confirmed. */
async function signedAndPaid(): Promise<void> {
  await world.sign(orderId);
  world.pay(TX, GARDEN_UNITS);
}

describe("an order", () => {
  test("is quoted before anything is signed: what to pay, to whom, on which chain", async () => {
    const quote = await world.quote(garden, "session");
    expect(quote).toEqual({
      orderId: "id-3",
      posterDigest: composePoster({ season: 0, pieces }, "session").digest,
      usdc: 79,
      units: "79000000",
      tier: "Garden",
      chainId: 8453,
      token: USDC,
      payTo: MERCHANT,
      message: "spanart order id-3\n79 USDC on Base for one printed poster.",
    });
    const order = world.order("id-3");
    expect(order).toMatchObject({ state: "created", kind: "session", attempts: 0, createdBlock: HEAD.toString(), amountUnits: "79000000", amountUsdc: 79 });
    // Unpaid, it is forgotten a day after it was created, address included.
    expect(world.kv.expires.get("order:id-3")).toBe(Math.floor(order.createdAt / 1000) + 24 * 60 * 60);
  });

  test("is priced by the size of the plant, and flat for a garden", async () => {
    const sizes = [plant(1, 0), plant(4), plant(12), showcaseSignals()[2]!, showcaseSignals()[0]!];
    expect(sizes.map((signals) => describeTraits(signals).size)).toEqual(["Sprout", "Sapling", "Tree", "Elder", "Grove"]);
    const quoted = [];
    for (const signals of sizes) quoted.push((await world.quote(single(signals), "session")).usdc);
    expect(quoted).toEqual([35, 35, 45, 59, 79]);
    // A garden costs as much as the dearest plant: adding a Sprout to a Grove saves nothing.
    expect(priceOf({ season: 0, pieces: [plant(1, 0), showcaseSignals()[0]!] })).toEqual({ usdc: 79, units: 79_000_000n, tier: "Garden" });
  });

  test("keeps the delivery address encrypted, and nothing else personal", async () => {
    const stored = [...world.kv.values.values()].join("\n");
    for (const personal of [BUYER.name, BUYER.email, BUYER.line1, BUYER.postalCode]) expect(stored).not.toContain(personal);
    expect(await unseal(world.order(orderId).shipping!, ADDRESS_KEY)).toEqual({ ...BUYER, country: "FR", line2: null, state: null });
  });

  test("answers the page's origin only", async () => {
    const response = await world.post("/order", { garden, kind: "month", shipping: BUYER });
    expect(response.headers.get("access-control-allow-origin")).toBe(SITE_ORIGIN);
    expect((await world.post("/order", { garden, kind: "month", shipping: BUYER }, "https://evil.test")).status).toBe(403);
    expect((await world.call(new Request("https://orders.test/order", { method: "OPTIONS" }))).status).toBe(204);
  });

  test("is refused when it is not a drawable garden", async () => {
    for (const body of [{ garden: "1!!!", kind: "month" }, { garden, kind: "year" }, { garden: 3, kind: "month" }, { kind: "month" }]) {
      expect((await world.post("/order", { ...body, shipping: BUYER })).status).toBe(400);
    }
    const raw = new Request("https://orders.test/order", { method: "POST", headers: { origin: SITE_ORIGIN }, body: "{not json" });
    expect((await world.call(raw)).status).toBe(400);
    const huge = new Request("https://orders.test/order", { method: "POST", headers: { origin: SITE_ORIGIN }, body: "x".repeat(90_001) });
    expect((await world.call(huge)).status).toBe(413);
  });

  test("is refused without an address we can ship to", async () => {
    const bad = [undefined, "Paris", { ...BUYER, name: "" }, { ...BUYER, line1: undefined }, { ...BUYER, country: "US" }, { ...BUYER, email: "not an email" }, { ...BUYER, city: "x".repeat(81) }, { ...BUYER, postalCode: 75001 }];
    for (const shipping of bad) {
      const response = await world.post("/order", { garden, kind: "month", shipping });
      expect([response.status, await response.json()]).toEqual([400, { error: "BAD_ADDRESS" }]);
    }
    // The email is optional; the rest of the address is not.
    await world.quote(garden, "month", { ...BUYER, email: undefined, line2: "Bât. B", state: "IDF" });
  });
});

describe("on a test network", () => {
  const testnet = () => {
    const other = new FakeWorld();
    other.env.CHAIN_ID = "84532";
    other.chain.id = 84532;
    return other;
  };

  test("a poster costs a hundredth, in the test network's own USDC, and that amount pays", async () => {
    const other = testnet();
    const quote = await other.quote(garden);
    expect(quote).toMatchObject({ usdc: 0.79, units: "790000", chainId: 84532, token: chainOf("84532")!.token, message: `spanart order ${quote.orderId}\n0.79 USDC on Base for one printed poster.` });
    await other.sign(quote.orderId);
    other.pay(TX, 790_000n, { token: chainOf("84532")!.token });
    expect(await (await other.confirm(quote.orderId)).json()).toEqual({ state: "submitted" });
  });

  test("the hundredth is exact for every price, and never applies on Base", () => {
    for (const signals of [plant(1, 0), plant(12), showcaseSignals()[2]!, showcaseSignals()[0]!]) {
      const real = priceOf({ season: 0, pieces: [signals] });
      expect(priceOf({ season: 0, pieces: [signals] }, true).units * 100n).toBe(real.units);
    }
    expect(priceOf({ season: 0, pieces }, false).units).toBe(GARDEN_UNITS);
  });
});

describe("the paying wallet", () => {
  test("signs for the order, and only its transfer can pay", async () => {
    expect(await (await world.sign(orderId)).json()).toEqual({ state: "created" });
    expect(world.order(orderId).payer).toBe(WALLET);
    // The sweep now knows to look for this order's payment.
    expect(world.kv.values.has(`open:${orderId}`)).toBe(true);
    expect(await (await world.post("/status", { orderId })).json()).toEqual({ state: "created", signed: true });
  });

  test("a signature that is not this wallet's, or for another order, is refused", async () => {
    const signature = `0x${"5e".repeat(65)}`;
    world.chain.signatures.add(`${WALLET}|spanart order other\n79 USDC on Base for one printed poster.|${signature}`);
    for (const body of [{ orderId, address: WALLET, signature }, { orderId, address: STRANGER, signature }]) {
      const response = await world.post("/intent", body);
      expect([response.status, await response.json()]).toEqual([400, { error: "BAD_SIGNATURE" }]);
    }
    expect(world.order(orderId).payer).toBeUndefined();
  });

  test("malformed requests and unknown orders are refused", async () => {
    const signature = `0x${"5e".repeat(65)}`;
    for (const body of [{ orderId, address: "0x1234", signature }, { orderId, address: WALLET, signature: "nope" }, { address: WALLET, signature }]) {
      expect((await world.post("/intent", body)).status).toBe(400);
    }
    expect((await world.post("/intent", { orderId: "gone", address: WALLET, signature })).status).toBe(404);
    expect((await world.post("/status", { orderId: "gone" })).status).toBe(404);
    expect((await world.post("/confirm", { orderId, txHash: "0x12" })).status).toBe(400);
    expect((await world.confirm("gone")).status).toBe(404);
  });
});

describe("a payment", () => {
  test("that pays is redrawn at print size and sent to the printer once", async () => {
    await signedAndPaid();
    const response = await world.confirm(orderId);
    expect([response.status, await response.json()]).toEqual([200, { state: "submitted" }]);
    expect(world.order(orderId)).toMatchObject({ state: "submitted", printOrderId: "ord_print_1", attempts: 1, txHash: TX });

    const png = world.kv.bytes.get(`artwork:${orderId}`)!;
    // The file is kept a month for the printer, not for ever.
    expect(world.kv.expires.get(`artwork:${orderId}`)).toBe(Math.floor(world.clock.ms / 1000) + 30 * 24 * 60 * 60);
    const view = new DataView(png.buffer, png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([3600, 4800]);

    const [print] = world.printerCalls();
    expect(print!.headers["x-api-key"]).toBe("test_not_a_real_key");
    expect(JSON.parse(print!.body)).toMatchObject({
      idempotencyKey: orderId,
      shippingMethod: "Standard",
      callbackUrl: `https://orders.test/prodigi/callback/${CALLBACK_TOKEN}`,
      merchantReference: orderId,
      recipient: { name: BUYER.name, email: BUYER.email, address: { line1: BUYER.line1, townOrCity: "Paris", postalOrZipCode: "75001", countryCode: "FR" } },
      items: [{ sku: "TEST-POSTER-30x40", copies: 1, sizing: "fitPrintArea", attributes: { paperType: "BLP" }, assets: [{ printArea: "default", url: `https://orders.test/artwork/${orderId}/${world.order(orderId).artworkToken}.png` }] }],
    });
    // A paid order must not expire, the sweep is done with it, and the printer having the
    // address, ours is gone.
    expect(world.kv.expires.get(`order:${orderId}`)).toBeUndefined();
    expect(world.kv.values.has(`open:${orderId}`)).toBe(false);
    expect(world.order(orderId).shipping).toBeUndefined();
  });

  test("confirmed twice prints nothing more", async () => {
    await signedAndPaid();
    await world.confirm(orderId);
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
    expect(world.printerCalls().length).toBe(1);
  });

  test("waits while the transaction is not mined, or not deep enough", async () => {
    await world.sign(orderId);
    const unmined = await world.confirm(orderId);
    expect([unmined.status, await unmined.json()]).toEqual([202, { state: "pending", confirmations: 0, needed: 3 }]);

    world.chain.mine(TX, [transferLog(WALLET, MERCHANT, GARDEN_UNITS)]);
    world.chain.head += 1n;
    const shallow = await world.confirm(orderId);
    expect([shallow.status, await shallow.json()]).toEqual([202, { state: "pending", confirmations: 2, needed: 3 }]);
    expect(world.order(orderId).state).toBe("created");

    world.chain.head += 1n;
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
  });

  describe("is refused, and nothing is printed, when", () => {
    const refused = async (reason: string, status = 400) => {
      const response = await world.confirm(orderId);
      expect([response.status, await response.json()]).toEqual([status, { error: reason }]);
      expect(world.order(orderId).state).toBe("created");
      expect(world.printerCalls().length).toBe(0);
    };

    test("nobody signed for the order", async () => {
      world.pay(TX, GARDEN_UNITS);
      await refused("NOT_SIGNED", 409);
    });

    test("the transaction failed", async () => {
      await world.sign(orderId);
      world.chain.mine(TX, [transferLog(WALLET, MERCHANT, GARDEN_UNITS)], HEAD + 1n, false);
      world.chain.head += 5n;
      await refused("TX_FAILED");
    });

    test("it pays someone else", async () => {
      await world.sign(orderId);
      world.pay(TX, GARDEN_UNITS, { to: STRANGER });
      await refused("NO_TRANSFER");
    });

    test("it is another token, even one that imitates the transfer event", async () => {
      await world.sign(orderId);
      world.pay(TX, GARDEN_UNITS, { token: OTHER_TOKEN });
      await refused("NO_TRANSFER");
    });

    test("it comes from a wallet that did not sign for the order", async () => {
      await world.sign(orderId);
      world.pay(TX, GARDEN_UNITS, { from: STRANGER });
      await refused("WRONG_PAYER");
    });

    test("it is short, even by the price of the tier below", async () => {
      await world.sign(orderId);
      world.pay(TX, 59_000_000n);
      await refused("UNDERPAID");
      world.pay(TX_2, GARDEN_UNITS - 1n);
      const response = await world.confirm(orderId, TX_2);
      expect(await response.json()).toEqual({ error: "UNDERPAID" });
    });

    test("it was made before the order existed", async () => {
      await world.sign(orderId);
      world.pay(TX, GARDEN_UNITS, { block: HEAD });
      await refused("TOO_EARLY");
    });

    test("it already paid for another order", async () => {
      // Two orders signed by the same wallet, one payment: it prints one poster, not two.
      const second = (await world.quote(garden)).orderId;
      await world.sign(second);
      await signedAndPaid();
      await world.confirm(orderId);
      const response = await world.confirm(second);
      expect([response.status, await response.json()]).toEqual([400, { error: "TX_ALREADY_USED" }]);
      expect(world.order(second).state).toBe("created");
      expect(world.printerCalls().length).toBe(1);
    });

    test("the chain cannot be read: nothing is concluded", async () => {
      await signedAndPaid();
      world.chain.down = true;
      await refused("CHAIN_UNAVAILABLE", 503);
      world.chain.down = false;
      expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
    });
  });

  test("the page's word on which order it paid for is taken, even when a newer order is open", async () => {
    await world.sign(orderId);
    world.chain.head += 1n;
    const newer = (await world.quote(garden)).orderId;
    await world.sign(newer);
    world.pay(TX, GARDEN_UNITS);
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
    expect(world.order(newer).state).toBe("created");
  });

  test("more than the price, or the price in two transfers of one transaction, pays", async () => {
    await world.sign(orderId);
    world.chain.mine(TX, [transferLog(WALLET, MERCHANT, 40_000_000n), transferLog(WALLET, MERCHANT, 40_000_000n)]);
    world.chain.head += 5n;
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
  });
});

describe("the scheduled sweep", () => {
  /** Run the sweep once the chain has moved past the time it leaves to the page. */
  const sweepLater = async () => {
    world.chain.head += SWEEP_GRACE_BLOCKS;
    await world.sweep();
  };
  /** A second order by the same wallet, started after the first. */
  const secondOrder = async () => {
    world.chain.head += 1n;
    const id = (await world.quote(single(plant(1, 0)), "session")).orderId;
    await world.sign(id);
    return id;
  };

  test("finds the payment of an order whose page was closed, and prints it", async () => {
    await signedAndPaid();
    await sweepLater();
    expect(world.order(orderId)).toMatchObject({ state: "submitted", txHash: TX });
    expect(world.printerCalls().length).toBe(1);
    await sweepLater();
    expect(world.printerCalls().length).toBe(1);
  });

  test("leaves a recent payment to the page, which knows what it paid for", async () => {
    await signedAndPaid();
    await world.sweep();
    expect(world.order(orderId).state).toBe("created");
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
  });

  test("never looks for an order nobody signed for: any transfer could be claimed", async () => {
    world.pay(TX, GARDEN_UNITS);
    await sweepLater();
    expect(world.order(orderId).state).toBe("created");
    expect(world.chain.logQueries).toEqual([]);
  });

  test("gives a payment to the order the buyer started last before paying, not to one given up", async () => {
    // Signed for a garden, gave up, then ordered a single plant and paid for that.
    await world.sign(orderId);
    const second = await secondOrder();
    world.pay(TX, GARDEN_UNITS);
    await sweepLater();
    expect([world.order(orderId).state, world.order(second).state]).toEqual(["created", "submitted"]);
    expect(world.printerCalls().map((call) => JSON.parse(call.body).merchantReference)).toEqual([second]);
  });

  test("keeps a payment with the order it was made for when another is started afterwards", async () => {
    await signedAndPaid();
    const second = await secondOrder();
    await sweepLater();
    expect([world.order(orderId).state, world.order(second).state]).toEqual(["submitted", "created"]);
  });

  test("gives two payments to two orders, one each", async () => {
    await world.sign(orderId);
    const second = await secondOrder();
    world.pay(TX, GARDEN_UNITS);
    world.pay(TX_2, GARDEN_UNITS);
    await sweepLater();
    // The older order waits for the newer one to be settled, then takes what is left.
    expect([world.order(orderId).state, world.order(second).state]).toEqual(["created", "submitted"]);
    await sweepLater();
    expect([world.order(orderId).state, world.order(second).state]).toEqual(["submitted", "submitted"]);
    expect(world.printerCalls().length).toBe(2);
  });

  test("a payment too small for the newer order goes to the older one it can pay", async () => {
    const small = (await world.quote(single(plant(1, 0)), "session")).orderId;
    await world.sign(small);
    world.chain.head += 1n;
    const large = (await world.quote(garden)).orderId;
    await world.sign(large);
    world.pay(TX, 35_000_000n);
    await sweepLater();
    expect([world.order(small).state, world.order(large).state]).toEqual(["submitted", "created"]);
  });

  test("searches a bounded range each time, and picks up where it stopped", async () => {
    await world.sign(orderId);
    const start = BigInt(world.order(orderId).createdBlock) + 1n;
    world.chain.head += 1_000n;
    await world.sweep();
    // A long way behind: four ranges of 100 blocks, then it stops until the next run.
    expect(world.chain.logQueries).toEqual([0n, 100n, 200n, 300n].map((offset) => [start + offset, start + offset + 99n]));
    expect(world.order(orderId).scannedToBlock).toBe((start + 400n).toString());

    world.chain.logQueries = [];
    await world.sweep();
    await world.sweep();
    // Caught up: it stops short of the blocks left to the page, and has nothing more to read.
    const upTo = world.chain.head - SWEEP_GRACE_BLOCKS;
    expect(world.chain.logQueries.at(-1)).toEqual([start + 800n, upTo]);
    expect(world.order(orderId).scannedToBlock).toBe((upTo + 1n).toString());
    world.chain.logQueries = [];
    await world.sweep();
    expect(world.chain.logQueries).toEqual([]);
  });

  test("starts over when another wallet signs for the order", async () => {
    await world.sign(orderId);
    // Too young for the sweep to read anything yet: nothing is written.
    await sweepLater();
    expect(world.order(orderId).scannedToBlock).toBeUndefined();
    world.chain.head += 10n;
    await world.sweep();
    expect(world.order(orderId).scannedToBlock).toBe((HEAD + 11n).toString());
    await world.sign(orderId, STRANGER);
    expect(world.order(orderId)).toMatchObject({ payer: STRANGER });
    expect(world.order(orderId).scannedToBlock).toBeUndefined();
  });

  test("sends a paid order again after a printer outage, exactly once more", async () => {
    await signedAndPaid();
    world.printerStatuses = [503, 0];
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "paid" });
    // Still paid, still holding the address, still on the sweep's list.
    expect(world.order(orderId).shipping).toBeDefined();
    await world.sweep();
    expect(world.order(orderId)).toMatchObject({ state: "paid", attempts: 2 });
    await world.sweep();
    expect(world.order(orderId)).toMatchObject({ state: "submitted", attempts: 3 });
    await world.sweep();
    expect(world.printerCalls().map((call) => JSON.parse(call.body).idempotencyKey)).toEqual([orderId, orderId, orderId]);
  });

  test("forgets the marker of an order that expired", async () => {
    await world.sign(orderId);
    world.kv.values.delete(`order:${orderId}`);
    await world.sweep();
    expect(world.kv.values.has(`open:${orderId}`)).toBe(false);
  });

  test("one broken order does not keep the others from being served, and the run fails loudly", async () => {
    await world.sign(orderId);
    world.kv.values.set(`order:${orderId}`, "{not json");
    const second = await secondOrder();
    world.pay(TX, GARDEN_UNITS);
    world.chain.head += SWEEP_GRACE_BLOCKS;
    await expect(world.sweep()).rejects.toThrow("sweep: 1 order(s) failed");
    expect(world.order(second).state).toBe("submitted");
  });

  test("stops when the chain is down", async () => {
    await world.sign(orderId);
    world.chain.down = true;
    await expect(world.sweep()).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("at scale, the store's limits are respected", () => {
  // Every test in this file already runs against a store that refuses a second write to a
  // key within a second, as Cloudflare's does: a request that wrote an order twice would fail.

  test("an unpaid order is forgotten a day after it was created, however often the sweep rewrites it", async () => {
    await world.sign(orderId);
    const due = Math.floor(world.order(orderId).createdAt / 1000) + 24 * 60 * 60;
    for (let run = 0; run < 3; run++) {
      world.chain.head += 400n;
      await world.sweep();
    }
    expect(world.order(orderId).scannedToBlock).toBeDefined();
    expect(world.kv.expires.get(`order:${orderId}`)).toBe(due);
    expect(world.kv.expires.get(`open:${orderId}`)).toBe(due);
  });

  test("the sweep takes a page of open orders each run, and every order gets its turn", async () => {
    await world.sign(orderId);
    // Many signed, unpaid orders by other wallets, written straight into the store.
    const template = world.order(orderId);
    const total = SWEEP_MAX_ORDERS * 2 + 10;
    for (let n = 0; n < total; n++) {
      const id = `bulk-${String(n).padStart(4, "0")}`;
      world.kv.values.set(`order:${id}`, JSON.stringify({ ...template, id, payer: `0x${n.toString(16).padStart(40, "0")}` }));
      world.kv.values.set(`open:${id}`, "1");
    }
    world.chain.head += 400n;
    const searched = () => [...world.kv.values.keys()].filter((key) => key.startsWith("order:") && world.order(key.slice(6)).scannedToBlock !== undefined).length;

    await world.sweep();
    expect(searched()).toBe(SWEEP_MAX_ORDERS);
    // 250 blocks to read for each, a hundred at a time: the work of a run is bounded by its page.
    expect(world.chain.logQueries.length).toBe(SWEEP_MAX_ORDERS * 3);
    await world.sweep();
    expect(searched()).toBe(SWEEP_MAX_ORDERS * 2);
    await world.sweep();
    expect(searched()).toBe(total + 1);
    // The list is done: the next run starts from the top again.
    expect(world.kv.values.has("sweep:cursor")).toBe(false);
  });

  test("which order a payment is for does not depend on how the list is cut", async () => {
    // Order one was signed for and given up; order two, by the same wallet, was paid for.
    // Enough markers sit between them that a run sees the first without the second.
    await world.sign(orderId);
    world.chain.head += 1n;
    const second = (await world.quote(garden)).orderId;
    await world.sign(second);
    for (let n = 0; n < SWEEP_MAX_ORDERS - 1; n++) world.kv.values.set(`open:${orderId}-gone-${String(n).padStart(3, "0")}`, "1");
    world.pay(TX, GARDEN_UNITS);
    world.chain.head += SWEEP_GRACE_BLOCKS;

    await world.sweep();
    expect([world.order(orderId).state, world.order(second).state]).toEqual(["created", "created"]);
    await world.sweep();
    expect([world.order(orderId).state, world.order(second).state]).toEqual(["created", "submitted"]);
  });

  test("a store that refuses a write is an outage to retry, never a verdict", async () => {
    await signedAndPaid();
    world.kv.refuses = (key) => key === `order:${orderId}`;
    const response = await world.confirm(orderId);
    expect([response.status, await response.json()]).toEqual([503, { error: "STORE_UNAVAILABLE" }]);
    world.kv.refuses = () => false;
    // The printer was reached the first time; the same order sent again prints nothing more.
    world.printerOutcome = "AlreadyExists";
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "submitted" });
  });

  test("a run that dies before the printer every time is counted, then shown to a person", async () => {
    await signedAndPaid();
    world.kv.refuses = (key) => key === `artwork:${orderId}`;
    for (let i = 0; i < MAX_FULFIL_ATTEMPTS; i++) expect((await world.confirm(orderId)).status).toBe(503);
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "needs_attention" });
    expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: "too_many_attempts", txHash: TX });
    expect(world.printerCalls().length).toBe(0);
  });

  test("the printer's callbacks arriving in a burst are answered so they come again", async () => {
    await signedAndPaid();
    await world.confirm(orderId);
    world.printOrder = { stage: "Cancelled", issues: [], details: HEALTHY, merchantReference: orderId };
    world.kv.refuses = (key) => key === `order:${orderId}`;
    const event = { data: { order: { id: "ord_print_1" } } };
    expect((await world.call(printerCallback(event))).status).toBe(503);
    world.kv.refuses = () => false;
    expect((await world.call(printerCallback(event))).status).toBe(200);
    expect(world.order(orderId).attentionReason).toBe("printer_cancelled");
    // Told again about the same trouble: nothing more to write.
    expect((await world.call(printerCallback(event))).status).toBe(200);
  });
});

describe("when something fails after payment", () => {
  test("a refusal by the printer goes to a person, who can read the address to place it by hand", async () => {
    await signedAndPaid();
    world.printerStatuses = [422];
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "needs_attention" });
    expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: "printer_refused_422" });
    await world.confirm(orderId);
    world.chain.head += SWEEP_GRACE_BLOCKS;
    await world.sweep();
    expect(world.printerCalls().length).toBe(1);

    expect((await world.call(new Request("https://orders.test/admin/attention"))).status).toBe(401);
    expect((await world.call(new Request(`https://orders.test/admin/order/${orderId}`, { headers: { authorization: "Bearer guess" } }))).status).toBe(401);
    const listed = await world.call(new Request("https://orders.test/admin/attention", { headers: ADMIN }));
    expect(await listed.json()).toEqual({ orders: [{ id: orderId, reason: "printer_refused_422" }] });
    const detail = (await (await world.call(new Request(`https://orders.test/admin/order/${orderId}`, { headers: ADMIN }))).json()) as { order: Record<string, unknown>; shipping: unknown };
    expect(detail.shipping).toMatchObject({ name: BUYER.name, line1: BUYER.line1, country: "FR" });
    expect(detail.order).toMatchObject({ id: orderId, payer: WALLET, txHash: TX, amountUsdc: 79 });
    expect(detail.order.shipping).toBeUndefined();
    expect((await world.call(new Request("https://orders.test/admin/order/gone", { headers: ADMIN }))).status).toBe(404);
  });

  test("retries are bounded", async () => {
    await signedAndPaid();
    world.printerStatuses = Array.from({ length: MAX_FULFIL_ATTEMPTS }, () => 503);
    for (let i = 0; i < MAX_FULFIL_ATTEMPTS; i++) expect(await (await world.confirm(orderId)).json()).toEqual({ state: "paid" });
    expect(await (await world.confirm(orderId)).json()).toEqual({ state: "needs_attention" });
    expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: "too_many_attempts" });
    expect(world.printerCalls().length).toBe(MAX_FULFIL_ATTEMPTS);
  });

  test("a poster that would print differently than the one paid for is not printed", async () => {
    await signedAndPaid();
    world.kv.values.set(`order:${orderId}`, JSON.stringify({ ...world.order(orderId), posterDigest: `0x${"0".repeat(64)}` }));
    await world.confirm(orderId);
    expect(world.order(orderId).attentionReason).toBe("poster_changed");
    expect(world.printerCalls().length).toBe(0);
  });
});

describe("what the printer says", () => {
  // A CloudEvents payload, as in the printer's documentation.
  const event = { specversion: "1.0", type: "com.prodigi.order.status.stage.changed#InProgress", id: "evt_1", data: { order: { id: "ord_print_1" } } };

  test("an order it accepts with issues, or puts on hold, is kept and shown to a person", async () => {
    for (const [outcome, reason] of [["CreatedWithIssues", "printer_createdwithissues"], ["onHold", "printer_onhold"]] as const) {
      world = new FakeWorld();
      orderId = (await world.quote(garden)).orderId;
      await signedAndPaid();
      world.printerOutcome = outcome;
      await world.confirm(orderId);
      expect(world.order(orderId)).toMatchObject({ state: "needs_attention", attentionReason: reason, printOrderId: "ord_print_1" });
    }
  });

  test("an order it already has (a replay) is a normal success", async () => {
    await signedAndPaid();
    world.printerOutcome = "AlreadyExists";
    await world.confirm(orderId);
    expect(world.order(orderId)).toMatchObject({ state: "submitted", printOrderId: "ord_print_1" });
  });

  describe("later, by callback", () => {
    beforeEach(async () => {
      await signedAndPaid();
      await world.confirm(orderId);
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

test("the printer can fetch the file with its token, and nobody without it", async () => {
  await signedAndPaid();
  await world.confirm(orderId);
  const token = world.order(orderId).artworkToken;
  const ok = await world.call(new Request(`https://orders.test/artwork/${orderId}/${token}.png`));
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toBe("image/png");
  expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  expect((await world.call(new Request(`https://orders.test/artwork/${orderId}/wrong-token.png`))).status).toBe(404);
  expect((await world.call(new Request(`https://orders.test/artwork/unknown/${token}.png`))).status).toBe(404);
});

describe("a deployment mistake stops the server before it takes an order", () => {
  const broken = async (change: Partial<Env>, mutate: (world: FakeWorld) => void = () => {}) => {
    const other = new FakeWorld();
    Object.assign(other.env, change);
    mutate(other);
    await expect(other.post("/order", { garden, kind: "month", shipping: BUYER })).rejects.toThrow("assertion failed");
    expect(other.kv.values.size).toBe(0);
  };

  test("an unknown chain, a receiving address that is not one, a bound that is not a number", async () => {
    await broken({ CHAIN_ID: "1" });
    await broken({ PAY_TO: "0xREPLACE_WITH_YOUR_ADDRESS" });
    await broken({ MIN_CONFIRMATIONS: "0" });
    await broken({ LOG_RANGE_BLOCKS: "many" });
  });

  test("test money against the live printer", async () => {
    await broken({ CHAIN_ID: "84532", PRODIGI_BASE_URL: "https://api.prodigi.com/v4.0" }, (other) => {
      other.chain.id = 84532;
    });
  });

  test("an endpoint that serves another chain than the one configured", async () => {
    await broken({}, (other) => {
      other.chain.id = 84532;
    });
  });

  test("the accepted token follows from the chain and is Circle's", () => {
    expect(chainOf("8453")).toEqual({ token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", testnet: false });
    expect(chainOf("84532")).toEqual({ token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", testnet: true });
    expect(chainOf("1")).toBeNull();
  });
});

describe("reading a payment", () => {
  const expected = { token: USDC, payTo: MERCHANT, payer: WALLET, units: 10n, afterBlock: 10n, minConfirmations: 1n };

  test("only the token's own transfer events count, whatever their case", () => {
    const receipt: ChainReceipt = {
      succeeded: true,
      blockNumber: 12n,
      logs: [
        transferLog(WALLET, MERCHANT, 7n, USDC.toUpperCase().replace("0X", "0x")),
        transferLog(WALLET, MERCHANT, 9n, OTHER_TOKEN),
        // An approval, and a transfer event with an indexed amount (an NFT): not payments.
        { address: USDC, topics: [`0x${"8c".repeat(32)}`, topic(WALLET), topic(MERCHANT)], data: amount(5n) },
        { address: USDC, topics: [TRANSFER_TOPIC, topic(WALLET), topic(MERCHANT), amount(1n)], data: "0x" },
      ],
    };
    expect(transfersIn(receipt, USDC, TX)).toEqual([{ hash: TX, blockNumber: 12n, from: WALLET, to: MERCHANT, units: 7n }]);
  });

  test("a transfer to the merchant from someone else does not add up with the payer's", async () => {
    const chain = new FakeChain();
    chain.mine(TX, [transferLog(WALLET, MERCHANT, 6n), transferLog(STRANGER, MERCHANT, 6n)], 12n);
    expect(await verifyPayment(chain, TX, expected)).toEqual({ paid: false, pending: false, reason: "UNDERPAID" });
    chain.mine(TX_2, [transferLog(WALLET, MERCHANT, 6n), transferLog(WALLET, MERCHANT, 4n)], 12n);
    expect(await verifyPayment(chain, TX_2, expected)).toEqual({ paid: true, blockNumber: 12n });
  });
});

describe("the ledger", () => {
  class FakeStorage {
    readonly values = new Map<string, string>();
    async get(key: string) {
      return this.values.get(key);
    }
    async put(key: string, value: string) {
      this.values.set(key, value);
    }
  }
  const object = () => {
    const ledger = new PaymentLedger({ storage: new FakeStorage() });
    return { idFromName: (name: string) => name, get: () => ({ fetch: (input: string, init?: RequestInit) => ledger.fetch(new Request(input, init)) }) };
  };

  test("gives a transaction to the first order that claims it, and says so to the others", async () => {
    const ledger = durableLedger(object());
    expect(await ledger.claim(TX, "a")).toBe("a");
    expect(await ledger.claim(TX, "a")).toBe("a");
    expect(await ledger.claim(TX.toUpperCase().replace("0X", "0x"), "b")).toBe("a");
    expect(await ledger.claim(TX_2, "b")).toBe("b");
  });

  test("refuses what is not a claim, and an unreachable ledger is an outage, never a verdict", async () => {
    const ledger = durableLedger(object());
    await expect(ledger.claim("0x12", "a")).rejects.toMatchObject({ provider: "ledger", status: 400 });
    await expect(ledger.claim(TX, "")).rejects.toMatchObject({ provider: "ledger", status: 400 });
    const unreachable = durableLedger({
      idFromName: (name) => name,
      get: () => ({
        fetch: async () => {
          throw new Error("object unavailable");
        },
      }),
    });
    await expect(unreachable.claim(TX, "a")).rejects.toMatchObject({ provider: "ledger", status: 0 });
  });

  test("being unreachable leaves the order unpaid and says to try again", async () => {
    await signedAndPaid();
    world.deps.ledger = { claim: async () => Promise.reject(new ProviderError("ledger", 0)) };
    const response = await world.confirm(orderId);
    expect([response.status, await response.json()]).toEqual([503, { error: "LEDGER_UNAVAILABLE" }]);
    expect(world.order(orderId).state).toBe("created");
  });
});

describe("the address vault", () => {
  const address = { name: "Ada Example", email: null, line1: "1 Rue de Test", line2: null, city: "Paris", state: null, postalCode: "75001", country: "FR" };

  test("gives the address back to the right key only, and never encrypts twice alike", async () => {
    const sealed = await seal(address, ADDRESS_KEY);
    expect(await unseal(sealed, ADDRESS_KEY)).toEqual(address);
    expect(JSON.stringify(sealed)).not.toContain("Ada");
    expect((await seal(address, ADDRESS_KEY)).data).not.toBe(sealed.data);
    const otherKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
    await expect(unseal(sealed, otherKey)).rejects.toThrow();
    await expect(seal(address, btoa("too short"))).rejects.toThrow("assertion failed");
  });
});

test("the entry module exports handlers and the ledger class, nothing the platform would refuse", async () => {
  // Cloudflare reads every export of the entry as a handler or a Durable Object class: one
  // constant exported from it and the Worker does not start.
  const entry = (await import("../worker/src/index")) as Record<string, unknown>;
  expect(Object.keys(entry).sort()).toEqual(["PaymentLedger", "default"]);
  expect(Object.keys(entry.default as object).sort()).toEqual(["fetch", "scheduled"]);
});

test("anything else is not found", async () => {
  expect((await world.call(new Request("https://orders.test/"))).status).toBe(404);
  expect((await world.call(new Request("https://orders.test/order"))).status).toBe(404);
  expect((await world.call(new Request("https://orders.test/admin/nothing", { headers: ADMIN }))).status).toBe(404);
});
