import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessInfo } from "@/protocol/HarnessInfo";

import { failure, type Failure, refuse } from "../base/errors.ts";
import { tempDir } from "../git/test-repo.ts";
import type { Adapter, HarnessCatalog, Installer } from "../harness/adapter.ts";
import { createMaintenance } from "../harness/maintenance.ts";
import { probeLock } from "../harness/probe.ts";
import { adapterOf } from "../harness/registry.ts";
import { testProgram } from "../platform/test-program.ts";
import type { Client } from "../server/client.ts";
import { enabledHarnessesList } from "../store/settings.ts";
import type { Opening } from "../terminals/terminals.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { type HarnessNeeds, harnessMethods } from "./harness-methods.ts";

afterEach(closeTestHosts);

/**
 * A CLI that answers what the files beside it say: `status.json` for `auth status`, `logout` (an exit code) for
 * `auth logout`, and `npm root -g`, since it stands in for npm too. It notes every run.
 */
const CLI = `
const fs = require("node:fs");
const path = require("node:path");
const here = __dirname;
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(path.join(here, "runs.log"), args + "\\n");
const read = (name, fallback) => (fs.existsSync(path.join(here, name)) ? fs.readFileSync(path.join(here, name), "utf8") : fallback);
const status = () => process.stdout.write(read("status.json", '{"loggedIn":false}'));
if (args === "auth status") {
  // Gives up by itself, signed in, so that a host that never ends it fails a test rather than hanging it.
  if (fs.existsSync(path.join(here, "hang"))) setTimeout(() => process.stdout.write('{"loggedIn":true}'), 30_000);
  else if (fs.existsSync(path.join(here, "slow"))) {
    const answer = read("status.json", '{"loggedIn":false}');
    const wait = setInterval(() => {
      if (!fs.existsSync(path.join(here, "go"))) return;
      clearInterval(wait);
      process.stdout.write(answer);
    }, 20);
  } else status();
} else if (args === "auth logout") {
  process.stderr.write(read("logout.err", ""));
  process.exitCode = Number(read("logout", "0"));
} else if (args === "--version") {
  process.stdout.write(read("version", "v2.3.4 (Claude Code)"));
  process.exitCode = Number(read("version.code", "0"));
} else if (args === "root -g") process.stdout.write(read("npm-root", path.join(here, "node_modules")));
`;

interface Opened extends Opening {
  readonly connection: string;
  readonly exit: (code: number | null) => Promise<void>;
}

/** A host whose `claude` is the fake CLI, installed by the fake npm beside it. */
async function setup(
  options: {
    installed?: boolean;
    installer?: Installer;
    needs?: Partial<HarnessNeeds>;
    probe?: (adapter: Adapter) => Effect.Effect<HarnessCatalog, Failure>;
  } = {},
) {
  const folder = tempDir();
  const exe = testProgram(folder, "claude", CLI);
  const say = (name: string, content: string) => writeFileSync(join(folder, name), content);
  // On Windows npm's commands sit in the folder that holds `node_modules`.
  mkdirSync(join(folder, "node_modules", "fake-cli"), { recursive: true });
  writeFileSync(join(folder, "node_modules", "fake-cli", "package.json"), "{}");
  // Elsewhere they are links into the package.
  if (process.platform !== "win32") {
    renameSync(exe, join(folder, "node_modules", "fake-cli", "claude"));
    symlinkSync(join(folder, "node_modules", "fake-cli", "claude"), exe);
  }
  const state = { installed: options.installed ?? true, executable: exe, looks: 0 };
  const locate = () => Effect.sync(() => (state.installed ? state.executable : null));
  const real = adapterOf("claude");
  const claude: Partial<Adapter> = {
    name: real.name,
    installer: options.installer ?? { npm: "fake-cli" },
    capabilities: real.capabilities,
    discover: locate,
    server: Effect.sync(() => (state.looks++, { program: "claude", args: [] })),
    signIn: { ...real.signIn, locate },
  };
  const h = await testHost({
    adapters: { claude },
    outside: {
      fakeAgent: false,
      probe: options.probe ?? (() => Effect.succeed({ models: [], modes: [] })),
    },
  });
  const opened: Opened[] = [];
  let failing = false;
  const needs: HarnessNeeds = {
    fakeAgent: false,
    find: () => Effect.succeed(exe),
    reloadPath: Effect.void,
    terminals: {
      openCommand: (client, opening, onExit) =>
        failing
          ? Effect.fail(refuse("failed", "no terminal"))
          : Effect.sync(() => {
              opened.push({
                ...opening,
                connection: client.connection,
                exit: (code) => Effect.runPromise(onExit?.(code) ?? Effect.void),
              });
              return `terminal-${opened.length}`;
            }),
    },
    ...options.needs,
  };
  const area = harnessMethods(h.host, needs);
  const client: Client = h.client(["read", "write", "terminal"]);
  const call = <T>(method: string, params: unknown) => Effect.runPromise(area(client, method, params)) as Promise<T>;
  const refusal = (method: string, params: unknown) => Effect.runPromise(Effect.flip(area(client, method, params)));
  const runs = () =>
    existsSync(join(folder, "runs.log")) ? readFileSync(join(folder, "runs.log"), "utf8").trim().split("\n") : [];
  const enabled = () => enabledHarnessesList(h.host.settings.current);
  const enable = (...harnesses: Harness[]) => expect(h.host.settings.set([["enabled_harnesses", harnesses]], false)).toBe(null);
  return { h, folder, exe, say, state, opened, area, client, call, refusal, runs, enabled, enable, fail: () => (failing = true) };
}

