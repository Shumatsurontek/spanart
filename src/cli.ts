import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalSignals } from "./canonical";
import { encodePiece } from "./codec";
import { SpanartError } from "./errors";
import { type RunSet, readRuns, selectRun } from "./input";
import { type PieceSpec, buildPiece, pieceImage, verifyPiece } from "./manifest";
import { DEFAULT_SEASON, GRAMMARS, type Grammar, isGrammar, seasonOf } from "./render";
import { encodePng } from "./render/png";
import { type RunSignals, extractSignals } from "./signals";
import { describeTraits } from "./traits";

const USAGE = `spanart <command>

Input is a Claude Code session log (~/.claude/projects/<project>/<session>.jsonl, one
piece per turn) or OTLP trace JSON lines from the Collector (one piece per trace).

  list <file>                                   runs in a file, with their reduced size
  extract <file> --run <id> [--out f]           canonical signals of one run
  render <file> --run <id> [--grammar growth|quilt] [--season n] [--scale 16] [--out dir]
  link <file> --run <id>                        permalink fragment that redraws the piece
  verify <manifest.json> <signals.json>         recompute a piece and compare digests
  gallery <file-or-dir>... [--out dir]          contact sheet: every run x every grammar
`;

const DEFAULT_SCALE = 16;

interface Args {
  positional: string[];
  flags: Map<string, string>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`missing value for ${arg}`);
    flags.set(arg.slice(2), value);
  }
  return { positional, flags };
}

function need(value: string | undefined, what: string): string {
  if (value === undefined) throw new Error(`missing ${what}\n\n${USAGE}`);
  return value;
}

function grammarFlag(flags: Map<string, string>): Grammar {
  const grammar = flags.get("grammar") ?? "growth";
  if (!isGrammar(grammar)) throw new SpanartError("UNKNOWN_GRAMMAR", `"${grammar}", expected one of ${GRAMMARS.join(", ")}`);
  return grammar;
}

function seasonFlag(flags: Map<string, string>): number {
  const value = flags.get("season");
  return seasonOf(value === undefined ? DEFAULT_SEASON : Number(value)).id;
}

function load(file: string): RunSet {
  return readRuns(readFileSync(file, "utf8"));
}

function signalsOfRun(file: string, flags: Map<string, string>): { signals: RunSignals; adapter: string } {
  const set = load(file);
  const run = selectRun(set, need(flags.get("run") ?? flags.get("trace"), "--run"));
  return { signals: extractSignals(run.spans), adapter: set.adapter };
}

function describe(signals: RunSignals): string {
  const traits = describeTraits(signals);
  return `${signals.nodes.length} nodes, ${traits.steps} steps, ${traits.scars} failed, ${traits.regrowth} retried  "${traits.title}"`;
}

function list(file: string): void {
  const set = load(file);
  console.log(`${set.adapter}, ${set.runs.length} runs`);
  for (const run of set.runs) {
    let summary: string;
    try {
      summary = describe(extractSignals(run.spans));
    } catch (error) {
      if (!(error instanceof SpanartError)) throw error;
      summary = `not renderable: ${error.code}`;
    }
    console.log(`${run.id.padEnd(12)}  ${String(run.spans.length).padStart(5)} spans  ->  ${summary}`);
  }
}

function extract(file: string, flags: Map<string, string>): void {
  const { signals } = signalsOfRun(file, flags);
  const out = flags.get("out");
  if (out) writeFileSync(out, canonicalSignals(signals));
  else console.log(canonicalSignals(signals));
}

function renderCommand(file: string, flags: Map<string, string>): void {
  const { signals, adapter } = signalsOfRun(file, flags);
  const spec: PieceSpec = { season: seasonFlag(flags), grammar: grammarFlag(flags), adapter };
  const piece = buildPiece(signals, spec);
  const outDir = flags.get("out") ?? "out";
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "signals.json"), canonicalSignals(signals));
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(piece.manifest, null, 2)}\n`);
  writeFileSync(join(outDir, "art.png"), encodePng(pieceImage(piece), Number(flags.get("scale") ?? DEFAULT_SCALE)));
  console.log(`${describe(signals)}\n${JSON.stringify(piece.manifest, null, 2)}\nwrote ${outDir}/{art.png,manifest.json,signals.json}`);
}

function link(file: string, flags: Map<string, string>): void {
  const { signals } = signalsOfRun(file, flags);
  console.log(`#s=${encodePiece({ signals, season: seasonFlag(flags), grammar: grammarFlag(flags) })}`);
}

