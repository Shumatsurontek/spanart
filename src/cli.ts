import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { canonicalSignals } from "./canonical";
import { CALENDAR_SCALE, composeCalendar } from "./calendar";
import { encodePiece } from "./codec";
import { SpanartError } from "./errors";
import { type RunSet, readRuns, selectRun } from "./input";
import { type Kept, keepFile, keepRuns, readKept } from "./keep";
import { type PieceSpec, buildPiece, pieceImage, verifyPiece } from "./manifest";
import { DEFAULT_DAYS, type Month, collectMonth, defaultSources, gardenLink } from "./month";
import { buildProfile, encodeProfile } from "./profile";
import { RECAP_AGENTS, RECAP_SCALE, composeRecap } from "./recap";
import { DEFAULT_SEASON, GRAMMARS, type Grammar, isGrammar, seasonOf } from "./render";
import { encodePng } from "./render/png";
import { type RunSignals, extractSignals } from "./signals";
import { SITE_URL } from "./site";
import { describeTraits } from "./traits";

const USAGE = `spanart                                       your last 30 days with Claude Code and Codex, as a garden
spanart [--days n] [--dir path] [--no-open] [--no-card]
                                              same, with options (--dir: one folder of Claude Code projects)
                                              It also writes spanart-recap.png here: the card to post.
spanart keep [--days n]                       keep the shape of every run still on this machine
spanart profile [--out dir] [--user name]     write your year as a garden to publish from a repository of yours
spanart <command>

Each run read is kept in ~/.spanart/garden.jsonl (its shape only), so that it outlives the
30 days Claude Code keeps a session. --no-keep turns that off.

Input is a session log of Claude Code (~/.claude/projects/<project>/<session>.jsonl) or of
Codex (~/.codex/sessions/.../rollout-*.jsonl), one piece per turn; OTLP trace JSON lines
from the Collector, one piece per trace; or a JSON export of spans.

  list <file>                                   runs in a file, with their reduced size
  extract <file> --run <id> [--out f]           canonical signals of one run
  render <file> --run <id> [--grammar growth|quilt] [--season n] [--scale 16] [--out dir]
  link <file> --run <id>                        permalink fragment that redraws the piece
  verify <manifest.json> <signals.json>         recompute a piece and compare digests
  gallery <file-or-dir>... [--out dir]          contact sheet: every run x every grammar
`;

const DEFAULT_SCALE = 16;
/** Flags that take no value. */
const BOOLEAN_FLAGS = new Set(["no-open", "no-card", "no-keep"]);
/** `spanart keep` looks as far back as a card can claim. */
const KEEP_DAYS = 366;
const RECAP_FILE = "spanart-recap.png";
const TOP_SPECIES = 3;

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
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, "true");
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`missing value for ${arg}`);
    flags.set(name, value);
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
  for (const note of set.notes) console.log(note);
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

function formatCounts(counts: Map<string, number>): string {
  return [...counts].map(([code, count]) => `${count} ${code}`).join(", ");
}

function printMonth(found: Month, days: number): void {
  const steps = found.pieces.reduce((sum, piece) => sum + piece.traits.steps, 0);
  const scars = found.pieces.reduce((sum, piece) => sum + piece.traits.scars, 0);
  const species = new Map<string, number>();
  for (const piece of found.pieces) species.set(piece.traits.species, (species.get(piece.traits.species) ?? 0) + 1);
  const top = [...species].sort((a, b) => b[1] - a[1]).slice(0, TOP_SPECIES);
  const largest = found.pieces.reduce((best, piece) => (piece.signals.nodes.length > best.signals.nodes.length ? piece : best));

  const used = [...found.sources].filter(([, files]) => files > 0);
  console.log(`\nspanart · your last ${days} days with ${used.map(([name]) => name).join(" and ")}\n`);
  console.log(`  ${used.map(([name, files]) => `${files} ${name} sessions`).join(", ")}: ${found.turns} turns, ${found.pieces.length} plants`);
  if (found.undrawn.size > 0) console.log(`  not drawn: ${formatCounts(found.undrawn)}`);
  if (found.unreadable.size > 0) console.log(`  sessions skipped: ${formatCounts(found.unreadable)}`);
  if (found.restored > 0) console.log(`  ${found.restored} of these plants come from runs kept after their session was deleted`);
  console.log(`  ${steps} steps · ${scars} scars · ${top.map(([name, count]) => `${name} ×${count}`).join("  ")}`);
  console.log(`  largest: "${largest.traits.title}"`);
  console.log(`  ${SITE_URL}#s=${encodePiece({ signals: largest.signals, season: DEFAULT_SEASON, grammar: "growth" })}`);
}

