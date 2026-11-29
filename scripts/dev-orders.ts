// The order server on your machine, for working on the page's order flow. It runs the real
// request handler (worker/src/server.ts) against a pretend chain and a pretend printer, with
// everything in memory. No money, no network, nothing printed.
//
//   bun run scripts/dev-orders.ts [port] [pageOrigin]
//   ORDER_URL=http://127.0.0.1:8799 bun run build:web && bun run serve
//
// The pretend chain makes five blocks a second and accepts any signature. A payment exists
// once it is posted to /dev/mine, which is what a pretend wallet does in place of
// broadcasting (see docs/development.md).

import type { ChainReceipt, ChainReader, Transfer } from "../worker/src/chain";
import { chainOf, transfersIn } from "../worker/src/chain";
import type { Deps, Env } from "../worker/src/env";
import { handle, sweep } from "../worker/src/server";

const [port = "8799", pageOrigin = "http://127.0.0.1:4173"] = process.argv.slice(2);
const CHAIN_ID = "84532";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** Fast blocks, so the minutes the sweep leaves to the page pass in half a minute here. */
const BLOCK_MS = 200;
const SWEEP_MS = 10_000;
const MAX_MINE_BYTES = 1_000;
/** A made-up receiving address: nobody's wallet. */
const PAY_TO = `0x${"aa".repeat(20)}`;
const started = Date.now();
const token = chainOf(CHAIN_ID)!.token;

const kv = new Map<string, string | Uint8Array>();
/** When each key was last written: like the real store, a key takes one write a second. */
const written = new Map<string, number>();
function touch(key: string): void {
  const last = written.get(key);
  if (last !== undefined && Date.now() - last < 1_000) throw new Error(`KV PUT failed: 429 Too Many Requests (${key})`);
  written.set(key, Date.now());
}
const receipts = new Map<string, ChainReceipt>();
const claims = new Map<string, string>();
const head = () => 1_000n + BigInt(Math.floor((Date.now() - started) / BLOCK_MS));
const word = (hex: string) => `0x${hex.replace(/^0x/, "").toLowerCase().padStart(64, "0")}`;

const chain: ChainReader = {
  chainId: async () => Number(CHAIN_ID),
  blockNumber: async () => head(),
  receipt: async (hash) => receipts.get(hash.toLowerCase()) ?? null,
  async transfers(tokenAddress, from, to, fromBlock, toBlock) {
    const found: Transfer[] = [];
    for (const [hash, receipt] of receipts) {
      if (receipt.blockNumber < fromBlock || receipt.blockNumber > toBlock) continue;
      found.push(...transfersIn(receipt, tokenAddress, hash).filter((transfer) => transfer.from === from.toLowerCase() && transfer.to === to.toLowerCase()));
    }
    return found;
  },
  signed: async (_address, _message, signature) => signature.length > 2,
};

const env: Env = {
  ORDERS: {
    // Text and binary values share one map here; the server asks for each by its own type.
    get: (async (key: string, type?: "arrayBuffer") => {
      const value = kv.get(key);
      if (value === undefined) return null;
      return type === undefined ? (value as string) : (new Uint8Array(value as Uint8Array).buffer as ArrayBuffer);
    }) as Env["ORDERS"]["get"],
    put: async (key, value) => {
      touch(key);
      kv.set(key, value);
    },
    delete: async (key) => {
      touch(key);
      kv.delete(key);
    },
    // A page at a time, like the real store: the cursor is the last name handed out.
    list: async ({ prefix, limit, cursor }) => {
      const names = [...kv.keys()].filter((name) => name.startsWith(prefix) && (cursor === undefined || name > cursor)).sort();
      const page = names.slice(0, limit);
      return { keys: page.map((name) => ({ name })), list_complete: names.length <= limit, ...(names.length <= limit ? {} : { cursor: page.at(-1)! }) };
    },
  },
  LEDGER: { idFromName: () => "payments", get: () => ({ fetch: async () => new Response("unused", { status: 500 }) }) },
  PRODIGI_API_KEY: "test_dev",
  PRODIGI_CALLBACK_TOKEN: "dev-callback",
  ADDRESS_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
  ADMIN_TOKEN: "dev-admin",
  CHAIN_ID,
  RPC_URL: "http://unused.invalid",
  PAY_TO,
  MIN_CONFIRMATIONS: "5",
  LOG_RANGE_BLOCKS: "200",
  PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com/v4.0",
  PRODIGI_SKU: "GLOBAL-FAP-12X16",
  PRODIGI_SHIPPING_METHOD: "Standard",
  PRODIGI_ATTRIBUTES: "{}",
  ALLOWED_COUNTRIES: "FR,BE,DE,ES,IT,NL",
  SITE_ORIGIN: pageOrigin,
  PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
};

let printed = 0;
const deps: Deps = {
  now: () => Date.now(),
  randomId: () => crypto.randomUUID(),
  chain,
  ledger: {
    async claim(hash, orderId) {
      const held = claims.get(hash.toLowerCase()) ?? orderId;
      claims.set(hash.toLowerCase(), held);
      return held;
    },
  },
  // The pretend printer: takes every order, and says so here.
  async fetch(url, init) {
    const order = JSON.parse(String(init?.body ?? "{}")) as { merchantReference?: string; recipient?: { address?: { countryCode?: string } } };
    console.log(`printer: order ${order.merchantReference} to ${order.recipient?.address?.countryCode} (${url})`);
    return Response.json({ outcome: "Created", order: { id: `ord_dev_${++printed}`, status: { stage: "InProgress", issues: [], details: {} } } });
  },
};

/** What a pretend wallet posts in place of broadcasting a USDC transfer. */
async function mine(request: Request): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_MINE_BYTES) return new Response("too large", { status: 413 });
  const { hash, from, to, units } = JSON.parse(raw) as Record<string, string>;
  if (![hash, from, to, units].every((value) => typeof value === "string")) return new Response("bad transfer", { status: 400 });
  receipts.set(hash!.toLowerCase(), { succeeded: true, blockNumber: head() + 1n, logs: [{ address: token, topics: [TRANSFER_TOPIC, word(from!), word(to!)], data: word(BigInt(units!).toString(16)) }] });
  console.log(`chain: ${units} units from ${from} to ${to} in ${hash}`);
  return Response.json({ mined: true });
}

const devCors = { "access-control-allow-origin": pageOrigin, "access-control-allow-headers": "content-type" };
Bun.serve({
  port: Number(port),
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/dev/mine") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: devCors });
      const response = await mine(request);
      for (const [name, value] of Object.entries(devCors)) response.headers.set(name, value);
      return response;
    }
    const response = await handle(request, env, deps);
    console.log(`${request.method} ${pathname} -> ${response.status}`);
    return response;
  },
});
// The scheduled sweep, as the platform would run it.
setInterval(() => void sweep(env, deps).catch((error) => console.error(`sweep failed: ${(error as Error).message}`)), SWEEP_MS);
console.log(`pretend order server on http://127.0.0.1:${port} for the page at ${pageOrigin}; payments go to ${PAY_TO}`);
