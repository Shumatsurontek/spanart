// Builds the static site into site/: one HTML file, one script, one sample.
//   bun run build:web

import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "site");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src", "web", "main.ts")],
  outdir: out,
  target: "browser",
  minify: true,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

copyFileSync(join(root, "web", "index.html"), join(out, "index.html"));
copyFileSync(join(root, "fixtures", "session.claude.jsonl"), join(out, "sample.jsonl"));
for (const output of result.outputs) console.log(`${output.path.replace(`${root}/`, "")}  ${Math.round(output.size / 1024)} KB`);
