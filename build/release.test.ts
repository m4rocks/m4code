import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { downloadRelease, findRelease, type UpdateSource } from "../host/update/download.ts";
import { serverTarget, targetsFor } from "../host/update/manifest.ts";
import { artifacts, writeRelease } from "./release.mjs";

const version = "1.0.0-beta.5";
const repository = "m4rocks/m4code";
const folder = mkdtempSync(join(tmpdir(), "m4code-release-"));
const cli = resolve("node_modules/@tauri-apps/cli/tauri.js");

/** A key made the way the release's was, encrypted with a password. */
function throwawayKey(name: string): { publicKey: string; env: NodeJS.ProcessEnv } {
  const path = join(folder, name);
  const made = spawnSync(process.execPath, [cli, "signer", "generate", "--ci", "--password", "test", "-w", path], { encoding: "utf8" });
  expect(made.status, made.stderr).toBe(0);
  return {
    publicKey: readFileSync(`${path}.pub`, "utf8").trim(),
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: readFileSync(path, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "test" },
  };
}

function pack(file: string, top = "m4code.app", hardLink = false, helper: number | null = 0o755): void {
  const source = join(folder, "pack");
  mkdirSync(join(source, top, "Contents/MacOS"), { recursive: true });
  writeFileSync(join(source, top, "Contents/MacOS/m4code"), file);
  const prebuilt = join(source, top, `Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64`);
  mkdirSync(prebuilt, { recursive: true });
  writeFileSync(join(prebuilt, "pty.node"), "x");
  if (helper !== null) writeFileSync(join(prebuilt, "spawn-helper"), "x", { mode: helper });
  if (hardLink) linkSync(join(source, top, "Contents/MacOS/m4code"), join(source, top, "Contents/MacOS/again"));
  expect(spawnSync("tar", ["-czf", join("..", file), top], { cwd: source }).status).toBe(0);
  rmSync(source, { recursive: true });
}

let key: ReturnType<typeof throwawayKey>;
let manifest: { version: string; notes: string; pub_date: string; platforms: Record<string, { signature: string; url: string }> };
const release = (over: Partial<Parameters<typeof writeRelease>[0]> = {}) =>
  writeRelease({ folder, version, tag: `v${version}`, repository, publicKey: key.publicKey, env: key.env, ...over });

beforeAll(() => {
  key = throwawayKey("key");
  for (const { file } of artifacts(version)) {
    if (file.endsWith(".app.tar.gz")) pack(file);
    else if (file.endsWith(".tar.gz")) {
      // A server package: any tarball will do, since only the Mac app's archive is checked before signing.
      mkdirSync(join(folder, "server-pack/m4code-server"), { recursive: true });
      writeFileSync(join(folder, "server-pack/m4code-server/file"), file);
      expect(spawnSync("tar", ["-czf", join(folder, file), "m4code-server"], { cwd: join(folder, "server-pack") }).status).toBe(0);
      rmSync(join(folder, "server-pack"), { recursive: true });
    } else writeFileSync(join(folder, file), `MZ ${file}`);
  }
  manifest = release();
}, 60_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/**
 * What beta.4 does with a feed and a download: `tauri-plugin-updater` 2.14.1 (`updater.rs`: `RemoteRelease`, `get_urls`,
 * `verify_signature`) with `minisign-verify` 0.3.0. Written apart from the new app's own check, with OpenSSL's BLAKE2b.
 */
function betaFourAccepts(os: string, arch: string, installer: string, publicKey: string, served: (url: string) => Buffer): Buffer {
  const feed = JSON.parse(readFileSync(join(folder, "latest.json"), "utf8")) as typeof manifest;
  // `parse_version` and `release.version > current_version`.
  expect(feed.version).toMatch(/^\d+\.\d+\.\d+-beta\.\d+$/);
  expect(Number(feed.version.split("beta.")[1])).toBeGreaterThan(4);
  // `OffsetDateTime::parse(.., Rfc3339)`.
  expect(feed.pub_date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
  // Every entry has to deserialize, not only this machine's.
  for (const entry of Object.values(feed.platforms)) {
    expect(new URL(entry.url).protocol).toBe("https:");
    expect(typeof entry.signature).toBe("string");
  }
  const entry = feed.platforms[`${os}-${arch}-${installer}`] ?? feed.platforms[`${os}-${arch}`]!;
  const bytes = served(entry.url);
  const text = (wrapped: string) => Buffer.from(wrapped, "base64").toString("utf8").split("\n");
  const pub = Buffer.from(text(publicKey)[1]!, "base64");
  const [, line, trusted, globalLine] = text(entry.signature);
  const signature = Buffer.from(line!, "base64");
  expect(signature.subarray(0, 2).toString()).toBe("ED");
  expect(signature.subarray(2, 10)).toEqual(pub.subarray(2, 10));
  const ed25519 = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub.subarray(10)]), format: "der", type: "spki" });
  expect(verify(null, createHash("blake2b512").update(bytes).digest(), ed25519, signature.subarray(10))).toBe(true);
  const comment = trusted!.slice("trusted comment: ".length);
  expect(verify(null, Buffer.concat([signature.subarray(10), Buffer.from(comment)]), ed25519, Buffer.from(globalLine!, "base64"))).toBe(true);
  // `verify_signed_version`.
  expect(comment.split("\t")).toContain(`version:${feed.version}`);
  return bytes;
}

