# spanart protocol, v0

One agent run becomes one deterministic pixel-art piece. The piece commits to the signals
it was drawn from and to the renderer that drew it, so anyone holding the signals can
redraw it and check.

```
agent ──OTLP──▶ Collector (allowlist) ──┐
                                        ├▶ spans ──▶ signals ──▶ digest ──▶ render ──▶ pixels
session log ──▶ session adapter ────────┘               │                                │
                                                        └────────── manifest ◀───────────┘
```

Two ways in, one pipeline: both adapters emit the same span shape, and everything after
it (reduction, retries, bounds, rendering) is shared.

## 1. What a piece proves

- **Proven:** these pixels are what this renderer draws from these signals.
- **Not proven:** that the signals came from a real run. That needs a signature by the
  party that ran the agent. v0 has none, so a v0 piece is only as honest as its issuer.

## 2. Input and adapters

### OTLP (`genai/1`)

Input is OTLP trace JSON, one `TracesData` per line, as the Collector's file exporter writes it.
One trace is one piece.

The adapter maps spans to the protocol's own enums. OTel GenAI attribute names
are still in "Development" status, so they stop at the adapter and never appear in signals.

| Read | Used for |
| --- | --- |
| `gen_ai.operation.name`, `langsmith.span.kind` | `kind` |
| `gen_ai.tool.name` | `toolClass`, by keyword table (first match wins) |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | `tok`, model spans only |
| status code, presence of an `exception` event | `status` |
| span name, hashed | retry detection only |

A span failed if its status is `ERROR` **or** it carries an `exception` event. The second
case is required: the LangSmith SDK sets `OK` when a run starts, OTel then ignores the
later `ERROR`, and the failure survives only as the event.

Nothing else is read. Prompts, completions, tool arguments, ids and metadata are dropped
by the Collector and, independently, by the parser.

### Claude Code session log (`claude-code/0`)

Input is a session file from `~/.claude/projects/`. **One turn is one piece** (a prompt up
to the last event before the next prompt): whole sessions run to thousands of tool calls.

- An assistant message is one model call. It is logged as several lines sharing
  `message.id`, with the same usage on each, so tokens are read once.
- A `tool_use` and the `tool_result` naming it are one tool call; `is_error` is its failure.
  The harness marks a failed command, so it shows as a failure here; over OTLP it usually does not (§4).
- A turn with no model call (a slash command) is not a run.
- Sub-agent transcripts are separate files, so a sub-agent is a single `delegate` tool call.

Only types, timestamps, ids, usage, tool names and `is_error` are read. Never text.

Measured on 1,701 turns from 153 real session files: 1,697 extract; 4 exceed 512 nodes.

### Codex session log (`codex/0`)

Input is a session file from `~/.codex/sessions/<year>/<month>/<day>/`. One turn is one
piece, from the `task_started` event to `task_complete` or `turn_aborted`.

- A model call is what the model wrote between two tool results: a run of `response_item`s
  (reasoning, an assistant message, calls). Its tokens are the figures reported after it; they
  are repeated across two kinds of record, so the last ones are kept, never added.
- A `function_call` or `custom_tool_call` and the `..._output` sharing its `call_id` are one
  tool call. A web or tool search is a call with no separate result.
- A command's failure is said by an `item_completed` event that does not name its call: it
  is attributed to the call still waiting for its result.
- Nearly every tool call is the same `exec`. The same event gives the kind of each command
  from a closed list (`read`, `list_files`, `search`, `unknown`): a call that only read is
  classed as file work, one that searched as search, any other as code.
- Items written outside a turn (context replayed when a session resumes) are not a run.

Only record types, timestamps, call ids, tool names at the call's own level, usage, status and
command kinds are read. Never a command, an argument, an output or a path.

Measured on 5,191 turns from 923 real session files: every file reads; 5,172 turns extract;
19 exceed 512 nodes.

### Any other JSON export of spans (`generic/0`)

Most tracing tools export the same thing under different names. A generic engine finds the
records (the largest array of objects, or one object per line), works out which field is the
id, the parent, the start, the end, the kind, the name, the tokens and the error from closed
lists of synonyms, and translates kind values through a closed vocabulary (`llm`,
`generation`, `chat` are a model call; `tool`, `function` a tool; and so on). It reports what
it understood, and refuses anything that does not come out as a tree, naming what is missing.

- Fields are looked for on the record and in a closed list of structural containers
  (`span`, `context`, `langsmith`, `attributes`…). Never in `inputs`, `outputs` or other
  content, where a key called `id` would be someone's data.
- A kind value in no vocabulary is plain structure, and is counted in the report.
- A bare `duration` or `latency` is not read: its unit differs between tools.
- **Without end times**, a span is taken to end when its next sibling starts, otherwise with
  its parent. Durations are then estimates, and the report says so.