const config = (call: Awaited<ReturnType<typeof setup>>["call"], harness: Harness = "claude") =>
  call<HarnessConfig>("harness.config", { harness });

test("the page says whether the CLI is installed, who is signed in and how to install it", async () => {
  const s = await setup();
  s.say("status.json", '{"loggedIn":true,"email":"dev@example.com"}');
  const page = await config(s.call);
  expect(page).toMatchObject({ harness: "claude", enabled: true, claude: { found: s.exe, executable: null } });
  expect(page.setup).toEqual({
    installed: true,
    executable: s.exe,
    authenticated: true,
    account: "dev@example.com",
    installCommand: "npm install -g fake-cli",
    canSignOut: true,
  });
  s.state.installed = false;
  expect((await config(s.call)).setup).toMatchObject({ installed: false, executable: null, authenticated: null });
}, 60_000);

test("a sign-in status is kept for a minute, and rechecking or signing in asks again", async () => {
  const s = await setup();
  const asked = () => s.runs().filter((run) => run === "auth status").length;
  await Effect.runPromise(
    Effect.gen(function* () {
      const page = Effect.map(s.area(s.client, "harness.config", { harness: "claude" }), (got) => (got as HarnessConfig).setup);
      expect((yield* page).authenticated).toBe(false);
      s.say("status.json", '{"loggedIn":true}');
      yield* TestClock.adjust(59_999);
      expect((yield* page).authenticated).toBe(false);
      yield* TestClock.adjust(1);
      expect((yield* page).authenticated).toBe(true);
      expect(asked()).toBe(2);
      yield* s.area(s.client, "harness.doctor", {});
      yield* page;
      expect(asked()).toBe(3);
      yield* s.area(s.client, "harness.signIn", { harness: "claude" });
      yield* Effect.promise(() => s.opened[0]!.exit(0));
      yield* page;
      expect(asked()).toBe(4);
    }).pipe(Effect.provide(TestClock.layer())),
  );
}, 60_000);

test("a probe that was running when the cache was cleared does not put its old answer back", async () => {
  const s = await setup();
  s.say("slow", "");
  const before = config(s.call);
  await vi.waitFor(() => expect(s.runs()).toContain("auth status"), { timeout: 20_000 });
  // Signed in elsewhere while the probe was under way.
  s.say("status.json", '{"loggedIn":true}');
  await s.call("harness.doctor", {});
  s.say("go", "");
  // It reads again before answering, so even the page that was waiting gets the new sign-in.
  expect((await before).setup.authenticated).toBe(true);
  expect((await config(s.call)).setup.authenticated).toBe(true);
}, 60_000);

test("a CLI that does not answer is ended after ten seconds and reads as unknown", async () => {
  const s = await setup();
  s.say("hang", "");
  await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(s.area(s.client, "harness.config", { harness: "claude" }));
      yield* Effect.promise(() => vi.waitFor(() => expect(s.runs()).toContain("auth status"), { timeout: 20_000 }));
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(reading)).toMatchObject({ setup: { installed: true, authenticated: null } });
    }).pipe(Effect.provide(TestClock.layer())),
  );
}, 60_000);

