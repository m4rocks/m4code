import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "index.ts");
const outfile = join(here, "..", "src-tauri", "src", "harness", "claude", "helper.mjs");

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  minify: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: 'import { createRequire as __m4CreateRequire } from "node:module"; const require = __m4CreateRequire(import.meta.url);',
  },
  logLevel: "info",
});