const served = (url: string): Buffer => {
  const prefix = `https://github.com/${repository}/releases/download/v${version}/`;
  expect(url.startsWith(prefix)).toBe(true);
  return readFileSync(join(folder, url.slice(prefix.length)));
};

describe("the release", () => {
  it.each([
    ["windows", "x86_64", "nsis", "x64-setup.exe"],
    ["darwin", "aarch64", "app", "aarch64.app.tar.gz"],
  ])("is one beta.4 installs on %s %s", (os, arch, installer, ending) => {
    const bytes = betaFourAccepts(os, arch, installer, key.publicKey, served);
    expect(bytes.equals(readFileSync(join(folder, `m4code_${version}_${ending}`)))).toBe(true);
    // `extract` on Windows goes by the first bytes, and on macOS unpacks a gzip.
    expect(bytes.subarray(0, 2)).toEqual(os === "windows" ? Buffer.from("MZ") : Buffer.from([0x1f, 0x8b]));
  });

  it.each([
    ["win32", "x64"],
    ["darwin", "arm64"],
  ] as const)("is one the new app installs on %s %s", async (platform, arch) => {
    const source: UpdateSource = {
      endpoint: "https://github.com/feed",
      publicKey: key.publicKey,
      current: "1.0.0-beta.4",
      targets: targetsFor(platform, arch),
      fetch: async (url) => new Response((url as string) === "https://github.com/feed" ? JSON.stringify(manifest) : new Uint8Array(served(url as string))),
    };
    const found = await findRelease(source);
    await expect(downloadRelease(source, found!)).resolves.toMatchObject({ release: { version } });
  });

  it.each([["x64"], ["arm64"]] as const)("is one a Linux server installs on %s", async (arch) => {
    const source: UpdateSource = {
      endpoint: "https://github.com/feed",
      publicKey: key.publicKey,
      current: "1.0.0-beta.4",
      targets: [serverTarget(arch)],
      fetch: async (url) => new Response((url as string) === "https://github.com/feed" ? JSON.stringify(manifest) : new Uint8Array(served(url as string))),
    };
    const found = await findRelease(source);
    expect(found!.url).toContain(`m4code-server_${version}_linux-${arch}.tar.gz`);
    await expect(downloadRelease(source, found!)).resolves.toMatchObject({ release: { version } });
  });

  it("offers the Linux servers their own targets, and Intel Macs nothing", () => {
    expect(Object.keys(manifest.platforms).filter((target) => target.startsWith("darwin-x86_64"))).toEqual([]);
    for (const arch of ["x64", "arm64"]) {
      const entry = manifest.platforms[serverTarget(arch)];
      expect(entry).toBeDefined();
      expect(entry!.url).toContain(`m4code-server_${version}_linux-${arch}.tar.gz`);
    }
  });

  it("is not made with a key the installed apps do not carry, nor under another version's tag", () => {
    const other = throwawayKey("other");
    expect(() => release({ env: other.env })).toThrow("another key");
    expect(() => release({ tag: "v1.0.0-beta.6" })).toThrow("does not match");
  }, 60_000);

  it("is not made from a missing file or an archive that holds another app", () => {
    const arm = `m4code_${version}_aarch64.app.tar.gz`;
    pack(arm, "other.app");
    expect(() => release()).toThrow("holds no m4code.app");
    pack(arm, "m4code.app", true);
    expect(() => release()).toThrow("holds a hard link");
    pack(arm, "m4code.app", false, null);
    expect(() => release()).toThrow("holds no terminal module");
    if (process.platform !== "win32") {
      pack(arm, "m4code.app", false, 0o644);
      expect(() => release()).toThrow("spawn-helper that cannot run");
    }
    rmSync(join(folder, arm));
    expect(() => release()).toThrow(`Not packaged: ${arm}`);
  }, 60_000);

  it("overrides electron-builder's Windows running-app check without the single-process PowerShell bug", () => {
    const nsh = readFileSync(join(import.meta.dirname, "installer.nsh"), "utf8");
    expect(nsh).toContain("!macro customCheckAppRunning");
    expect(nsh).toContain("@(Get-CimInstance -ClassName Win32_Process");
    expect(nsh).toContain("M4CODE_SELF_PID");
    expect(nsh).toContain("-WindowStyle Hidden");
    expect(nsh).toContain("Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue");
    expect(nsh).toContain("taskkill /T /F");
  });
});
