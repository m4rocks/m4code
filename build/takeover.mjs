/**
 * Proves on a clean Windows machine that this build takes over from the published Tauri app: installs beta.4, lets it
 * write its data, runs the new installer the way Tauri's updater does, and checks what is left.
 *
 *   node build/takeover.mjs <the new installer> <its version>
 *
 * It installs and removes m4code for the current user, so it only runs on a CI runner.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { chromium, _electron } from "playwright";

import { PUBLIC_KEY } from "../electron/update/config.ts";
import { Verifier } from "../electron/update/minisign.ts";

if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "win32") {
  throw new Error("This installs and removes m4code: it runs on a GitHub Windows runner only.");
}

const [installer, version] = process.argv.slice(2);
const OLD = "1.0.0-beta.4";
const RELEASE = `https://github.com/m4rocks/m4code/releases/download/v${OLD}`;
const { LOCALAPPDATA: local, APPDATA: roaming, USERPROFILE: home, RUNNER_TEMP: temp } = process.env;
const oldFolder = join(local, "m4code");
const oldApp = join(oldFolder, "m4code.exe");
const newApp = join(local, "Programs", "m4code", "m4code.exe");
const data = join(local, "m4rocks", "m4code", "data", "v1");
const userData = join(roaming, "rocks.m4.code", "window");
const project = join(temp, "takeover-project");

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const check = (ok, what) => {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok: ${what}`);
};

/** What `probe` answers once it is neither false, null nor an exception. */
async function until(what, probe, ms = 120_000) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    try {
      const found = await probe();
      if (found !== null && found !== undefined && found !== false) return found;
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`Timed out waiting for ${what}. ${last instanceof Error ? last.message : ""}`);
}

const running = (path) => {
  const listed = spawnSync("powershell", ["-NoProfile", "-Command", `@(Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq '${path}').ProcessId`], { encoding: "utf8" });
  return listed.stdout.split(/\s+/).filter(Boolean).map(Number);
};
const registry = (key, value) => spawnSync("reg", ["query", key, ...(value === null ? ["/ve"] : ["/v", value])], { encoding: "utf8" }).stdout ?? "";
const run = (file, args) =>
  new Promise((done, failed) => {
    spawn(file, args, { stdio: "inherit" }).once("error", failed).once("exit", done);
  });
const advert = () => JSON.parse(readFileSync(join(data, "host.json"), "utf8"));

/** One call over a new socket, as any client makes it. */
async function call(method, params = {}) {
  const { url, token } = advert();
  const socket = new WebSocket(`${url}?protocol=2&token=${token}`);
  await new Promise((opened, failed) => {
    socket.onopen = opened;
    socket.onerror = () => failed(new Error(`cannot connect to ${url}`));
  });
  let id = 0;
  const ask = (name, given) =>
    new Promise((answered, refused) => {
      const mine = ++id;
      const hear = ({ data: said }) => {
        const message = JSON.parse(said);
        if (message.id !== mine) return;
        socket.removeEventListener("message", hear);
        if (message.error) refused(new Error(message.error.message));
        else answered(message.result);
      };
      socket.addEventListener("message", hear);
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: mine, method: name, params: given }));
    });
  try {
    const welcome = await ask("host.hello", { clientKind: "desktop", clientId: "takeover", deviceName: "takeover", protocolVersion: 2 });
    return method === "host.hello" ? welcome : await ask(method, params);
  } finally {
    socket.close();
  }
}

/** The shortcuts a user starts m4code from, with what they point at. */
function shortcuts() {
  const folders = [join(roaming, "Microsoft", "Windows", "Start Menu", "Programs"), join(home, "Desktop")];
  return folders
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => readdirSync(folder, { recursive: true }).map((name) => join(folder, name)))
    .filter((path) => /m4code[^\\]*\.lnk$/i.test(path))
    .map((path) => {
      const read = spawnSync("powershell", ["-NoProfile", "-Command", `(New-Object -ComObject WScript.Shell).CreateShortcut('${path}').TargetPath`], { encoding: "utf8" });
      return { path, target: read.stdout.trim() };
    });
}

// The published app, as users have it: checked against the key its updates are signed with.
const manifest = await (await fetch(`${RELEASE}/latest.json`)).json();
const setup = Buffer.from(await (await fetch(`${RELEASE}/m4code_${OLD}_x64-setup.exe`)).arrayBuffer());
const verifier = new Verifier(PUBLIC_KEY, manifest.platforms["windows-x86_64"].signature);
verifier.update(setup);
verifier.finish(OLD);
const oldSetup = join(temp, "m4code-beta4-setup.exe");
writeFileSync(oldSetup, setup);
check((await run(oldSetup, ["/S"])) === 0 && existsSync(oldApp), "beta.4 is installed");