- A status word (`error`, `failed`) is believed on a tool only: wrappers often repeat their
  child's status, and one failure would become a stack of them.

A format we hold a real sample of gets a **profile**, which fixes its fields instead of
recognising them; the adapter id then names it. Today: the LangSmith trace export
(`generic/0:langsmith-trace-export`), which has start times and no end times.

## 3. Reduction

Agent frameworks wrap each model and tool call in many structural spans. Measured on a
LangGraph agent: 350 raw spans and 26 levels for a run of 10 model calls and 6 tool calls.
Reduction keeps the skeleton that connects the work.

Work kinds are `agent`, `model`, `tool`, `retrieval`. For every other span, bottom-up:

1. **Prune** it if it has no remaining child and did not fail.
2. **Fold** it into its child if it has exactly one remaining child and either did not
   fail, or the child failed too.

Children are then ordered by `(start, end, span id)`. The result must contain at least one
work span, otherwise the trace is not a run (`EMPTY_RUN`).

## 4. Retry

OTel has no retry signal. v0 defines one: a node is a retry when its nearest earlier
sibling with the same kind and name failed. `retryOf` holds that sibling's index.

Two successful calls to the same tool are not a retry. A tool that returns its error as
ordinary output is not a failure: seeing it would require reading content.

## 5. Signals

```
RunSignals { v: 0, nodes: Node[] }            // pre-order, 1..512 nodes
Node {
  depth:     0..12                            // root is 0; each node is at most 1 deeper than the previous
  kind:      agent | model | tool | retrieval | chain | other
  toolClass: delegate | data | search | comms | memory | file | code | other   // tools only, else null
  start:     0..63                            // 64ths of the raw root span
  end:       start..63
  dur:       0..23                            // floor(log2(duration in ms)); 23 is about 2.3 hours
  tok:       0..23 | null                     // floor(log2(input + output tokens))
  status:    ok | error
  retryOf:   index of an earlier failed sibling | null
}
```

The schema is closed: an unknown field is an error. Integers and enums only.

## 6. Digests

- `signalsDigest` = sha256 of the RFC 8785 (JCS) serialization of `RunSignals`.
- `pixelsDigest` = sha256 of the 64×64 buffer of palette indices, row-major.
  The PNG is a presentation; its bytes depend on the zlib build and are not hashed.
- `rendererDigest` = sha256 of the source files of the season that drew the piece (§7).

## 7. Rendering and seasons

`render(signals, season, grammar)` is a pure function to a buffer of palette indices.
Integer arithmetic only. Randomness comes from sfc32 seeded with `signalsDigest`.

The look is allowed to evolve, by **seasons**. A season is a self-contained renderer: its
grammars, palette, grid and every constant that can change a pixel live in one directory
(`src/render/seasons/s<n>/`) and are shared with no other season.

- Within a season the same signals and grammar always give the same pixels.
- A season is **open** while its look is still being worked on, then **frozen**. A frozen
  season's code never changes again: `seasons.lock.json` records its digest, and the test
  suite and the build refuse a tree where it differs.
- A piece names its season, in its manifest and in its permalink. It is always redrawn by
  that season, never by the latest. A build that does not know the season refuses the piece.
- Once a season is closed to new pieces, its look can no longer be produced. That is the
  only scarcity the protocol offers, and it holds because frozen code is public and pinned.

Season 0 is the open preview season: 64×64, 16 colours, with the two grammars below.

| Grammar | Reading |
| --- | --- |
| `growth` | The run is a plant. Steps lie along a stem, a nested agent is a branch, a model call is foliage (more tokens, more leaves), a tool call is a twig with a blossom coloured by class (longer call, longer twig), a failure is a dead twig with a red tip, a scar on the stem and a red petal on the grass below, a retry carries an echo of itself. Past 20 steps the stem forks into boughs. The moon is fuller the longer the run lasted (crescent under ~16 s, full past ~17 min) and there are more stars the more tokens it used. Only positions are seeded: stars, moon, the bend of the stem, the soil. |
| `quilt` | The run is a tablet, one glyph tile per node, read as a snake. Glyph is kind, colour is class, ground is depth, red frame is failure, dashed frame is retry. |

Palette index 14 (red) is reserved for failures in both grammars.

## 8. Manifest and verification

```json
{
  "protocol": "spanart/0", "adapter": "claude-code/0", "season": 0, "grammar": "growth",
  "palette": "dusk-16/0", "grid": 64,
  "signalsDigest": "0x…", "rendererDigest": "0x…", "pixelsDigest": "0x…"
}
```

`verify(manifest, signals)` validates the signals, redraws the piece in the manifest's
season, recomputes the three digests and reports every mismatch. A piece from an open season
stops verifying when that season's code changes; that is what "preview" means.

