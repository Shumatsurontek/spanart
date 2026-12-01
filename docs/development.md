# Developing spanart

Turn an agent run into a deterministic, verifiable pixel-art piece. Input is a Claude Code or
Codex session log, OpenTelemetry traces, or a JSON export of spans. Protocol: [SPEC.md](../SPEC.md). This repo is the off-chain
half: capture, signals, render, verify, and the static page that does it all in the browser.

## Loop

```bash
bun install
bun run fixtures          # synthetic runs in fixtures/
bun run gallery           # every run x every grammar -> gallery/index.html
bun test
```

Iterating on a renderer: edit `src/render/seasons/s<n>/<grammar>.ts`, run `bun run seasons`,
rerun `bun run gallery`, look. `bun test -u` re-records the golden pixel digests once a change is intended.

Seasons: only an open season may be edited. `bun run seasons --freeze <n>` freezes one; after
that `bun run seasons`, the tests and the site build all refuse a tree where its code differs.
A new look is a new directory `s<n+1>`, registered in `src/render/index.ts`.

## The page

```bash
bun run build:web         # site/: page, script, styles, font, sample, og.png, favicon
bun run serve             # http://localhost:4173
```

Static, no backend, no third-party request (the font is self-hosted, under the OFL in
`web/fonts/`). A dropped file is streamed and reduced in the browser; nothing is uploaded.
"Copy link" puts the piece (season, grammar, signals) in the URL fragment, which redraws it
for whoever opens it. A piece can be downloaded as a PNG, a share card, or a GIF of the plant
growing, replayed from the order the renderer drew it in; a session can be downloaded as one
"garden" poster. The landing examples come from `fixtures/showcase.ts` and are baked into the
HTML as permalinks at build time. Pushing to `main` deploys to GitHub Pages once the
typecheck and the tests pass. `src/web/config.ts` holds the two deploy-time settings, both empty here:
the waitlist URL behind the Mint button, and an event counter that receives event names only.

## The order flow, locally

"Order the print" is hidden unless the page is built with an order server address. To work on
it without Cloudflare, a chain or a printer:

```bash
bun run scripts/dev-orders.ts                                   # pretend chain and printer, port 8799
ORDER_URL=http://127.0.0.1:8799 bun run build:web && bun run serve
```

The pretend chain accepts any signature, and a payment exists once it is posted to
`/dev/mine`. A pretend wallet does that in place of broadcasting. Paste this in the page's
console before opening the order form; it announces itself the way an extension does:

```js
const provider = { async request({ method, params }) {
  if (method === "eth_requestAccounts") return ["0x" + "b1".repeat(20)];
  if (method === "eth_chainId") return "0x14a34";
  if (method === "wallet_switchEthereumChain") return null;
  if (method === "personal_sign") return "0x" + "5e".repeat(65);
  if (method === "eth_call") return "0x" + (1000n * 1000000n).toString(16).padStart(64, "0");
  if (method === "eth_sendTransaction") {
    const { from, data } = params[0];
    const hash = "0x" + [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await fetch("http://127.0.0.1:8799/dev/mine", { method: "POST", body: JSON.stringify({ hash, from, to: "0x" + data.slice(34, 74), units: BigInt("0x" + data.slice(74)).toString() }) });
    return hash;
  }
  throw Object.assign(new Error("unsupported " + method), { code: 4200 });
} };
window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "pretend", name: "Pretend Wallet" }, provider } }));
```

Throw `{ code: 4001 }` from a method to play a buyer who declines. With a real wallet, use the
real Worker on Base Sepolia instead (`worker/README.md`): the pretend chain never sees a real
transaction.

## From the terminal

```bash
npx github:Shumatsurontek/spanart                    # your last 30 days as a garden, opened in the page
bun run cli --days 7 --no-open                       # the same from the sources, printing the links
bun run cli keep                                     # keep the shape of every run still on this machine
bun run cli profile --user <your GitHub name>        # write spanart/garden.json and garden.png, to publish
```

The default command reads Claude Code and Codex sessions, writes `spanart-recap.png` (the
card to post) in the current folder, and keeps each finished run it read in
`~/.spanart/garden.jsonl`: its start time and its signals, nothing else. With `--days 90`
or more, runs whose session has since been deleted come back from that file. `--no-keep`
and `--no-card` turn the two off; `--dir` reads one folder of sessions and keeps nothing.

`profile` writes a year as a garden to publish: `spanart/garden.json` (per day: runs, steps,
the tool used most; and the shape of 21 plants) and `spanart/garden.png` (the calendar, for a
README). It uploads nothing: its owner commits the folder to a repository of theirs, and the
page draws it from there with `?u=<name>`. To look at one without publishing:
`bun run build:web && bun run serve`, then open `/?garden=./demo-garden.json`.

The package ships one bundled file, `dist/cli.js`, that plain Node runs with nothing to
install. It is committed, because installing from GitHub runs no build: after changing the
CLI sources, run `bun run build:cli` (a test fails otherwise).

Single sessions:

