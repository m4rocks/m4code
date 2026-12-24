/**
 * Packages the desktop app for this system (Windows: the installer; macOS, or `--mac` on Linux: the app and its
 * `.app.tar.gz`, which both the Tauri and the Electron updater take). Signing for the updater is the release's job.
 *
 *   node build/package.mjs [--spike] [--dir] [--mac] [--arch arm64|x64] [--version 0.0.1]
 *
 * A Mac build is made for Apple Silicon and Intel unless `--arch` names one. Linux has no package: the terminal module
 * ships no build for it.
 *
 * `--spike` builds "m4code Spike" (rocks.m4.code.spike, m4code-spike://) for trials beside an installed m4code. It
 * takes a test update feed from `M4CODE_UPDATE_ENDPOINT` and `M4CODE_UPDATE_KEY`, which a release ignores.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Arch, build, Platform } from "electron-builder";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const flag = /** @type {const} */ ({ type: "boolean" });
const text = /** @type {const} */ ({ type: "string" });
const { values } = parseArgs({ options: { spike: flag, dir: flag, mac: flag, arch: text, version: text } });
const version = values.version ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const mac = values.mac === true || process.platform === "darwin";
const productName = values.spike ? "m4code Spike" : "m4code";
const archs = mac ? (values.arch === undefined ? ["arm64", "x64"] : [values.arch]) : ["x64"];
if (mac && archs.some((arch) => arch !== "arm64" && arch !== "x64")) throw new Error("--arch is arm64 or x64.");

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

run("vp build");
run("vp pack");

const artifact = `m4code${values.spike ? "-spike" : ""}_\${version}_x64-setup.\${ext}`;
await build({
  projectDir: root,
  targets: mac ? Platform.MAC.createTarget("dir", ...archs.map((arch) => Arch[arch])) : Platform.WINDOWS.createTarget(values.dir ? "dir" : "nsis", Arch.x64),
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
  for (const arch of archs) {
    // electron-builder names the folder after the architecture, except for x64.
    const folder = join(output, arch === "x64" ? "mac" : `mac-${arch}`);
    const helper = join(folder, app, `Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-${arch}/spawn-helper`);
    // Without it, or unable to run it, the app has no terminal.
    chmodSync(helper, 0o755);
    // Ad hoc: enough to run and to be swapped in place; there is no developer certificate.
    run(process.platform === "darwin" ? `codesign --force --deep --sign - "${app}"` : `rcodesign sign "${app}"`, folder);
    const name = `m4code${values.spike ? "-spike" : ""}_${version}_${arch === "arm64" ? "aarch64" : "x64"}.app.tar.gz`;
    run(`tar -czf "../${name}" "${app}"`, folder);
  }
}