test("a fake-agent host never asks a CLI about its login", async () => {
  const s = await setup({ needs: { fakeAgent: true } });
  expect((await config(s.call)).setup.authenticated).toBe(null);
  expect(s.runs()).toEqual([]);
}, 60_000);

test("a write is saved, and what it affects is looked at again", async () => {
  const s = await setup();
  s.h.asked.length = 0;
  expect(await s.call("harness.set", { harness: "claude", path: "chrome_default", value: true })).toBe(null);
  expect(s.h.host.settings.current.chrome_default).toBe(true);
  expect(s.h.asked).toEqual(["changed chrome_default", "tell linked desktops"]);
  s.h.asked.length = 0;
  await s.call("harness.set", { harness: "claude", path: "enabled_harnesses", value: ["codex"] });
  expect(s.enabled()).toEqual(["codex"]);
  expect(s.h.asked).toContain("sync skills");
  expect(s.h.asked).not.toContain("tell linked desktops");
  await s.call("harness.set", { harness: "claude", path: "claude_subagents.on", value: false });
  await s.call("harness.setModels", { harness: "codex", picked: ["m"] });
  expect(s.h.host.settings.current.custom_subagents.codex_models).toEqual(["m"]);
  await s.call("harness.setModels", { harness: "claude", picked: ["c"] });
  expect(s.h.host.settings.current.claude_picked).toEqual(["c"]);
  expect(await s.call("harness.models", { harness: "claude" })).toEqual([]);

  expect(await s.refusal("harness.set", { harness: "claude", path: "enabled_harnesses", value: [] })).toMatchObject({
    code: "bad_request",
    message: "At least one harness stays on: m4code needs somewhere to start a session.",
  });
  expect(s.enabled()).toEqual(["codex"]);
  expect(await s.refusal("harness.set", { harness: "claude", path: "chrome_default" })).toMatchObject({ code: "bad_request" });
  expect(await s.refusal("harness.config", { harness: "cursor" })).toMatchObject({ code: "bad_request" });
  expect(await s.refusal("harness.uninstall", { harness: "claude" })).toMatchObject({ code: "unsupported" });
}, 60_000);

test("installing runs the installer in the caller's terminal, one action at a time, and switches a new CLI on", async () => {
  const s = await setup({ installed: false });
  s.enable("codex");
  expect(await s.call("harness.install", { harness: "claude" })).toEqual({
    terminalId: "terminal-1",
    command: "npm install -g fake-cli",
  });
  const [run] = s.opened;
  expect(run).toMatchObject({ program: s.exe, args: ["install", "-g", "fake-cli"], cols: 100, rows: 28 });
  expect(run?.connection).toBe(s.client.connection);
  for (const method of ["harness.install", "harness.signIn", "harness.signOut"]) {
    expect(await s.refusal(method, { harness: "claude" })).toMatchObject({
      code: "conflict",
      message: "Another setup action for Claude Code is running. Wait for it to finish and try again.",
    });
  }
  s.state.installed = true;
  await run!.exit(0);
  await vi.waitFor(() => expect(s.enabled()).toEqual(["claude", "codex"]));
  await s.call("harness.signIn", { harness: "claude", cols: 80, rows: 24 });
  expect(s.opened[1]).toMatchObject({ cols: 80, rows: 24 });
}, 60_000);

test("updating or a failed install leaves the switch as the user had it", async () => {
  for (const [installed, code] of [
    [true, 0],
    [false, 1],
    [false, null],
  ] as const) {
    const s = await setup({ installed });
    s.enable("codex");
    await s.call("harness.install", { harness: "claude" });
    const looks = s.state.looks;
    await s.opened[0]!.exit(code);
    // The harnesses are looked at again, after which the switch has had its chance to move.
    await vi.waitFor(() => expect(s.state.looks).toBeGreaterThan(looks));
    expect(s.enabled()).toEqual(["codex"]);
  }
}, 60_000);

test("an install that cannot start frees the harness", async () => {
  const s = await setup();
  s.fail();
  expect(await s.refusal("harness.install", { harness: "claude" })).toMatchObject({ message: "no terminal" });
  expect(await s.refusal("harness.install", { harness: "claude" })).toMatchObject({ message: "no terminal" });
  expect(await s.refusal("harness.signIn", { harness: "claude" })).toMatchObject({ message: "no terminal" });
  expect(await s.refusal("harness.signIn", { harness: "claude" })).toMatchObject({ message: "no terminal" });
}, 60_000);

