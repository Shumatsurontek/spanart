# The order server

One Cloudflare Worker between the page, Stripe and the printer (Prodigi). It receives the
shape of the runs on a poster, never a session, and stores no name, email or address.
`src/index.ts` has the flow; `test/worker.test.ts` runs it against fakes.

Nothing here is deployed until every step below is done, in this order.

## Once

1. **Stripe.** Create a product "spanart poster, 30 × 40 cm" with one price; copy its
   `price_…` id. Stay in test mode.
2. **Prodigi** (API v5). Create an account and copy the **sandbox** API key (`sandbox_…`;
   with v5 the key's prefix selects the mode, the URL is the same). Pick a 3:4 poster in the
   catalogue, 30 × 40 cm or 12 × 16 in, and copy its SKU. Ask `POST /quotes/order` what it
   costs to make and ship to each country in `ALLOWED_COUNTRIES` before settling the price:
   the public site only says budget posters start "from £3.00", taxes and shipping excluded.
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
   bunx wrangler secret put PRODIGI_API_KEY         # sandbox_…
   bunx wrangler secret put ADMIN_TOKEN             # any long random string
   ```
6. **Deploy**, then tell Stripe where to call:
   ```bash
   bunx wrangler deploy
   ```
   In Stripe, add a webhook endpoint `https://<worker>/stripe/webhook` for
   `checkout.session.completed` and `checkout.session.async_payment_succeeded`, then
   `bunx wrangler secret put STRIPE_WEBHOOK_SECRET` with its `whsec_…`.
   In Prodigi, create a webhook subscription to `https://<worker>/prodigi/webhook` for
   `order.updated`, `order.failed`, `order.cancelled` and `order.paused`, then
   `bunx wrangler secret put PRODIGI_WEBHOOK_SECRET` with its signing secret. Without it, an
   order the printer accepts and then holds or refuses would go unnoticed.
7. **Point the page at it**: set `ORDER_URL` in `src/web/config.ts` to the Worker's URL.

## Before taking real money

- Pay with a Stripe test card; the order must appear in Prodigi's sandbox, and the file at
  its artwork URL must be the poster previewed (same digest on the page).
- Replay the webhook from Stripe's dashboard: no second order in Prodigi.
- Put the Prodigi sandbox order on hold or cancel it: it must show up in `/admin/attention`.
- Then switch the live values together: Stripe live key, price and webhook; Prodigi `live_…`
  key and a live webhook subscription.

## Running it

- Paid orders that could not go to print on their own:
  `curl -H "authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/attention`.
  Each has a reason code (`printer_refused_400`, `printer_on_hold`, `printer_draft`,
  `printer_failed`, `printer_cancelled`, `no_shipping_address`, `too_many_attempts`,
  `poster_changed`, `paid_order_missing`). Fix it by hand in Prodigi, or refund in Stripe.
- A printer outage answers Stripe with an error, so Stripe replays the webhook for up to three
  days; the order id is Prodigi's `Idempotency-Key`, so a replay never prints twice.
- Prodigi answers "accepted" before it knows it can print. What happens next reaches
  `/prodigi/webhook`, which reads the order and lists it when it is held, refused or cancelled.

## Costs measured on 2026-11-29

Read from Prodigi's quote endpoint (v4, live account, standard shipping, one 30 × 40 cm
poster, in euros). Total = print + shipping + the tax Prodigi charges.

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

The account's key answered on API v4 only (v5 refused it, with and without the `sandbox_`
prefix). `src/prodigi.ts` is written for v5: before any test order, check in the dashboard's
API settings whether a `sandbox_…` key exists; if the account only has v4 keys, the first
commit of this branch has the v4 version of that file.

## Not verified yet

The printer calls follow Prodigi's public v5 OpenAPI document, and the payment calls follow
Stripe's documentation, but everything here has only run against fakes. To confirm with real
test accounts: where Stripe's webhook puts the shipping address for your account's API version
(both known places are read), whether Prodigi retries a webhook delivery that got an error,
that the chosen poster accepts a PNG (its product page mentions JPG and PDF), and CPU time on
a real Worker.