// Let it write what an update has to keep.
mkdirSync(project, { recursive: true });
// A hosted runner's processes are elevated, and WebView2 takes no extra arguments from an elevated app's environment or
// its user's registry: only from this machine-wide policy. Left in place no longer than beta.4 runs.
const POLICY = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
const policy = (...args) => spawnSync("reg", args, { stdio: "inherit" }).status === 0;
check(policy("add", POLICY, "/v", "m4code.exe", "/t", "REG_SZ", "/d", "--remote-debugging-port=9222", "/f"), "WebView2 may be inspected");
spawn(oldApp, [], { detached: true, stdio: "ignore" }).unref();
await until("beta.4's host", () => call("host.hello"));
await call("projects.add", { path: project });
await call("settings.set", { path: "start_on_login", value: true });
const browser = await until("beta.4's window", () => chromium.connectOverCDP("http://127.0.0.1:9222"));
const page = await until("beta.4's page", () => browser.contexts()[0].pages().find((open) => open.url().includes("tauri.localhost")));
await page.evaluate(() => localStorage.setItem("m4code.takeover", "written by beta.4"));
// Without the tray, closing the window quits the app, which saves its window and storage on the way out.
await call("settings.set", { path: "close_to_tray", value: false });
await sleep(3_000);
await browser.close().catch(() => undefined);
spawnSync("taskkill", ["/im", "m4code.exe"]);
await until("beta.4 to quit", () => running(oldApp).length === 0);
check(policy("delete", POLICY, "/v", "m4code.exe", "/f"), "the policy is gone again");
check(registry("HKCU\\Software\\Classes\\m4code\\shell\\open\\command", null).includes(oldApp), "beta.4 owns m4code://");
check(registry("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "m4code").includes(oldApp), "beta.4 starts at sign-in");
check(shortcuts().some(({ target }) => target.toLowerCase() === oldApp.toLowerCase()), "beta.4 has a shortcut");
// A place of its own, so that finding it again means it was carried over.
const placed = join(roaming, "rocks.m4.code", ".window-state.json");
check(existsSync(placed), "beta.4 saved its window's place");
const state = JSON.parse(readFileSync(placed, "utf8"));
Object.assign(state.main, { width: 900, height: 640, x: 40, y: 30, prev_x: 40, prev_y: 30, maximized: false, fullscreen: false });
writeFileSync(placed, JSON.stringify(state));

// What Tauri's updater runs for a passive NSIS update (`updater.rs`, `updater_parameters`).
check((await run(resolve(installer), ["/P", "/UPDATE", "/R", "/ARGS"])) === 0, "the new installer ends well");

check(!existsSync(oldFolder), "the Tauri app is gone");
check(existsSync(newApp), "the new app is installed");
await until("the installer to start the new app", () => running(newApp).length > 0);
await until("the takeover", () => JSON.parse(readFileSync(join(userData, "moved-from-tauri.json"), "utf8")).includes("storage"));
await until("the new host", async () => (await call("host.hello")).host.version === version);
await until("the sign-in entry to name the new app", () => {
  const entry = registry("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "m4code");
  return entry.includes(newApp) && entry.includes("--hidden");
});
check(true, "start-at-sign-in points at the new app");
check(registry("HKCU\\Software\\Classes\\m4code\\shell\\open\\command", null).includes(newApp), "m4code:// points at the new app");
const links = shortcuts();
console.log(links);
check(links.length > 0 && links.every(({ target }) => target.toLowerCase() === newApp.toLowerCase()), "every shortcut points at the new app");
check(existsSync(join(data, "backups", "state-before-electron.sqlite")), "the database was copied aside");
const moved = JSON.parse(readFileSync(join(userData, "window-state.json"), "utf8"));
check(moved.width === 900 && moved.height === 640, "the window's place was carried over");

// The installed program as it is: SQLite, the terminal module, and a shell run in it.
const checked = JSON.parse(spawnSync(newApp, ["--selfcheck"], { encoding: "utf8" }).stdout);
check(checked.code === 0 && JSON.parse(checked.output).terminal === "ok", "the installed app has a working terminal");

// A second start, after the first has ended: what was carried over is still there, and the app answers.
spawnSync("taskkill", ["/im", "m4code.exe", "/t", "/f"]);
await until("the new app to end", () => running(newApp).length === 0);
const app = await _electron.launch({ executablePath: newApp });
try {
  const window = await until("the new window", () => app.windows().find((open) => open.url() === "m4code-window://app/"));
  const welcome = await until("the new app's host", () => call("host.hello"));
  check(welcome.host.version === version, `the new app answers as ${version}`);
  check(welcome.projects.some(({ path }) => path.toLowerCase().endsWith("takeover-project")), "the project is kept");
  check(welcome.settings.start_on_login === true && welcome.settings.close_to_tray === false, "the settings are kept");
  check((await window.evaluate(() => localStorage.getItem("m4code.takeover"))) === "written by beta.4", "the page's storage is kept");
} finally {
  await app.close();
}
console.log("The takeover works.");