test("the installer never adds a second copy of a CLI it does not reach", async () => {
  const s = await setup();
  // A configured path is the user's own install, wherever it is.
  expect(s.h.host.settings.set([["claude_path", s.exe]], false)).toBe(null);
  expect(await s.refusal("harness.install", { harness: "claude" })).toMatchObject({
    code: "conflict",
    message: "Use the original installer to update Claude Code or check its configured path.",
  });
  expect(s.h.host.settings.set([["claude_path", null]], false)).toBe(null);
  const elsewhere = await setup({ installer: "claude" });
  expect(await elsewhere.refusal("harness.install", { harness: "claude" })).toMatchObject({ code: "conflict" });
  expect(s.opened).toEqual([]);
}, 60_000);

test("an existing antigravity is left to update itself", async () => {
  const s = await setup({ installer: "antigravity" });
  const home = tempDir();
  const bin = process.platform === "win32" ? join(home, "agy", "bin") : join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const agy = testProgram(bin, "agy", "");
  vi.stubEnv("LOCALAPPDATA", home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  s.state.executable = agy;
  const error = await s.refusal("harness.install", { harness: "claude" });
  vi.unstubAllEnvs();
  expect(error).toMatchObject({ code: "unsupported" });
  expect(error.message).toContain("updates itself in the background");
  vi.unstubAllEnvs();
}, 60_000);

test("npm and uv are asked for by name when they are missing", async () => {
  for (const [installer, message] of [
    [{ npm: "fake-cli" }, "Install Node.js and npm first to install Claude Code."],
    [{ uv: "fake-cli" }, "Install uv from https://docs.astral.sh/uv/ first to install Claude Code."],
  ] as const) {
    let reloads = 0;
    const s = await setup({
      installed: false,
      installer,
      needs: {
        find: () => Effect.succeed(null),
        reloadPath: Effect.sync(() => {
          reloads += 1;
        }),
      },
    });
    expect(await s.refusal("harness.install", { harness: "claude" })).toMatchObject({ code: "unsupported", message });
    // Looked again first, for a tool installed since m4code started.
    expect(reloads).toBe(1);
  }
}, 60_000);

test("switching accounts signs out before the sign-in starts, and says why when it cannot", async () => {
  const s = await setup();
  expect(await s.call("harness.signIn", { harness: "claude", switchAccount: true })).toEqual({
    terminalId: "terminal-1",
    command: "claude auth login",
  });
  expect(s.runs()).toEqual(["auth logout"]);
  expect(s.opened[0]).toMatchObject({ program: s.exe, args: ["auth", "login"] });
  await s.opened[0]!.exit(0);
  await s.call("harness.signIn", { harness: "claude" });
  expect(s.runs()).toEqual(["auth logout"]);
  await s.opened[1]!.exit(0);

  s.say("logout", "1");
  s.say("logout.err", "token locked");
  expect(await s.refusal("harness.signIn", { harness: "claude", switchAccount: true })).toMatchObject({
    code: "failed",
    message: "Could not sign out of Claude Code. token locked",
  });
  expect(s.opened).toHaveLength(2);
  expect(await s.refusal("harness.signOut", { harness: "claude" })).toMatchObject({ code: "failed" });
  s.say("logout", "0");
  expect(await s.call("harness.signOut", { harness: "claude" })).toBe(null);

  s.state.installed = false;
  expect(await s.refusal("harness.signIn", { harness: "claude" })).toMatchObject({
    code: "unsupported",
    message: "Install Claude Code first.",
  });
}, 60_000);

test("a CLI with no way to sign out says so", async () => {
  const s = await setup();
  expect(await s.refusal("harness.signOut", { harness: "opencode" })).toMatchObject({ code: "unsupported" });
}, 60_000);

test("an update check reads the installed version and asks the registry for the newest", async () => {
  const urls: string[] = [];
  let answer = () => new Response('{"version":"3.0.0"}');
  const fetcher: typeof fetch = async (url) => {
    urls.push(url as string);
    return answer();
  };
  const s = await setup({ installer: { npm: "@scope/fake-cli" }, needs: { fetch: fetcher } });
  mkdirSync(join(s.folder, "node_modules", "@scope", "fake-cli"), { recursive: true });
  writeFileSync(join(s.folder, "node_modules", "@scope", "fake-cli", "package.json"), "{}");
  const check = () => s.call("harness.checkUpdate", { harness: "claude" });
  if (process.platform === "win32") {
    expect(await check()).toEqual({
      current: "2.3.4",
      latest: "3.0.0",
      selfUpdates: false,
      command: "npm install -g @scope/fake-cli",
    });
  }
  answer = () => new Response("busy", { status: 503 });
  expect(await check()).toMatchObject({ current: "2.3.4", latest: null });
  expect(urls.at(-1)).toBe("https://registry.npmjs.org/@scope%2ffake-cli/latest");
  expect(s.h.host.settings.set([["claude_path", s.exe]], false)).toBe(null);
  expect(await check()).toMatchObject({ command: null });
  s.say("version.code", "1");
  expect(await s.refusal("harness.checkUpdate", { harness: "claude" })).toMatchObject({
    code: "failed",
    message: "Could not read the installed version.",
  });
  s.state.installed = false;
  expect(s.h.host.settings.set([["claude_path", null]], false)).toBe(null);
  expect(await check()).toBe(null);
}, 60_000);

test("a sign-in status read asks for models again only when the reading changed", async () => {
  const folder = tempDir();
  const exe = testProgram(folder, "claude", CLI);
  const say = (name: string, content: string) => writeFileSync(join(folder, name), content);
  const real = adapterOf("claude");
  const adapter: Adapter = {
    ...real,
    installer: { npm: "fake-cli" },
    discover: () => Effect.succeed(exe),
    signIn: { ...real.signIn, locate: () => Effect.succeed(exe) },
  };
  let changes = 0;
  const maintenance = createMaintenance({
    fakeAgent: false,
    onAuthChanged: () => Effect.sync(() => {
      changes++;
    }),
  });
  const read = () => maintenance.setup(adapter, null);
  await Effect.runPromise(
    Effect.gen(function* () {
      say("status.json", '{"loggedIn":false}');
      expect((yield* read()).authenticated).toBe(false);
      expect(changes).toBe(0);
      maintenance.invalidate("claude");
      expect((yield* read()).authenticated).toBe(false);
      expect(changes).toBe(0);
      say("status.json", '{"loggedIn":true}');
      maintenance.invalidate("claude");
      expect((yield* read()).authenticated).toBe(true);
      expect(changes).toBe(1);
      maintenance.invalidate("claude");
      expect((yield* read()).authenticated).toBe(true);
      expect(changes).toBe(1);
    }),
  );
}, 60_000);

test("opening a harness page refreshes its models in the background, at most once a minute", async () => {
  const gate = Deferred.makeUnsafe<HarnessCatalog, Failure>();
  let probes = 0;
  let running = 0;
  let most = 0;
  const s = await setup({
    probe: () =>
      Effect.suspend(() => {
        probes++;
        running++;
        most = Math.max(most, running);
        return Deferred.await(gate);
      }).pipe(Effect.ensuring(Effect.sync(() => running--))),
  });
  s.say("status.json", '{"loggedIn":false}');
  await Effect.runPromise(
    Effect.gen(function* () {
      const page = () => s.area(s.client, "harness.config", { harness: "claude" });
      expect(yield* page()).toMatchObject({ models: [] });
      yield* Effect.promise(() => vi.waitFor(() => expect(probes).toBe(1), { timeout: 20_000 }));
      yield* page();
      yield* Effect.promise(() => new Promise((done) => setImmediate(done)));
      expect(probes).toBe(1);
      // Still hanging after a minute: a page view cannot start a second lookup alongside it.
      yield* TestClock.adjust(60_000);
      yield* page();
      yield* Effect.promise(() => new Promise((done) => setImmediate(done)));
      expect([probes, most]).toEqual([1, 1]);
      yield* Deferred.succeed(gate, { models: [{ efforts: null, id: "fresh", name: "Fresh" }], modes: [] });
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(s.h.host.settings.current.claude_models.map((model) => model.id)).toEqual(["fresh"]), {
          timeout: 20_000,
        }),
      );
      expect(
        s.h.events.some(
          (event) =>
            event.type === "harnesses" &&
            event.harnesses.some((info) => info.harness === "claude" && info.models.some((model) => model.id === "fresh")),
        ),
      ).toBe(true);
      yield* TestClock.adjust(60_000);
      yield* page();
      yield* Effect.promise(() => vi.waitFor(() => expect(probes).toBe(2), { timeout: 20_000 }));
    }).pipe(Effect.provide(TestClock.layer())),
  );
}, 60_000);

