// Bundles the library into dist/spanart.js: one ES module with no dependency, for a browser
// or for Node, that a product imports to draw its users' runs.
//   bun run build:embed
// It is committed, like dist/cli.js, so that it can be loaded straight from the repository
// (through a CDN that serves GitHub files) with no build. A test fails when it no longer
// matches the sources.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
export const EMBED_PATH = join(root, "dist", "spanart.js");

export async function bundleEmbed(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(root, "src", "embed.ts")],
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!result.success) throw new Error(`library bundle failed: ${result.logs.join("\n")}`);
  const [output] = result.outputs;
  if (output === undefined || result.outputs.length !== 1) throw new Error("assertion failed: the library bundles to exactly one file");
  return output.text();
}

if (import.meta.main) {
  mkdirSync(join(root, "dist"), { recursive: true });
  const text = await bundleEmbed();
  writeFileSync(EMBED_PATH, text);
  console.log(`wrote dist/spanart.js (${Math.round(text.length / 1024)} KB)`);
}
