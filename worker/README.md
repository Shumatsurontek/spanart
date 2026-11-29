# The order server

One Cloudflare Worker between the page, the chain (Base) and the printer (Prodigi). A poster
is paid in USDC, from the buyer's wallet straight to yours. There is no contract of ours and
no wallet key anywhere in this server: it only reads the chain.

It receives the shape of the runs on a poster, never a session. The one piece of personal
data it holds is the delivery address: encrypted while the order is open, deleted once the
printer has it, gone after a day if the order is never paid.

Everything is stored in one KV namespace, print files included (about 100 KB each, kept a
month for the printer to fetch), plus one Durable Object.

`src/server.ts` has the flow, `src/chain.ts` the payment rules, `test/worker.test.ts` runs
all of it against fakes. `src/index.ts` is only the entry the platform loads.

## How an order goes

```
page   POST /order    shape of the runs + address     -> price, your address, a message to sign
wallet signs the message                              (costs nothing; names the paying wallet)
page   POST /intent   the signature
wallet transfers USDC to your address
page   POST /confirm  the transaction hash            -> pending / refused / paid and printing
```

A transfer pays for an order only if every one of these holds: the transaction succeeded;
the transfer event comes from the real USDC contract of the configured chain; it goes to
`PAY_TO`; it comes from the wallet that signed for the order; it is at least the amount the
order was quoted; it is in a block after the order was created; it has `MIN_CONFIRMATIONS`
blocks on top; and no other order has claimed that transaction. That last rule needs a read
and a write nothing can slip between, which KV cannot give, so it lives in a Durable Object
(`src/ledger.ts`).

The signature is what ties a payment to an order. Without it, anyone could point at a public
transfer to your address and claim it for their own order.

If the page is closed after paying, a scheduled sweep (every five minutes) looks on the chain
for a transfer from the signing wallet. It leaves the last five minutes of blocks to the page,
which knows what it paid for; and when a wallet has several open orders, a payment goes to
the one started last before it was made.

## Once

1. **A receiving address on Base.** Yours, public, ideally used for nothing else: it makes the
   accounts readable and keeps your other activity out of sight. Never give anyone, or any
   file, its key or its recovery phrase. Nothing here needs them.