test("a changed sign-in refreshes models within the page minute", async () => {
  let probes = 0;
  const s = await setup({
    probe: () =>
      Effect.sync(() => {
        probes++;
        return { models: [{ efforts: null, id: `m${probes}`, name: `M${probes}` }], modes: [] };
      }),
  });
  const other = testProgram(s.folder, "claude2", CLI);
  s.say("status.json", '{"loggedIn":false}');
  await Effect.runPromise(
    Effect.gen(function* () {
      const page = () => s.area(s.client, "harness.config", { harness: "claude" });
      yield* page();
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(s.h.host.settings.current.claude_models.map((model) => model.id)).toEqual(["m1"]), {
          timeout: 20_000,
        }),
      );
      s.say("status.json", '{"loggedIn":true}');
      s.state.executable = other;
      yield* page();
      yield* Effect.promise(() => vi.waitFor(() => expect(probes).toBe(2), { timeout: 20_000 }));
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(s.h.host.settings.current.claude_models.map((model) => model.id)).toEqual(["m2"]), {
          timeout: 20_000,
        }),
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );
}, 60_000);

test("a changed sign-in during a lookup runs one more lookup after it", async () => {
  const gates = [Deferred.makeUnsafe<HarnessCatalog, Failure>(), Deferred.makeUnsafe<HarnessCatalog, Failure>()];
  let probes = 0;
  let running = 0;
  let most = 0;
  const s = await setup({
    probe: () =>
      Effect.suspend(() => {
        const gate = gates[Math.min(probes, gates.length - 1)]!;
        probes++;
        running++;
        most = Math.max(most, running);
        return Deferred.await(gate);
      }).pipe(Effect.ensuring(Effect.sync(() => running--))),
  });
  const other = testProgram(s.folder, "claude2", CLI);
  s.say("status.json", '{"loggedIn":false}');
  await Effect.runPromise(
    Effect.gen(function* () {
      const page = () => s.area(s.client, "harness.config", { harness: "claude" });
      yield* page();
      yield* Effect.promise(() => vi.waitFor(() => expect(probes).toBe(1), { timeout: 20_000 }));
      s.say("status.json", '{"loggedIn":true}');
      s.state.executable = other;
      yield* page();
      yield* Effect.promise(() => new Promise((done) => setImmediate(done)));
      expect([probes, most]).toEqual([1, 1]);
      yield* Deferred.succeed(gates[0]!, { models: [{ efforts: null, id: "old", name: "Old" }], modes: [] });
      yield* Effect.promise(() => vi.waitFor(() => expect(probes).toBe(2), { timeout: 20_000 }));
      yield* Deferred.succeed(gates[1]!, { models: [{ efforts: null, id: "new", name: "New" }], modes: [] });
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(s.h.host.settings.current.claude_models.map((model) => model.id)).toEqual(["new"]), {
          timeout: 20_000,
        }),
      );
      expect(most).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );
}, 60_000);