/** Open a URL through a local redirect page: some shells cannot take a very long argument. */
function openInBrowser(url: string): string {
  const page = join(tmpdir(), `spanart-${process.pid}.html`);
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>spanart</title><script>location.replace(${JSON.stringify(url)})</script>`);
  const [command, args] =
    process.platform === "darwin" ? ["open", [page]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", page]] : ["xdg-open", [page]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  // No browser launcher on this machine is not fatal: the file path was printed.
  child.on("error", () => console.log(`  could not open a browser; open the file above yourself`));
  child.unref();
  return page;
}

function wholeDays(flags: Map<string, string>, fallback: number): number {
  const days = Number(flags.get("days") ?? fallback);
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error("--days is a whole number from 1 to 366");
  return days;
}

/** Read the stretch from the logs on this machine and from what was kept, and keep what is new. */
function gather(flags: Map<string, string>, days: number): Month {
  const dir = flags.get("dir");
  // A folder given by hand is somebody's sample, not this machine's own work: it is read, not kept.
  const keeping = dir === undefined && !flags.has("no-keep");
  const path = keepFile(homedir());
  const kept: Kept = keeping ? readKept(path) : { runs: [], damaged: 0 };
  const sources = dir === undefined ? defaultSources(homedir()) : [{ name: "Claude Code", root: dir, depth: 1 }];
  const found = collectMonth(sources, days, Date.now(), kept.runs);
  if (keeping) {
    const added = keepRuns(path, found.pieces.filter((piece) => piece.keepable), kept.runs);
    const total = kept.runs.length + added;
    console.log(`\n  kept: ${added} new, ${total} in all, in ${path}`);
    console.log("        their shape only, so they outlive the 30 days Claude Code keeps a session");
    if (kept.damaged > 0) console.log(`        ${kept.damaged} damaged lines in that file were skipped`);
  }
  return found;
}

function month(flags: Map<string, string>): void {
  const days = wholeDays(flags, DEFAULT_DAYS);
  const found = gather(flags, days);
  const { link, kept } = gardenLink(found.pieces, DEFAULT_SEASON);
  printMonth(found, days);

  const url = `${SITE_URL}#g=${link}`;
  console.log(`\n  garden: the ${kept} largest turns${kept < found.pieces.length ? ` of ${found.pieces.length}` : ""}`);
  if (flags.has("no-open")) console.log(`  ${url}`);
  else console.log(`  opening ${openInBrowser(url)}`);
  if (!flags.has("no-card")) {
    // The card counts the whole stretch, not only the plants a link can carry.
    const agents = RECAP_AGENTS.filter((agent) => [...found.sources].some(([name, files]) => files > 0 && name.toUpperCase() === agent));
    const recap = composeRecap({ season: DEFAULT_SEASON, pieces: found.pieces.map((piece) => piece.signals) }, { days, agents });
    writeFileSync(RECAP_FILE, encodePng(recap.image, RECAP_SCALE));
    console.log(`\n  card: ${resolve(RECAP_FILE)}  (${recap.plants} plants, with the figures of all ${found.pieces.length})`);
  }
  console.log("\n  Nothing was uploaded. The links hold the shape of your runs: no prompt, no code, no file name.\n");
}

function keep(flags: Map<string, string>): void {
  if (flags.has("dir") || flags.has("no-keep")) throw new Error("keep reads this machine's own sessions: it takes --days only");
  const found = gather(flags, wholeDays(flags, KEEP_DAYS));
  console.log(`        read ${found.files} sessions, ${found.pieces.length - found.restored} runs still on this machine\n`);
}

/** A GitHub login: what the profile's address is built from. */
const GITHUB_USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function profile(flags: Map<string, string>): void {
  const user = flags.get("user");
  if (user !== undefined && !GITHUB_USER.test(user)) throw new Error("--user is a GitHub name");
  const found = gather(flags, wholeDays(flags, KEEP_DAYS));
  const made = buildProfile(found.pieces, DEFAULT_SEASON, Date.now());
  const dir = flags.get("out") ?? "spanart";
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "garden.json"), encodeProfile(made));
  writeFileSync(join(dir, "garden.png"), encodePng(composeCalendar(made.days, { season: made.season, endDay: made.endDay }).image, CALENDAR_SCALE));

  const runs = made.days.reduce((sum, day) => sum + day.runs, 0);
  console.log(`\nspanart · your year, to publish\n`);
  console.log(`  ${resolve(dir, "garden.json")}`);
  console.log(`  ${resolve(dir, "garden.png")}`);
  console.log(`\n  What garden.json says, and all it says:`);
  console.log(`    for each of ${made.days.length} days: how many runs, how many steps, the kind of tool used most`);
  console.log(`    the shape of ${made.plants.length} plants, picked from ${runs} runs`);
  console.log(`  A day, never an hour. No prompt, no code, no file name. Read the file: it is short.`);
  console.log(`\n  Nothing was uploaded. To publish, commit that folder to a repository of yours, and add to its README:\n`);
  console.log(`    [![My year of agent work, grown](${dir}/garden.png)](${SITE_URL}?u=${user ?? "<your GitHub name>"})\n`);
  console.log(`  The address draws the garden from the repository named after you; for another, use ?u=name/repository.\n`);
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  // No command, or only flags: the month garden.
  if (command === undefined || command.startsWith("--")) return month(parseArgs(process.argv.slice(2)).flags);
  const { positional, flags } = parseArgs(rest);
  switch (command) {
    case "keep":
      return keep(flags);
    case "profile":
      return profile(flags);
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
    case "help":
      console.log(USAGE);
      return;
    default:
      console.log(USAGE);
      process.exit(2);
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
