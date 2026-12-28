/**
 * Turns the packaged apps into what a release publishes: each signed with the updater's key, naming the version, and
 * `latest.json`, which both the Tauri app and this one read. Nothing is written that an installed copy would refuse.
 *
 *   TAURI_SIGNING_PRIVATE_KEY=… TAURI_SIGNING_PRIVATE_KEY_PASSWORD=… node build/release.mjs <folder>
 *
 * The folder holds the two files of {@link artifacts}. Version, tag and repository come from `package.json`,
 * `GITHUB_REF_NAME` and `GITHUB_REPOSITORY`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PUBLIC_KEY } from "../host/update/config.ts";
import { serverTarget } from "../host/update/manifest.ts";
import { Verifier } from "../host/update/minisign.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * What a release holds, and the names `latest.json` offers each under. Tauri looks for `{os}-{arch}-{installer}` and
 * then `{os}-{arch}`. Linux has no desktop app; its two server packages carry the server's own targets, which the
 * headless host looks up (see `serverTarget` in `host/update/manifest.ts`). There is nothing for an Intel Mac.
 */
export const artifacts = (version) => [
  { file: `m4code_${version}_x64-setup.exe`, targets: ["windows-x86_64", "windows-x86_64-nsis"] },
  { file: `m4code_${version}_aarch64.app.tar.gz`, targets: ["darwin-aarch64", "darwin-aarch64-app"] },
  { file: `m4code-server_${version}_linux-x64.tar.gz`, targets: [serverTarget("x64")] },
  { file: `m4code-server_${version}_linux-arm64.tar.gz`, targets: [serverTarget("arm64")] },
];

/** The updaters replace one app, by moving what is under the archive's first folder into the bundle that runs. */
function checkArchive(path) {
  // The name says which processor it is for, as {@link artifacts} gives it.
  const prebuilt = "/node-pty/prebuilds/darwin-arm64";
  // By name from its folder: GNU tar reads `C:` as another machine.
  const listed = spawnSync("tar", ["-tzvf", basename(path)], { cwd: dirname(path), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`${path} is not a readable .tar.gz.`);
  const lines = listed.stdout.split(/\r?\n/).filter((line) => line !== "");
  // Tauri's updater unpacks entry by entry, where a hard link's target is not where it says.
  if (lines.some((line) => line.includes(" link to "))) throw new Error(`${path} holds a hard link.`);
  if (!lines.some((line) => line.endsWith(" m4code.app/Contents/MacOS/m4code"))) throw new Error(`${path} holds no m4code.app.`);
  // Without these two the app has no terminal, and it has none with a helper it may not run
  // (`scripts/spawn-helper.mjs` sets that bit after an install). Windows keeps no such bit, so tests there cannot set it.
  const helper = lines.find((line) => line.endsWith(`${prebuilt}/spawn-helper`));
  if (helper === undefined || !lines.some((line) => line.endsWith(`${prebuilt}/pty.node`))) throw new Error(`${path} holds no terminal module.`);
  if (process.platform !== "win32" && !helper.startsWith("-rwx")) throw new Error(`${path} holds a spawn-helper that cannot run.`);
}

/** `tauri signer sign`, which reads the key and its password from the environment. */
function tauriSign(path, version, env) {
  const cli = join(root, "node_modules/@tauri-apps/cli/tauri.js");
  // Its output is not echoed, so nothing it might say about the key reaches a log.
  const done = spawnSync(process.execPath, [cli, "signer", "sign", "--app-version", version, path], { env, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`Could not sign ${path}: ${done.stderr.trim()}`);
  return readFileSync(`${path}.sig`, "utf8").trim();
}

/**
 * Sign what is in `folder`, check it as the app will, and write `latest.json` beside it.
 *
 * @param {{ folder: string, version: string, tag: string, repository: string, publicKey?: string, env?: NodeJS.ProcessEnv }} release
 */
export function writeRelease({ folder, version, tag, repository, publicKey = PUBLIC_KEY, env = process.env }) {
  if (tag !== `v${version}`) throw new Error(`The tag ${tag} does not match version ${version} in package.json.`);
  const expected = artifacts(version);
  const missing = expected.filter(({ file }) => !existsSync(join(folder, file)));
  if (missing.length > 0) throw new Error(`Not packaged: ${missing.map(({ file }) => file).join(", ")}.`);
  const platforms = {};
  for (const { file, targets } of expected) {
    const path = join(folder, file);
    // `checkArchive` verifies the Mac app's bundle; the server tarballs are plain folders and are only signed.
    if (file.endsWith(".app.tar.gz")) checkArchive(path);
    const signature = tauriSign(path, version, env);
    // A key that is not the one the installed apps carry, or a signature without the version, stops the release here.
    const verifier = new Verifier(publicKey, signature);
    verifier.update(readFileSync(path));
    verifier.finish(version);
    const url = `https://github.com/${repository}/releases/download/${tag}/${file}`;
    for (const target of targets) platforms[target] = { signature, url };
  }
  const manifest = { version, notes: "", pub_date: new Date().toISOString(), platforms };
  writeFileSync(join(folder, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository, TAURI_SIGNING_PRIVATE_KEY: key } = process.env;
  if (!tag || !repository || !key) throw new Error("GITHUB_REF_NAME, GITHUB_REPOSITORY and TAURI_SIGNING_PRIVATE_KEY must be set.");
  const manifest = writeRelease({ folder: resolve(process.argv[2] ?? "."), version, tag, repository });
  console.log(`Signed ${version} for ${Object.keys(manifest.platforms).join(", ")}.`);
}
