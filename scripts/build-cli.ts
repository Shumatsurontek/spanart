// Bundles the CLI into dist/cli.js, a single file that plain Node runs, so that
// `npx spanart` (or `npx github:Shumatsurontek/spanart`) needs no build and no dependency.
//   bun run build:cli
// dist/cli.js is committed: installing from GitHub runs no build step. A test fails when
// it no longer matches the sources.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
export const CLI_PATH = join(root, "dist", "cli.js");

export async function bundleCli(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(root, "src", "cli.ts")],
    target: "node",
    format: "esm",
    minify: true,
  });
  if (!result.success) throw new Error(`CLI bundle failed: ${result.logs.join("\n")}`);
  const [output] = result.outputs;
  if (output === undefined || result.outputs.length !== 1) throw new Error("assertion failed: the CLI bundles to exactly one file");
  return `#!/usr/bin/env node\n${await output.text()}`;
}

if (import.meta.main) {
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(CLI_PATH, await bundleCli());
  chmodSync(CLI_PATH, 0o755);
  console.log("wrote dist/cli.js");
}