2. **Prodigi** (API v4, the version this account's keys work with). The sandbox dashboard is
   https://sandbox-beta-dashboard.pwinty.com/ ; its key starts with `test_`. The two 30 × 40 cm
   products measured are in the cost table below. `bun run scripts/prodigi-quote.ts` reads
   the current costs.
3. **Cloudflare.** Workers Paid plan (drawing a print takes more CPU than the free plan allows).
   ```bash
   cd worker
   bunx wrangler kv namespace create ORDERS      # put the id in wrangler.toml
   ```
4. **An RPC endpoint.** The public ones (`https://sepolia.base.org`, `https://mainnet.base.org`)
   are rate-limited and allow 200 blocks per log query: enough to test, too little to sell.
   Check the one you pick, and the range it allows, before deploying:
   ```bash
   bun run scripts/chain-check.ts <rpcUrl> <chainId> <logRangeBlocks>
   ```
5. **Fill `wrangler.toml`**: `PAY_TO`, the KV id, `PUBLIC_BASE_URL`, the SKU. Start on Base
   Sepolia (`CHAIN_ID = "84532"`), the test network. The USDC contract follows from the chain.
6. **Secrets**, typed into the prompt, never into a file or a chat:
   ```bash
   bunx wrangler secret put PRODIGI_API_KEY         # test_… from the sandbox dashboard
   bunx wrangler secret put PRODIGI_CALLBACK_TOKEN  # any long random string
   bunx wrangler secret put ADDRESS_KEY             # openssl rand -base64 32
   bunx wrangler secret put ADMIN_TOKEN             # any long random string
   ```
   Losing `ADDRESS_KEY` makes the addresses of open orders unreadable; changing it does the same.
7. **Deploy**: `bunx wrangler deploy`. Nothing to set in Prodigi's dashboard: each order
   carries its own callback address.
8. **Rate-limit the order routes** in Cloudflare (a WAF rule on `/order` and `/intent`).
   Creating an order is free for the caller, and each costs a quote's worth of CPU and a few
   writes; a flood of signed, unpaid orders also lengthens the sweep's round (see Scale).
9. **Point the page at it**: build with `ORDER_URL=https://<worker> bun run build:web`, and
   keep `SHIP_TO` in `src/web/config.ts` equal to `ALLOWED_COUNTRIES`.

## Before taking real money

On Base Sepolia, with test USDC (Circle's faucet) and a little test ETH in your wallet. On a
test network a poster costs a hundredth of its price (0.35 to 0.79 USDC), so that what a
faucet gives covers several purchases:

- Buy a poster from the page. The order must appear in Prodigi's sandbox, the file at its
  artwork URL must be the poster previewed, and `/admin/order/<id>` must show no address left.
- Buy another and close the tab right after confirming in the wallet: the sweep must find the
  payment and print within about ten minutes.
- Cancel a sandbox order from Prodigi's dashboard: it must show up in `/admin/attention`.
- Then switch the live values together: `CHAIN_ID = "8453"`, a Base `RPC_URL`, Prodigi's live
  key with `PRODIGI_BASE_URL = "https://api.prodigi.com/v4.0"`. The server refuses to start an
  order on a test network with the live printer, so test money can never buy a real print.

## Running it

- Paid orders that could not go to print on their own:
  `curl -H "authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/attention`.
  Each has a reason code (`printer_refused_400`, `printer_onhold`, `printer_createdwithissues`,
  `printer_cancelled`, `printer_error`, `printer_issue`, `no_shipping_address`,
  `too_many_attempts`, `poster_changed`). `/admin/order/<id>` gives the order, the paying
  wallet, the transaction, and the address while it is still held. Fix it by hand in Prodigi,
  or refund.
- **A refund is a transfer you make**, from your wallet to the paying wallet shown on the
  order. Nothing here can do it for you, and the buyer's bank cannot reverse a payment.
- A payment the server refuses (`UNDERPAID`, `WRONG_PAYER`, `TX_ALREADY_USED`, `TOO_EARLY`)
  still reached your address. The buyer is shown the order id and the transaction hash to
  send you; settle it by hand.
- A printer outage leaves the order paid; the sweep sends it again, eight times at most, and
  the order id is Prodigi's `idempotencyKey`, so a retry never prints twice.
- Prodigi posts each change of an order's status to `/prodigi/callback/<token>`. Those calls
  are not signed, so their content is never trusted: the Worker reads the order back from
  Prodigi with its own key, and lists it when it is cancelled, in error, or has an issue.
- The prices are in `src/price.ts`. They can change at any time: each order records the
  amount it was quoted, and that amount is what its payment is checked against.

## Scale

What one order costs, when the page confirms it (the normal case):

| | per order |
| --- | --- |
| KV writes | about 8 (order, markers, wallet index, try count, print file) |
| RPC calls | about 17 (2 to quote, 1 to check the signature, 2 per confirmation poll) |
| Ledger (Durable Object) | 1 claim |
| CPU | about half a second to draw the print file, tens of milliseconds for the rest |
| Printer | 1 order, then 1 read-back per status callback |

Requests are independent: Cloudflare runs as many at once as arrive, and nothing here holds
state between them. What bounds the system, in the order it would be felt:

1. **The RPC endpoint.** It is the only shared, metered resource on the path of every
   purchase. The public ones are rate-limited; a provider's plan sets the real ceiling.
2. **The sweep's round.** It takes 50 open orders per run, every five minutes, and carries on
   from where it stopped, so every order gets its turn: with N orders open, each is looked at
   every ⌈N / 50⌉ × 5 minutes. It only matters for buyers who closed the page after paying;
   everyone else is confirmed by their own page within seconds, however long the round is.
   One run stays under a thousand calls to the store and the chain in the worst case.
3. **KV writes.** At about 8 an order, a plan that includes a million writes a month covers
   about 125,000 orders; past that they are billed, not refused.
4. **The ledger**: one object, about a thousand claims a second. Not a limit in practice.

Two properties of KV are designed around rather than hoped away:

- **One write a second per key**, by Cloudflare's documentation, the next one failing. A
  request therefore changes an order in memory and writes it once, and the tests run against
  a store that refuses a second write within a second, so a change that breaks this fails
  them. When two requests do collide on one order (a page and the sweep), one gets
  `STORE_UNAVAILABLE`, which the page and the sweep both retry.
  Measured on 2026-11-29 on a free account, the limit did not bite: six writes to one key
  within 300 ms were all accepted. The code keeps to the documented limit all the same, since
  it can be enforced at any time; but it was not what stood between this server and a sale.
- **A write can take a minute to be seen elsewhere.** No decision relies on reading back what
  another request just wrote: which order a transaction paid for is decided in the ledger,
  and sending an order to print twice is harmless (the order id is the printer's idempotency
  key). The one known gap: a buyer who signs again with a different wallet at the very moment
  the sweep is writing that order can have the new signature overwritten; their payment is
  then refused as `WRONG_PAYER` and has to be settled by hand.

An unpaid order expires a day after it was created, whatever happens in between, so the
store does not grow with abandoned orders. Paid orders are kept; that is the only growth.

## Working on it locally

`bun run scripts/dev-orders.ts` runs the same request handler against a pretend chain and a
pretend printer; `docs/development.md` shows how to drive the page against it.
`bunx wrangler dev --test-scheduled` runs the real Worker in Cloudflare's local runtime; it
needs a `worker/.dev.vars` with the four secrets (any values) and a real `PAY_TO`.

## Costs measured on 2026-11-29

Read from Prodigi's quote endpoint (v4, live prices, standard shipping, one 30 × 40 cm
poster, in euros). The sandbox quotes slightly different shipping for some countries. Total = print + shipping + the tax Prodigi charges.

| Destination | Budget poster 170 gsm `GLOBAL-BLP-12X16` | Matte art paper 200 gsm `GLOBAL-FAP-12X16` |
| --- | --- | --- |
| France | 16.26 | 19.98 |
| Germany | 14.58 | 16.96 |
| Spain, Netherlands | 16.40 | 18.82 |
| Belgium | 17.67 | 21.48 |
| Italy | 19.21 | 21.65 |
| United Kingdom | 14.01 | 16.88 |
| United States | 16.30 | 24.51 |

The budget poster needs a `paperType` attribute (`BLP` or `Silk`, same price). Both products
expect a 3600 × 4800 px file, which is exactly what the poster is drawn at. For the budget
poster, set `PRODIGI_ATTRIBUTES = '{"paperType":"BLP"}'` in `wrangler.toml`.

Prodigi charges your card in euros; the buyers pay you in USDC. The two do not net out by
themselves: keep enough on the card, and convert when you choose to.

## Verified on 2026-11-29

- **Prodigi's sandbox**, with `createPrintOrder` and `readPrintOrder` themselves, a sandbox key
  and a made-up recipient: an order is created; sending it again with the same idempotency key
  returns the same order; reading it back finds our reference; Prodigi downloads a PNG asset
  without issue; the budget poster is accepted with `{"paperType":"BLP"}`.
- **Base Sepolia, reading only** (`scripts/chain-check.ts`): a real USDC transfer is decoded
  and every refusal rule answers as expected on it; a plain wallet's signature and a contract
  wallet's (a Coinbase Smart Wallet not yet deployed, ERC-6492) are both recognised.
- **Cloudflare's local runtime** (`wrangler dev`): the Worker starts and bundles; an order is
  quoted, a real signature accepted, a wrong one refused, real transactions read from Base
  Sepolia, the sweep runs; the ledger gives one transaction to one order under 20 claims at once.
- **A browser with a pretend wallet** against `scripts/dev-orders.ts`: the whole purchase, a
  declined signature, a declined payment, too little USDC, a reload while waiting, and a
  payment the page never hears of, found by the sweep and given to the right order.

- **End to end on a local copy of Base Sepolia** (`anvil --fork-url https://sepolia.base.org
  --chain-id 84532 --block-time 1`, a test account given USDC), with the real Worker in
  `wrangler dev`, the real page, and Prodigi's sandbox. A garden poster bought from the page:
  the signature verified, 79 USDC moved by the real USDC contract to the receiving address,
  the print order created in the sandbox under our order id, the address deleted. Then a
  payment the page never heard of, made after an order the same wallet had given up: the
  sweep found it on the chain, printed the right order, and the same transaction was refused
  for the other one.

- **The printer's side over the public internet**, same setup with the local Worker reachable
  through a temporary tunnel: Prodigi's sandbox downloaded the file from `/artwork/…`
  (`downloadAssets: Complete`), its callbacks reached `/prodigi/callback/<token>`, and an
  order cancelled in the sandbox showed up in `/admin/attention` as `printer_cancelled`.

- **On Cloudflare itself, partly**: deployed to a temporary free account (`wrangler deploy
  --temporary`), the Worker started, quoted orders and recorded a real wallet signature,
  reading Base Sepolia from Cloudflare and writing to real KV (expiry at a fixed time, wallet
  index, markers).
  That account confirmed what the paid plan is for: the free plan refuses the CPU limit and
  allows no scheduled trigger, so neither the print nor the sweep can run on it. The test
  deployment was deleted afterwards.

## Not verified yet

Nobody has bought a poster with a real wallet on a public network, test or main. On
Cloudflare itself nothing has gone past the quote: no payment confirmed, no poster drawn, no
sweep, so CPU time on a real Worker and the Durable Object in production are only known from
the local runtime. A purchase on Base Sepolia, on a Workers Paid account, is the first thing
to do after deploying.