```bash
bun run cli list ~/.claude/projects/<project>/<session>.jsonl
bun run cli render <session>.jsonl --run turn-3 --out out
bun run cli link <session>.jsonl --run turn-3        # prints #s=..., append to the page URL
bun run scripts/measure-sessions.ts                  # how many local turns extract, and why not
```

## Capture OpenTelemetry runs

```bash
docker compose -f collector/docker-compose.yml up -d      # OTLP/HTTP on 127.0.0.1:4318 -> data/traces.jsonl
COLLECTOR_TEST=1 bun test test/collector.integration.test.ts   # the privacy boundary holds
```

Point any agent that speaks OTLP at `http://localhost:4318`. For an agent traced with the
LangSmith SDK (0.14+), no code change is needed:

```bash
LANGSMITH_TRACING_MODE=otel \
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 \
OTEL_EXPORTER_OTLP_HEADERS=x-source=local \
OTEL_SERVICE_NAME=my-agent \
  <command that starts the agent>
```

- `otel` sends traces to the Collector only; `hybrid` also keeps sending them to LangSmith.
- Set `OTEL_EXPORTER_OTLP_HEADERS` explicitly. Without it the SDK sends the LangSmith API
  key in an `x-api-key` header to whatever endpoint is configured.

Then:

```bash
bun run cli list data/traces.jsonl
bun run cli render data/traces.jsonl --run <id-prefix> --grammar growth --out out
bun run cli verify out/manifest.json out/signals.json
bun run cli gallery fixtures data
```

`data/` is gitignored. Captures derive from private runs: do not commit, publish or mint them.

## Layout

| Path | Role |
| --- | --- |
| `collector/` | Collector config: the allowlist that keeps content off the disk |
| `src/otlp.ts` | OTLP JSON lines to spans; reads only the allowlisted attributes |
| `src/adapters/genai.ts` | span to `kind` / `toolClass` |
| `src/adapters/claude-code.ts`, `src/adapters/codex.ts` | a session log to the same spans, one run per turn |
| `src/adapters/turns.ts` | what both session adapters share: a turn, and the spans it becomes |
| `src/adapters/tool-class.ts` | tool name to tool class, shared by both adapters |
| `src/adapters/generic.ts` | reads any JSON export of a span tree by recognising its fields |
| `src/adapters/profiles.ts` | exact field maps for formats we hold a real sample of |
| `src/input.ts` | detects the format and feeds the right reader, line by line where possible |
| `src/codec.ts` | signals to a permalink fragment and back |
| `src/traits.ts` | title and traits, from the signals alone |
| `src/month.ts` | scans where Claude Code and Codex keep their sessions, and merges what was kept (Node only) |
| `src/keep.ts` | the runs kept on this machine, one line each, so a garden outlives its logs (Node only) |
| `src/recap.ts`, `src/sheet.ts` | the recap card, and the pixel sheet it shares with the poster |
| `src/calendar.ts`, `src/profile.ts` | a year as a grid of days, and the garden file a person publishes from their own repository |
| `src/web/profile-view.ts` | draws a published garden from `?u=<name>` |
| `src/embed.ts`, `dist/spanart.js`, `scripts/build-embed.ts` | the pipeline as a library for other products, its bundle, and what builds it ([embed.md](embed.md)) |
| `web/teams.html` | the page for teams that ship an agent; its demonstration is drawn by `dist/spanart.js` |
| `src/render/seasons/s200/` | a demonstration of a branded season, for a made-up brand |
| `src/poster.ts`, `src/render/pixel-font.ts` | the printable poster, composed as pixels without a canvas |
| `src/price.ts`, `src/chains.ts` | what a poster costs in USDC, and the chains and USDC contracts accepted; shared by the page and the order server |
| `src/web/order.ts`, `src/web/wallet.ts` | the page's order flow, and the buyer's wallet spoken to in plain EIP-1193 |
| `worker/` | the order server: reads the payment on Base, redraws the poster, sends it to print (see `worker/README.md`) |
| `scripts/dev-orders.ts`, `scripts/chain-check.ts` | the order server on your machine with a pretend chain; a read-only check of a real RPC endpoint |
| `dist/cli.js`, `scripts/build-cli.ts` | the bundled command, and what builds it |
| `src/web/`, `web/` | the static page: entry point, piece view, gallery, garden, share card, animation |
| `src/render/gif.ts` | animated GIF encoder (presentation, outside the seasons) |
| `fixtures/showcase.ts` | the made-up runs shown on the landing page |
| `src/signals.ts` | prune, fold, retry, quantize, bounds; the closed schema |
| `src/canonical.ts`, `src/hash.ts` | JCS + sha256, the same in Bun and the browser |
| `src/render/seasons/s<n>/` | one season: its grammars, palette, grid, prng; self-contained |
| `src/render/index.ts`, `seasons.lock.json` | the season registry, and the lock that guards frozen seasons |
| `src/render/png.ts` | PNG encoder (presentation, outside the seasons) |
| `src/manifest.ts` | build and verify a piece |
| `fixtures/generate.ts`, `fixtures/session.ts` | synthetic runs shaped like real exports and session logs |
