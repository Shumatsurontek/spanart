# The order server

One Cloudflare Worker between the page, Stripe and the printer (Prodigi). It receives the
shape of the runs on a poster, never a session, and stores no name, email or address.
`src/index.ts` has the flow; `test/worker.test.ts` runs it against fakes.

Nothing here is deployed until every step below is done, in this order.

## Once

1. **Stripe.** Create a product "spanart poster, 30 × 40 cm" with one price; copy its
   `price_…` id. Stay in test mode.
2. **Prodigi.** Create an account, copy the **sandbox** API key, and pick the 30 × 40 cm
   (12 × 16 in) poster in the catalogue; copy its SKU. Ask the quote endpoint what it costs
   to make and ship to each country in `ALLOWED_COUNTRIES` before settling the price.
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
   bunx wrangler secret put PRODIGI_API_KEY         # the sandbox key
   bunx wrangler secret put ADMIN_TOKEN             # any long random string
   ```
6. **Deploy**, then tell Stripe where to call:
   ```bash
   bunx wrangler deploy
   ```
   In Stripe, add a webhook endpoint `https://<worker>/stripe/webhook` for
   `checkout.session.completed` and `checkout.session.async_payment_succeeded`, then
   `bunx wrangler secret put STRIPE_WEBHOOK_SECRET` with its `whsec_…`.
7. **Point the page at it**: set `ORDER_URL` in `src/web/config.ts` to the Worker's URL.

## Before taking real money

- Pay with a Stripe test card; the order must appear in Prodigi's sandbox, and the file at
  its artwork URL must be the poster previewed (same digest on the page).
- Replay the webhook from Stripe's dashboard: no second order in Prodigi.
- Then switch the three live values together: Stripe live key and price, Prodigi live key and
  `PRODIGI_BASE_URL`, and a webhook endpoint in live mode.

## Running it

- Paid orders that could not go to print on their own:
  `curl -H "authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/attention`.
  Each has a reason code (`printer_refused_422`, `no_shipping_address`, `too_many_attempts`,
  `poster_changed`, `paid_order_missing`). Fix it by hand in Prodigi, or refund in Stripe.
- A printer outage answers Stripe with an error, so Stripe replays the webhook for up to three
  days; the order id is Prodigi's idempotency key, so a replay never prints twice.

## Not verified yet

Written from the providers' documentation and tested against fakes only: the exact shape of
Prodigi's order response, where Stripe's webhook puts the shipping address for your account's
API version (both known places are read), and CPU time on a real Worker.
