# spanart in your product

`dist/spanart.js` is the whole pipeline as one ES module: about 130 KB, 40 KB compressed, no
dependency, no network call. It runs in a browser or in Node. Build it with
`bun run build:embed`; it is committed, so it can also be loaded straight from this
repository through a CDN that serves GitHub files.

```js
import { runs, piece, card } from "./spanart.js";

const { adapter, runs: read, notes } = runs(text); // a session log or a trace export, as text
const shapes = read.filter((run) => run.signals !== null).map((run) => run.signals);

const plant = piece(shapes[0], { season: 0, grammar: "growth", adapter });
plant.png(16);        // Uint8Array, 1024 × 1024
plant.title;          // "Amber Grove, 3 scars"
plant.manifest;       // digests of the signals, the renderer and the pixels
plant.link;           // append to "<your page>#s=" to redraw it there

const recap = card(shapes, { season: 0, days: 30, agents: ["CODEX"] });
recap.png;            // Uint8Array, 1440 × 810
```

## What it accepts

| Input | Read as |
| --- | --- |
| A Claude Code session log | `claude-code/0`, one run per turn |
| A Codex session log | `codex/0`, one run per turn |
| OpenTelemetry trace JSON lines (GenAI conventions) | `genai/1`, one run per trace |
| A JSON export of spans (LangSmith, or any tree with ids, parents and start times) | `generic/0`, with `notes` saying how it was read |

A run it cannot reduce (too many nodes, a broken tree) comes back with `signals: null` and a
stable code in `refused`. Text that is none of the above throws a `SpanartError` with a
`code`. Bounds are in [SPEC.md](../SPEC.md), section 11.

## What it reads, and what it cannot leak

The readers work by projection: each names the fields it reads and drops every other key
before any other code runs.

- From an OpenTelemetry span: trace id, span id, parent id, start and end times, status, an
  exception event's presence, and five attributes: `gen_ai.operation.name`,
  `langsmith.span.kind`, `gen_ai.tool.name`, `gen_ai.usage.input_tokens`,
  `gen_ai.usage.output_tokens`. The span's name is kept as a hash.
- From a session log: record types, timestamps, call ids, tool names, token counts, and
  whether a call failed.

What comes out, the signals, is a closed list per step: depth, kind, tool class, status,
whether it retried an earlier step, and four small quantised numbers (duration, start, end,
tokens). No string from the input survives except through those closed vocabularies. The
tests plant a marker in every place content can live, in every input format, and fail if it
reaches the signals, a piece, a card or a link.

`piece()` and `card()` validate what they are given, so signals you stored yourself can be
passed back in.

## A season of your own

A season is a self-contained renderer in `src/render/seasons/s<n>/`: its grammars, palette,
grid and pseudo-random generator. A piece names its season and the digest of that season's
sources, so nobody can redraw old pieces with a new look. Season 200 is a demonstration for a
made-up brand: the same drawing as season 0 on a paper palette.

`bun run seasons` records each season's digest in `seasons.lock.json`;
`bun run seasons --freeze <n>` marks one as never to change again.