test("opening the page of a turned-off agent does not ask its program for models", async () => {
  let probes = 0;
  const s = await setup({
    probe: () =>
      Effect.sync(() => {
        probes++;
        return { models: [{ efforts: null, id: "fresh", name: "Fresh" }], modes: [] };
      }),
  });
  expect(s.h.host.settings.set([["enabled_harnesses", ["codex"]]], false)).toBe(null);
  s.say("status.json", '{"loggedIn":false}');
  expect(await config(s.call)).toMatchObject({ enabled: false });
  await new Promise((done) => setImmediate(done));
  expect(probes).toBe(0);
  expect(s.h.host.settings.current.claude_models).toEqual([]);
}, 60_000);

test("rechecking answers what was found just now", async () => {
  const s = await setup();
  const failing = s.h.host.adapter("claude") as { server: Adapter["server"] };
  await s.call("harness.doctor", {});
  failing.server = Effect.fail(failure("claude is gone"));
  const found = await s.call<HarnessInfo[]>("harness.doctor", {});
  expect(found.find((info) => info.harness === "claude")?.problem).toBe("claude is gone");
  expect(s.h.events.some((event) => event.type === "harnesses")).toBe(true);
}, 60_000);

test("a failed model check keeps the known models on the page, in the picker and for list_models", async () => {
  const gate = Deferred.makeUnsafe<HarnessCatalog, Failure>();
  let calls = 0;
  const s = await setup({
    probe: () =>
      Effect.suspend(() => {
        calls++;
        return calls === 1 ? Deferred.await(gate) : Effect.succeed({ models: [{ efforts: null, id: "fresh", name: "Fresh" }], modes: [] });
      }),
  });
  s.enable("claude");
  expect(
    s.h.host.settings.set(
      [
        ["claude_models", [{ id: "opus", name: "Opus", efforts: null }]],
        ["claude_picked", ["opus"]],
      ],
      false,
    ),
  ).toBe(null);
  s.say("status.json", '{"loggedIn":true}');

  const slow = await config(s.call);
  expect(slow).toMatchObject({
    models: [{ id: "opus", name: "Opus" }],
    checking: true,
    modelsError: null,
    problem: null,
  });
  await vi.waitFor(() => expect(calls).toBe(1), { timeout: 20_000 });
  const rows = [{ id: "opus", name: "Opus", picked: true, offered: true }];
  expect(await s.call("harness.models", { harness: "claude" })).toEqual(rows);

  Effect.runSync(Deferred.fail(gate, failure("claude didn't answer within 60 seconds")));
  await expect
    .poll(async () => (await config(s.call)).modelsError, { timeout: 20_000 })
    .toBe("claude didn't answer within 60 seconds");
  expect(await config(s.call)).toMatchObject({
    models: [{ id: "opus", name: "Opus" }],
    checking: false,
    modelsError: "claude didn't answer within 60 seconds",
    problem: null,
  });
  expect(await s.call("harness.models", { harness: "claude" })).toEqual(rows);
  expect(await Effect.runPromise(s.h.host.harnesses.models)).toEqual([
    { harness: "claude", id: "opus", name: "Opus", efforts: null },
  ]);

  // Try again asks the agent at once and replaces the stale list when it answers.
  await s.call("harness.doctor", {});
  await vi.waitFor(() => expect(s.h.host.settings.current.claude_models.map((model) => model.id)).toEqual(["fresh"]), {
    timeout: 20_000,
  });
  expect(await config(s.call)).toMatchObject({
    models: [{ id: "fresh", name: "Fresh" }],
    checking: false,
    modelsError: null,
    problem: null,
  });
  expect(calls).toBeGreaterThanOrEqual(2);
}, 60_000);

