// What a poster costs to make and ship, read from Prodigi's quote endpoint (API v4, the
// version this account's keys work with). A quote creates nothing and charges nothing.
//
//   1. Put the SANDBOX key (it starts with test_) in .env.local, which is gitignored.
//      Never in a chat or a commit:   PRODIGI_API_KEY=test_...
//   2. bun run scripts/prodigi-quote.ts                         the two candidate posters
//      bun run scripts/prodigi-quote.ts --sku GLOBAL-FAP-18X24 --countries FR,DE,US
//      bun run scripts/prodigi-quote.ts --sku GLOBAL-BLP-12X16 --attributes '{"paperType":"BLP"}'
//      bun run scripts/prodigi-quote.ts --dry-run               print the requests, send nothing

const BASE_URL = "https://api.sandbox.prodigi.com/v4.0";
const TIMEOUT_MS = 20_000;
/** SKUs quoted in one run. */
const MAX_SKUS = 12;
const SHIPPING_METHOD = "Standard";
const CURRENCY = "EUR";
/** Selling prices the margin is shown for, in euros. */
const CANDIDATE_PRICES = [29, 35, 39, 45];

/** The two 30 x 40 cm (12 x 16 in) products measured so far, with the attributes they need. */
const CANDIDATES: { sku: string; attributes: Record<string, string> }[] = [
  { sku: "GLOBAL-BLP-12X16", attributes: { paperType: "BLP" } },
  { sku: "GLOBAL-FAP-12X16", attributes: {} },
];
const DEFAULT_COUNTRIES = ["FR", "DE", "ES", "IT", "NL", "BE", "GB", "US"];

interface Money {
  amount: string;
  currency: string;
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}
const dryRun = process.argv.includes("--dry-run");

/** The sandbox key. A live key is refused: this script has no reason to hold one. */
function apiKey(): string {
  if (dryRun) return "test_dry_run";
  const key = (process.env.PRODIGI_API_KEY ?? "").trim();
  if (key === "") throw new Error("PRODIGI_API_KEY is not set. Put it in .env.local (see the top of this file).");
  if (!key.startsWith("test_")) throw new Error("PRODIGI_API_KEY is not a sandbox key (those start with test_). Copy it from the sandbox dashboard.");
  return key;
}

/** Calls the API. Returns the parsed body, or why the API refused. */
async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<{ ok: true; data: unknown } | { ok: false; reason: string }> {
  if (dryRun) {
    console.log(`${method} ${BASE_URL}${path}${body === undefined ? "" : `\n  ${JSON.stringify(body)}`}`);
    return { ok: false, reason: "dry run" };
  }
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { "x-api-key": apiKey(), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401) {
    // Said once, clearly: every other line of output would otherwise be the same refusal.
    throw new Error("Prodigi refused the key (401). Check it is the sandbox key, copied whole.");
  }
  const parsed = (await response.json().catch(() => ({}))) as { outcome?: unknown; failures?: unknown };
  if (!response.ok) return { ok: false, reason: `${response.status} ${typeof parsed.outcome === "string" ? parsed.outcome : ""} ${JSON.stringify(parsed.failures ?? "").slice(0, 200)}`.trim() };
  return { ok: true, data: parsed };
}

function euros(money: Money | undefined): string {
  return money === undefined ? "?" : Number(money.amount).toFixed(2);
}

async function quote(items: { sku: string; attributes: Record<string, string> }[], countries: string[]): Promise<void> {
  for (const { sku, attributes } of items) {
    const product = await call("GET", `/products/${encodeURIComponent(sku)}`);
    if (!dryRun && !product.ok) {
      console.log(`\n${sku}: not in the catalogue (${product.reason})`);
      continue;
    }
    const description = product.ok ? ((product.data as { product?: { description?: string } }).product?.description ?? "") : "";
    console.log(`\n${sku}  ${description}`.trimEnd());
    for (const country of countries) {
      const quoted = await call("POST", "/quotes", {
        shippingMethod: SHIPPING_METHOD,
        destinationCountryCode: country,
        currencyCode: CURRENCY,
        items: [{ sku, copies: 1, attributes, assets: [{ printArea: "default" }] }],
      });
      if (!quoted.ok) {
        if (!dryRun) console.log(`  ${country}: ${quoted.reason}`);
        continue;
      }
      const cost = (quoted.data as { quotes?: { costSummary?: { items?: Money; shipping?: Money; totalTax?: Money; totalCost?: Money } }[] }).quotes?.[0]?.costSummary;
      const total = Number(cost?.totalCost?.amount);
      const left = CANDIDATE_PRICES.map((price) => `${price} → ${(price - total).toFixed(2)}`).join("   ");
      console.log(`  ${country}: print ${euros(cost?.items)} + shipping ${euros(cost?.shipping)} + tax ${euros(cost?.totalTax)} = ${euros(cost?.totalCost)} ${cost?.totalCost?.currency ?? ""}`);
      console.log(`      left at each price, before payment fees and your own charges:  ${left}`);
    }
  }
}

const skuFlag = flag("sku");
const items = skuFlag === undefined ? CANDIDATES : skuFlag.split(",").map((sku) => ({ sku: sku.trim(), attributes: JSON.parse(flag("attributes") ?? "{}") as Record<string, string> }));
if (items.length > MAX_SKUS) throw new Error(`at most ${MAX_SKUS} SKUs per run`);
await quote(items, (flag("countries")?.split(",") ?? DEFAULT_COUNTRIES).map((country) => country.trim().toUpperCase()));

export {};
