/**
 * Packages the desktop app for this system (Windows: the installer; macOS, or `--mac` on Linux: the app and its
 * `.app.tar.gz`, which both the Tauri and the Electron updater take). Signing for the updater is the release's job.
 *
 *   node build/package.mjs [--spike] [--dir] [--mac] [--version 0.0.1]
 *   node build/package.mjs --server [--version 0.0.1]
 *
 * A Mac build is for Apple Silicon only. There is no desktop app for Linux: `--server`, on Linux alone, packs the host
 * without a window (`build/server.mjs`).
 *
 * `--spike` builds "m4code Spike" (rocks.m4.code.spike, m4code-spike://) for trials beside an installed m4code. It
 * takes a test update feed from `M4CODE_UPDATE_ENDPOINT` and `M4CODE_UPDATE_KEY`, which a release ignores.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Arch, build, Platform } from "electron-builder";

import { packServer } from "./server.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const flag = /** @type {const} */ ({ type: "boolean" });
const text = /** @type {const} */ ({ type: "string" });
const { values } = parseArgs({ options: { spike: flag, dir: flag, mac: flag, server: flag, version: text } });
const version = values.version ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const mac = values.mac === true || process.platform === "darwin";
const productName = values.spike ? "m4code Spike" : "m4code";

const env = { ...process.env };
delete env.M4CODE_RELEASE;
delete env.M4CODE_FLAVOR;
// What the host says it is has to be what the package says.
env.M4CODE_VERSION = version;
if (values.spike) env.M4CODE_FLAVOR = "spike";
else {
  env.M4CODE_RELEASE = "1";
  delete env.M4CODE_UPDATE_ENDPOINT;
  delete env.M4CODE_UPDATE_KEY;
}
// The Monaco and Shiki bundle needs more than Node's default heap.
env.NODE_OPTIONS = "--max-old-space-size=8192";

function run(command, cwd = root) {
  const done = spawnSync(command, { cwd, env, shell: true, stdio: "inherit" });
  if (done.status !== 0) throw new Error(`\`${command}\` failed.`);
}

if (values.server) {
  // The web client is not in it: a server is used from the desktop app or the hosted client.
  run("vp pack");
  await packServer({ root, version });
  process.exit(0);
}

run("vp build");
run("vp pack");

// Read by `electron-builder.yml`: whose terminal module goes into the package. Its macros take no digits in a name.
process.env.TARGET_PLATFORM = mac ? "darwin" : "win32";

const artifact = `m4code${values.spike ? "-spike" : ""}_\${version}_x64-setup.\${ext}`;
await build({
  projectDir: root,
  targets: mac ? Platform.MAC.createTarget("dir", Arch.arm64) : Platform.WINDOWS.createTarget(values.dir ? "dir" : "nsis", Arch.x64),
  publish: "never",
  config: {
    directories: { output: values.spike ? `release/spike-${version}` : "release" },
    extraMetadata: { version },
    ...(values.spike && {
      appId: "rocks.m4.code.spike",
      productName,
      protocols: [{ name: "m4code-spike", schemes: ["m4code-spike"] }],
      nsis: { artifactName: artifact },
    }),
  },
});

if (mac) {
  const output = join(root, values.spike ? `release/spike-${version}` : "release");
  const app = `${productName}.app`;
  const folder = join(output, "mac-arm64");
  // Ad hoc: enough to run and to be swapped in place. A release signs it again with its certificate (`build/sign-mac.mjs`).
  run(process.platform === "darwin" ? `codesign --force --deep --sign - "${app}"` : `rcodesign sign "${app}"`, folder);
  run(`tar -czf "../m4code${values.spike ? "-spike" : ""}_${version}_aarch64.app.tar.gz" "${app}"`, folder);
}
