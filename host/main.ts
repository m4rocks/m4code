/**
 * The host process: `m4code --host`, and the child the desktop app starts, as plain Node or as Electron with
 * `ELECTRON_RUN_AS_NODE=1`.
 *
 * What a parent process gets with `--parent`:
 * - stdin is a pipe it keeps open. When it closes, also because the parent died, the host ends every agent and terminal
 *   and exits 0, within 10 seconds. `{"m4code":"prepareUpdate"}` on a line asks whether an update may go ahead.
 * - stdout has one JSON object per line with an `m4code` key; other lines are to be ignored. `ready` (with `url`, `http`
 *   and `pid`; the token is in `host.json`, written before it), `attach` (another host has the folder), `error`,
 *   `notify` (a notice for the desktop) and `update` (the answer to `prepareUpdate`, with `error` null when it may).
 */

import { enableCompileCache } from "node:module";
import { join } from "node:path";

const argv = process.argv.slice(2);

// V8's compile cache saves compiling the bundles on every start. It lives beside the host's data so it follows --data
// and stays writable when the bundles themselves are inside app.asar; Node versions its subfolder, so updates start fresh.
const dataAt = argv.indexOf("--data");
const dataFolder = dataAt < 0 ? undefined : argv[dataAt + 1];
const cacheData = dataFolder ?? process.env["M4CODE_DATA_DIR"];
const cacheFolder = process.env["M4CODE_COMPILE_CACHE"] ?? (cacheData === undefined ? undefined : join(cacheData, "compile-cache"));
if (cacheFolder !== undefined && cacheFolder !== "") {
  try {
    enableCompileCache(cacheFolder);
  } catch {
    // The cache is only a speedup; a folder that cannot be written must not keep the host from starting.
  }
}

if (argv.includes("--selfcheck")) {
  const { selfcheck } = await import("./selfcheck.ts");
  const report = await selfcheck();
  console.log(JSON.stringify(report));
  process.exit(report["terminal"] === "ok" ? 0 : 1);
} else if (argv[0] === "--acp") {
  // An agent's hook runs this for every tool call, so nothing else is loaded for it.
  if (argv[1] === "--read-only-hook") {
    const { runHook } = await import("./harness/antigravity/read-only.ts");
    await runHook();
  } else {
    process.stderr.write("m4code: --acp takes --read-only-hook.\n");
    process.exitCode = 1;
  }
} else if (argv[0] === "--mcp-title") {
  const { runMcp } = await import("./mcp/server.ts");
  process.exit(await runMcp());
} else if (argv[0] === "--version") {
  const { VERSION } = await import("./base/version.ts");
  process.stdout.write(`m4code ${VERSION}\n`);
} else if (argv[0] === "--pair") {
  const { runPair } = await import("./pair.ts");
  process.exit(await runPair(argv));
} else if (argv[0] === "--update") {
  const { runUpdate } = await import("./update/cli.ts");
  process.exit(await runUpdate(argv));
} else if (argv[0] === "--host") {
  const { runHost } = await import("./start.ts");
  await runHost(argv);
} else {
  process.stderr.write("m4code: this is the host. Start it with --host.\n");
  process.exitCode = 2;
}