## 9. Permalink and traits

A permalink is the piece itself, in the URL fragment: the season, the grammar, then the
signals at six bytes per node (plus a varint for a retry), deflated, base64url, behind a
one-character format version. Format `0`, from before seasons, carries signals only and is
read as season 0. The
fragment never reaches a server; the page decodes it, validates it like any other signals
and redraws the piece. Measured on the same 1,701 turns: median 67 characters, longest 1,099.
Limit 4,096.

A garden link (`#g=`) carries up to 144 pieces of one season in a single stream, in the
order they should be shown. Limit 60,000 characters; a garden of the 144 largest turns of a
real month measured 48,000. Both kinds of link are inflated into a fixed buffer, so a link
crafted to expand enormously is rejected rather than expanded.

Signals alone, with no season and no grammar, encode the same way behind the format `s`.
That form is for keeping a run, not for sharing it: the command stores one per line in
`~/.spanart/garden.jsonl`, with the time the run started, so that a garden outlives the logs
it was read from (Claude Code deletes a session after 30 days). About 200 bytes a run,
measured on 6,882 real ones.

Traits (species from the dominant tool class, size, scars, regrowth, canopy, branches) and
the title are a pure function of the signals. They are in no digest: anyone can recompute them.

## 10. Poster

A poster is a pure function of a garden: one piece gives the plant alone with its title and
traits, several give a grid (up to 64, the largest kept) with the garden's totals. It is
composed as palette indices, 600 × 800, with text in a 5 × 7 bitmap face, and printed at six
times that: 3600 × 4800, which is 30 × 40 cm at about 305 dpi. It has a digest over its size
and pixels, so a preview and a printed file can be compared exactly.

Nothing on a poster is free text: titles and figures are computed from the signals, the rest
are fixed words. A server can therefore redraw a poster from signals alone, and nothing
arbitrary can be printed under the spanart name.

The recap card is composed the same way, 480 × 270 drawn three times larger (1440 × 810):
a stretch of days, the figures of every run in it, the agents it covers from a closed list
of names, and up to 21 plants. Those are not the largest runs, which all look alike, but a
pick that follows the garden: every species in it once, then seats in proportion to how
common each is (highest averages), and within a species its largest runs.

### A published garden

A garden is published as one file, `spanart/garden.json`, in a repository its owner controls;
a page draws it from there (`?u=<name>` reads the repository named after the owner,
`?u=<name>/<repository>` another one). Nobody hosts it, and there is no account.

The file is plain JSON, one day per line, so its owner can read all of it first:

```
{"v":0,"season":0,"end":<last day>,"days":[[<days before the end>,<runs>,<steps>,<tool class index, or -1>], ...],"plants":["s...", ...]}
```

It covers at most 371 days. A day is a count of days since 1970 in UTC, so the same file
draws the same calendar anywhere; no time finer than a day is written. `plants` holds up to
21 runs as signals (the card's pick), with nothing saying when each ran.

The calendar is a banner of 512 × 136 art pixels, drawn twice as large: one column per week,
one square per day, sized by which third of the garden's own active days it falls in and
coloured by the tool class used most that day. Its title, figures, months and footer start
and end on the same verticals as the grid of days. Sizes are relative to the garden, as in a contribution graph: a fixed scale showed
a heavy user's year as one solid block.

A file that is not one of these is refused: too large (200,000 characters), not JSON, the
wrong shape, a day given twice, or a plant that does not decode. The refusal says where,
never what the file held.

## 11. Bounds

Exceeding a bound is an error with a code. Nothing is truncated: a truncated run would
still hash and render, and nobody could tell.

| Bound | Value | Error |
| --- | --- | --- |
| raw spans per trace | 5000 | `TOO_MANY_SPANS` |
| raw nesting | 256 | `TOO_DEEP_RAW` |
| nodes after reduction | 512 | `TOO_MANY_NODES` |
| depth after reduction | 12 | `TOO_DEEP` |
| spans per input file | 100000 | `TOO_MANY_FILE_SPANS` |

A trace with a missing root or parent is `INCOMPLETE_TRACE`: the run is still exporting.

## 12. Open points

- **Issuer signature** over `signalsDigest` (EIP-712), so provenance is checkable.
- **OTLP bounds are calibrated on little data**: three real runs (62, 255 and 350 spans).
  Session bounds are measured (§2); deep sub-agent trees are not, since session logs flatten them.
- **Tool names sit in clear in the filtered file** on the operator's disk, because the
  class mapping runs in the adapter. Moving that mapping into the Collector would remove them.
- **"Retry" is loose for coding sessions**: a failed `Bash` followed by any other `Bash`
  counts, whether or not it is the same command. Telling them apart would mean reading inputs.