test("reading an agent's page does not wait for a model check holding its probe lock", async () => {
  const waiting: { release: (() => void) | null } = { release: null };
  let started = false;
  const s = await setup({
    probe: (adapter) =>
      probeLock(adapter.harness).withPermit(
        Effect.promise(async () => {
          started = true;
          await new Promise<void>((done) => {
            waiting.release = done;
          });
          return { models: [{ efforts: null, id: "late", name: "Late" }], modes: [] };
        }),
      ),
  });
  s.enable("claude");
  s.say("status.json", '{"loggedIn":true}');
  await s.call("harness.doctor", {});
  await vi.waitFor(() => expect(started).toBe(true), { timeout: 20_000 });
  try {
    const result = await Promise.race([
      s.call<HarnessConfig>("harness.config", { harness: "claude" }),
      new Promise<"blocked">((done) => setTimeout(() => done("blocked"), 2_000)),
    ]);
    expect(result).not.toBe("blocked");
    if (result !== "blocked") expect(result).toMatchObject({ harness: "claude", setup: { installed: true } });
  } finally {
    waiting.release?.();
  }
  await vi.waitFor(() => expect(s.h.host.settings.current.claude_models.map((model) => model.id)).toEqual(["late"]), {
    timeout: 20_000,
  });
}, 60_000);

test.runIf(process.platform !== "win32")("npm's own CLI is still recognized when npm's prefix is reached through a link", async () => {
  const s = await setup();
  const alias = join(tempDir(), "prefix");
  symlinkSync(s.folder, alias);
  s.say("npm-root", join(alias, "node_modules"));
  expect((await config(s.call)).setup.installCommand).toBe("npm install -g fake-cli");
  expect(await s.call("harness.install", { harness: "claude" })).toMatchObject({ command: "npm install -g fake-cli" });
});
