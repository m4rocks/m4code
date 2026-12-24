// node-pty 1.1.0 ships its macOS `spawn-helper` without the executable bit, so no terminal could start.
import { chmodSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const prebuilds = join(dirname(createRequire(import.meta.url).resolve("node-pty/package.json")), "prebuilds");
for (const folder of readdirSync(prebuilds)) {
  if (folder.startsWith("darwin-")) chmodSync(join(prebuilds, folder, "spawn-helper"), 0o755);
}