function verify(manifestFile: string, signalsFile: string): void {
  const mismatches = verifyPiece(JSON.parse(readFileSync(manifestFile, "utf8")), JSON.parse(readFileSync(signalsFile, "utf8")));
  if (mismatches.length === 0) {
    console.log("verified: the signals and this renderer reproduce the piece");
    return;
  }
  for (const mismatch of mismatches) console.error(`MISMATCH ${mismatch}`);
  process.exit(1);
}

function jsonlFiles(paths: string[]): string[] {
  return paths.flatMap((path) =>
    statSync(path).isDirectory()
      ? readdirSync(path)
          .filter((name) => name.endsWith(".jsonl"))
          .sort()
          .map((name) => join(path, name))
      : [path],
  );
}

function gallery(paths: string[], flags: Map<string, string>): void {
  const outDir = flags.get("out") ?? "gallery";
  mkdirSync(outDir, { recursive: true });
  const cards: string[] = [];
  for (const file of jsonlFiles(paths)) {
    const set = load(file);
    for (const run of set.runs) {
      let signals: RunSignals;
      try {
        signals = extractSignals(run.spans);
      } catch (error) {
        if (!(error instanceof SpanartError)) throw error;
        continue; // stray non-agent traces (e.g. a lone MCP client span) are expected in real captures
      }
      const images = GRAMMARS.map((grammar) => {
        const piece = buildPiece(signals, { season: DEFAULT_SEASON, grammar, adapter: set.adapter });
        const png = Buffer.from(encodePng(pieceImage(piece), 1)).toString("base64");
        return `<figure><img src="data:image/png;base64,${png}" alt="${grammar}"><figcaption>${grammar} ${piece.manifest.pixelsDigest.slice(0, 10)}</figcaption></figure>`;
      });
      cards.push(
        `<section><h2>${basename(file)} <code>${run.id}</code></h2><p>${run.spans.length} spans -> ${describe(signals)}</p><div class="row">${images.join("")}</div></section>`,
      );
    }
  }
  const html = `<!doctype html><meta charset="utf-8"><title>spanart contact sheet</title>
<style>
body{background:#0b0c1e;color:#f6f4ff;font:14px ui-monospace,monospace;margin:24px}
section{margin-bottom:32px} h2{font-size:14px;margin:0 0 4px} p{margin:0 0 8px;color:#8f93c9}
.row{display:flex;gap:16px} figure{margin:0} figcaption{color:#8f93c9;margin-top:4px}
img{width:384px;height:384px;image-rendering:pixelated;display:block}
</style>
${cards.join("\n")}`;
  writeFileSync(join(outDir, "index.html"), html);
  console.log(`${cards.length} runs -> ${join(outDir, "index.html")}`);
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  switch (command) {
    case "list":
      return list(need(positional[0], "<file>"));
    case "extract":
      return extract(need(positional[0], "<file>"), flags);
    case "render":
      return renderCommand(need(positional[0], "<file>"), flags);
    case "link":
      return link(need(positional[0], "<file>"), flags);
    case "verify":
      return verify(need(positional[0], "<manifest.json>"), need(positional[1], "<signals.json>"));
    case "gallery":
      return gallery(positional.length > 0 ? positional : ["fixtures"], flags);
    default:
      console.log(USAGE);
      process.exit(command === undefined ? 0 : 2);
  }
}

try {
  main();
} catch (error) {
  // Operating errors are reported by code; anything else is a bug and keeps its stack.
  if (!(error instanceof SpanartError)) throw error;
  console.error(error.message);
  process.exit(1);
}
