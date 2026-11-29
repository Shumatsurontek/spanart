// What a poster costs to make and ship, read from Prodigi's quote endpoint (API v5).
// A quote creates nothing and charges nothing.
//
//   1. Put the key from Prodigi's SANDBOX dashboard in .env.local (gitignored), never in a
//      chat or a commit. With or without the sandbox_ prefix, as the dashboard shows it:
//        PRODIGI_API_KEY=...
//   2. bun run scripts/prodigi-quote.ts                       candidate 3:4 posters, default countries
//      bun run scripts/prodigi-quote.ts --sku GLOBAL-XXX-12X16 --countries FR,DE,US
//      bun run scripts/prodigi-quote.ts --search poster       list catalogue matches and their SKUs
//      bun run scripts/prodigi-quote.ts --dry-run             print the requests, send nothing

const BASE_URL = "https://api.prodigi.com/v5";
const TIMEOUT_MS = 20_000;
/** SKUs quoted in one run. */
const MAX_SKUS = 12;
const MAX_SEARCH_RESULTS = 20;
const SHIPPING_METHOD = "standard";
const CURRENCY = "EUR";
/** Selling prices the margin is shown for, in euros. */
const CANDIDATE_PRICES = [29, 35, 39, 45];

// The poster is 3:4. These are guesses at Prodigi's naming for 12 x 16 in (30 x 40 cm)
// prints; the ones that do not exist are reported and skipped. --search finds the real ones.
const CANDIDATE_SKUS = ["GLOBAL-BLP-12X16", "GLOBAL-FAP-12X16", "GLOBAL-HPR-12X16", "GLOBAL-CPWP-12X16", "GLOBAL-EMA-12X16"];

// A plausible address per country: the quote only needs a destination.
const ADDRESSES: Record<string, { line1: string; townOrCity: string; postalOrZipCode: string; stateOrCounty?: string }> = {
  FR: { line1: "1 Rue de Rivoli", townOrCity: "Paris", postalOrZipCode: "75001" },
  DE: { line1: "Unter den Linden 1", townOrCity: "Berlin", postalOrZipCode: "10117" },
  ES: { line1: "Calle Mayor 1", townOrCity: "Madrid", postalOrZipCode: "28013" },
  IT: { line1: "Via del Corso 1", townOrCity: "Roma", postalOrZipCode: "00186" },
  NL: { line1: "Damrak 1", townOrCity: "Amsterdam", postalOrZipCode: "1012 LG" },
  BE: { line1: "Rue de la Loi 1", townOrCity: "Bruxelles", postalOrZipCode: "1000" },
  GB: { line1: "1 High Street", townOrCity: "London", postalOrZipCode: "SW1A 1AA" },
  US: { line1: "1 Main Street", townOrCity: "New York", postalOrZipCode: "10001", stateOrCounty: "NY" },
};
const DEFAULT_COUNTRIES = ["FR", "DE", "ES", "IT", "NL", "BE"];

interface Money {
  amount: string;
  currency: string;
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}
const dryRun = process.argv.includes("--dry-run");

/**
 * The key to send. Prodigi's v5 API expects `sandbox_<key>`; the sandbox dashboard may show
 * the key without that prefix, so it is added when missing. A live key is never used here:
 * a quote is harmless in either mode, but this script has no reason to hold one.
 */
function apiKey(): string {
  if (dryRun) return "sandbox_dry_run";
  const key = (process.env.PRODIGI_API_KEY ?? "").trim();
  if (key === "") throw new Error("PRODIGI_API_KEY is not set. Put it in .env.local (see the top of this file).");
  if (key.startsWith("live_")) throw new Error("PRODIGI_API_KEY is a live key. Use the key from the sandbox dashboard.");
  return key.startsWith("sandbox_") ? key : `sandbox_${key}`;
}

/** Calls the API. Returns the parsed body, or the error type when the API refuses. */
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
  const parsed = (await response.json().catch(() => ({}))) as { data?: unknown; type?: unknown; message?: unknown };
  if (response.status === 401) {
    // Said once, clearly: every other line of output would otherwise be the same refusal.
    throw new Error("Prodigi refused the key (401). Check it is the sandbox key, copied whole, and that the account has API access to v5.");
  }
  if (!response.ok) return { ok: false, reason: `${response.status} ${typeof parsed.type === "string" ? parsed.type : ""} ${typeof parsed.message === "string" ? parsed.message : ""}`.trim() };
  return { ok: true, data: parsed.data };
}

async function search(query: string): Promise<void> {
  const found = await call("GET", `/catalogue/search?q=${encodeURIComponent(query)}&limit=${MAX_SEARCH_RESULTS}`);
  if (!found.ok) return console.log(`search failed: ${found.reason}`);
  // Printed as returned: the search response is not modelled here, only read by a person.
  console.log(JSON.stringify(found.data, null, 2));
  console.log(`\nThen list a product's sizes:  GET ${BASE_URL}/catalogue/products/<id>/variants`);
}

function euros(money: Money | undefined): string {
  return money === undefined ? "?" : `${Number(money.amount).toFixed(2)} ${money.currency}`;
}

async function quote(skus: string[], countries: string[]): Promise<void> {
  for (const sku of skus) {
    const variant = await call("GET", `/catalogue/variants/${encodeURIComponent(sku)}`);
    if (!dryRun && !variant.ok) {
      console.log(`\n${sku}: not in the catalogue (${variant.reason})`);
      continue;
    }
    const details = variant.ok ? (variant.data as { name?: string; sizeLabel?: string }) : {};
    console.log(`\n${sku}  ${details.name ?? ""} ${details.sizeLabel ?? ""}`.trimEnd());
    for (const country of countries) {
      const address = ADDRESSES[country];
      if (address === undefined) {
        console.log(`  ${country}: no sample address in this script`);
        continue;
      }
      const quoted = await call("POST", "/quotes/order", {
        items: [{ catalogueVariantId: sku, quantity: 1 }],
        shippingAddress: { ...address, countryCode: country },
        shippingMethod: SHIPPING_METHOD,
        currencyCode: CURRENCY,
      });
      if (!quoted.ok) {
        if (!dryRun) console.log(`  ${country}: ${quoted.reason}`);
        continue;
      }
      const cost = quoted.data as { items?: Money; shipping?: Money; tax?: Money; total?: Money };
      const total = Number(cost.total?.amount);
      const margins = CANDIDATE_PRICES.map((price) => `${price} → ${(price - total).toFixed(2)}`).join("   ");
      console.log(`  ${country}: print ${euros(cost.items)}  shipping ${euros(cost.shipping)}  tax ${euros(cost.tax)}  total ${euros(cost.total)}`);
      console.log(`      left at each price, before payment fees and your own taxes:  ${margins}`);
    }
  }
}

const query = flag("search");
if (query !== undefined) {
  await search(query);
} else {
  const skus = (flag("sku")?.split(",") ?? CANDIDATE_SKUS).map((sku) => sku.trim());
  if (skus.length > MAX_SKUS) throw new Error(`at most ${MAX_SKUS} SKUs per run`);
  await quote(skus, (flag("countries")?.split(",") ?? DEFAULT_COUNTRIES).map((country) => country.trim().toUpperCase()));
}

export {};
