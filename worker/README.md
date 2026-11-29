# The order server

One Cloudflare Worker between the page, Stripe and the printer (Prodigi). It receives the
shape of the runs on a poster, never a session, and stores no name, email or address.
`src/index.ts` has the flow; `test/worker.test.ts` runs it against fakes.

Nothing here is deployed until every step below is done, in this order.

## Once

1. **Stripe.** Create a product "spanart poster, 30 × 40 cm" with one price; copy its
   `price_…` id. Stay in test mode.
2. **Prodigi** (API v4, the version this account's keys work with). The sandbox dashboard is
   https://sandbox-beta-dashboard.pwinty.com/ ; its key starts with `test_`. The two 30 × 40 cm
   products measured are in the cost table below. `bun run scripts/prodigi-quote.ts` reads
   the current costs.
3. **Cloudflare.** Workers Paid plan (drawing a print takes more CPU than the free plan allows).
   ```bash
   cd worker
   bunx wrangler kv namespace create ORDERS      # put the id in wrangler.toml
   bunx wrangler r2 bucket create spanart-artwork
   ```
4. **Fill `wrangler.toml`**: the price id, the SKU, the KV id, and `PUBLIC_BASE_URL`.
5. **Secrets**, typed into the prompt, never into a file or a chat:
   ```bash
   bunx wrangler secret put STRIPE_SECRET_KEY       # sk_test_…
   bunx wrangler secret put PRODIGI_API_KEY         # test_… from the sandbox dashboard
   bunx wrangler secret put PRODIGI_CALLBACK_TOKEN  # any long random string
   bunx wrangler secret put ADMIN_TOKEN             # any long random string
   ```
6. **Deploy**, then tell Stripe where to call:
   ```bash
   bunx wrangler deploy
   ```
   In Stripe, add a webhook endpoint `https://<worker>/stripe/webhook` for
   `checkout.session.completed` and `checkout.session.async_payment_succeeded`, then
   `bunx wrangler secret put STRIPE_WEBHOOK_SECRET` with its `whsec_…`.
   Nothing to set in Prodigi's dashboard: each order carries its own callback address.
7. **Point the page at it**: set `ORDER_URL` in `src/web/config.ts` to the Worker's URL.

## Before taking real money

- Pay with a Stripe test card; the order must appear in Prodigi's sandbox, and the file at
  its artwork URL must be the poster previewed (same digest on the page).
- Replay the webhook from Stripe's dashboard: no second order in Prodigi.
- Cancel the sandbox order from Prodigi's dashboard: it must show up in `/admin/attention`.
- Then switch the live values together: Stripe live key, price and webhook; Prodigi's live key
  with `PRODIGI_BASE_URL = "https://api.prodigi.com/v4.0"`.

## Running it

- Paid orders that could not go to print on their own:
  `curl -H "authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/attention`.
  Each has a reason code (`printer_refused_400`, `printer_onhold`, `printer_createdwithissues`,
  `printer_cancelled`, `printer_error`, `printer_issue`, `no_shipping_address`,
  `too_many_attempts`, `poster_changed`, `paid_order_missing`). Fix it by hand in Prodigi, or refund in Stripe.
- A printer outage answers Stripe with an error, so Stripe replays the webhook for up to three
  days; the order id is Prodigi's `idempotencyKey`, so a replay never prints twice.
- Prodigi posts each change of an order's status to `/prodigi/callback/<token>`. Those calls
  are not signed, so their content is never trusted: the Worker reads the order back from
  Prodigi with its own key, and lists it when it is cancelled, in error, or has an issue.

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

## Verified against Prodigi's sandbox on 2026-11-29

With `createPrintOrder` and `readPrintOrder` themselves, a sandbox key and a made-up recipient:
an order is created; sending it again with the same idempotency key returns the same order;
reading it back finds our reference; Prodigi downloads a PNG asset without issue; the budget
poster is accepted with `{"paperType":"BLP"}`.

## Not verified yet

The payment side has only run against fakes: where Stripe's webhook puts the shipping
address for your account's API version (both known places are read). Also untested for real:
Prodigi's callbacks reaching a deployed Worker, and CPU time on a real Worker.
