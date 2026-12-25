/**
 * `vp run desktop`: the desktop app with the client reloading live. It is "m4code Dev", with its own identifier, data
 * folder and link scheme, so it never takes over an installed m4code. A change to the host or the shell takes a restart.
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const url = "http://localhost:1420";
const windows = process.platform === "win32";
// `vp` is a command script on Windows, which only a shell runs.
const vp = (args, options) => spawn(`vp ${args}`, { cwd: root, shell: true, stdio: "inherit", ...options });

const packed = spawnSync("vp pack", { cwd: root, shell: true, stdio: "inherit" });
if (packed.status !== 0) process.exit(packed.status ?? 1);

const alreadyUp = await fetch(url).then(
  () => true,
  () => false,
);
if (alreadyUp) {
  console.error(`${url} is already answering; stop the other dev server before running desktop dev.`);
  process.exit(1);
}

const vite = vp("dev", { detached: !windows });
const stopVite = () => {
  if (vite.exitCode !== null) return;
  if (windows) spawnSync("taskkill", ["/pid", String(vite.pid), "/T", "/F"], { stdio: "ignore" });
  else process.kill(-Number(vite.pid), "SIGTERM");
};
process.on("exit", stopVite);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
vite.on("close", (code) => process.exit(code ?? 1));

for (let tries = 0; ; tries++) {
  const up = await fetch(url).then(
    (response) => response.ok,
    () => false,
  );
  if (up) break;
  if (tries > 300) throw new Error(`Vite did not answer at ${url}.`);
  await new Promise((done) => setTimeout(done, 200));
}

const electron = createRequire(import.meta.url)("electron");
const env = { ...process.env, M4CODE_DEV_URL: url };
delete env.ELECTRON_RUN_AS_NODE;
spawn(electron, [resolve(root, "out/main.mjs"), ...process.argv.slice(2)], { cwd: root, env, stdio: "inherit" }).on("close", (code) =>
  process.exit(code ?? 1),
);
