// `settings.*`, `harness.*`, `platform.*`, `usage.windows`, `intelligence.*` and `push.*`.
//
// Nothing here may reach a real CLI or account: `claude` is a script of our own set as `claude_path`, and the calls
// that would run an installer, a sign-in or an editor are only tried where they must be refused.

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createECDH, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { HOST } from "./lib/env.ts";
import { eventually, Host, outsideDir } from "./lib/host.ts";

const windows = process.platform === "win32";
let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const get = () => client.call("settings.get");
const set = (path: string, value: unknown) => client.call("settings.set", { path, value });

describe("settings", () => {
  test("a fresh host's defaults", async () => {
    const fresh = await Host.start();
    const settings = await (await fresh.connect()).call("settings.get");
    expect(settings).toMatchObject({
      harness: "claude", enabled_harnesses: null, limit_policy: { kind: "pause" }, follow_up: "steer",
      auto_compact: true, idle_compact: true, auto_compact_k: 400, usage_display: "used",
      notify_finished: true, notify_needs_you: true, notify_failed: true, notify_limited: true,
      remove_merged_worktrees: true, auto_close_github: true, wake_lock: true, close_to_tray: true, auto_update: true,
      start_on_login: false, disable_agent_attribution: false, claude_path: null, shell: null,
    });
    expect(settings.client).toBeUndefined();
  });

  test("a dot path sets one key inside an object", async () => {
    expect(await set("new_session.effort", "low")).toBeNull();
    expect((await get()).new_session).toEqual({ model: null, effort: "low", permission_mode: null });
    await set("new_session.effort", null);
  });

  test("several updates land together, with one settings event", async () => {
    const mark = client.mark();
    await client.call("settings.set", { updates: [{ path: "scale", value: 90 }, { path: "follow_up", value: "queue" }] });
    await client.event("the settings", (e) => e.type === "settings" && e.settings.scale === 90 && e.settings.follow_up === "queue", mark);
    // No event ever showed one of the two without the other.
    const published = client.events.slice(mark).filter((e) => e.type === "settings");
    expect(published.every((e) => (e.settings.scale === 90) === (e.settings.follow_up === "queue"))).toBe(true);
  });

  test("one bad update keeps them all out", async () => {
    const before = await get();
    await refuses(client.call("settings.set", { updates: [{ path: "scale", value: 130 }, { path: "follow_up", value: "maybe" }] }), "bad_request", /follow_up|unknown variant/);
    expect(await get()).toEqual(before);
  });

  test("keys under client. are stored as given", async () => {
    await set("client.theme.name", "dark");
    expect((await get()).client).toEqual({ theme: { name: "dark" } });
  });

  test("an unknown key is accepted and not kept", async () => {
    expect(await set("no_such_setting", 1)).toBeNull();
    expect((await get()).no_such_setting).toBeUndefined();
  });

  test("refusals: no updates, no value, a value of the wrong type", async () => {
    await refuses(client.call("settings.set", { updates: [] }), "bad_request", "settings.set requires at least one update");
    await refuses(client.call("settings.set", { path: "scale" }), "bad_request", /^Bad parameters:/);
    await refuses(set("scale", "big"), "bad_request", /invalid type|scale/);
    await refuses(set("start_on_login", "yes"), "bad_request", /invalid type|start_on_login/);
  });

  test("a saved key this build cannot read costs no other setting, and stays as it was", async () => {
    const fresh = await Host.start();
    await fresh.kill();
    const stored = () => JSON.parse(fresh.db((db) => (db.prepare("SELECT value FROM settings_kv WHERE scope = 'environment' AND path = 'settings'").get() as { value: string }).value));
    fresh.db((db) => db.prepare("UPDATE settings_kv SET value = ? WHERE path = 'settings'").run(JSON.stringify({ tailscale_serve: false, follow_up: "telepathy", scale: 80 })));
    await fresh.boot();
    const c = await fresh.connect();
    expect(await c.call("settings.get")).toMatchObject({ follow_up: "steer", scale: 80 });
    await c.call("settings.set", { path: "scale", value: 90 });
    expect(stored()).toMatchObject({ follow_up: "telepathy", scale: 90, tailscale_serve: false });
  });

  test("the two Claude delegation switches are on only together", async () => {
    const before = (await get()).claude_subagents;
    for (const on of [false, true]) {
      for (const cross of [false, true]) {
        await set("claude_subagents", { on, cross_harness: cross, edits: false });
        expect((await get()).claude_subagents).toEqual({ on: on && cross, cross_harness: on && cross, edits: false });
      }
    }
    await set("claude_subagents", before);
  });

  test("tools the MCP server no longer has are dropped from the list", async () => {
    await set("m4code_tools_off", ["visual"]);
    expect((await get()).m4code_tools_off).toEqual([]);
  });
});

/** A `claude` of our own: it answers `--version`, `auth status` and `auth logout`, and logs what it was run with. */
function fakeClaude(into: string, fail = false) {
  const log = join(into, "claude.log");
  const script = join(into, windows ? "claude.cmd" : "claude");
  writeFileSync(script, windows
    ? `@echo off\r\necho %*>>"${log}"\r\nif "%1"=="--version" ${fail ? "exit /b 1" : "echo v9.9.9 (Claude Code)"}\r\nif "%2"=="logout" ${fail ? "(echo nope 1>&2 & exit /b 1)" : "exit /b 0"}\r\nexit /b 0\r\n`
    : `#!/bin/sh\necho "$@" >> "${log}"\n[ "$1" = --version ] && ${fail ? "exit 1" : "echo 'v9.9.9 (Claude Code)'"}\n${fail ? '[ "$2" = logout ] && { echo nope >&2; exit 1; }\n' : ""}exit 0\n`);
  if (!windows) chmodSync(script, 0o755);
  return { script, ran: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

const HARNESSES = ["claude", "codex", "opencode", "antigravity", "vibe"];

describe("harness pages", () => {
  const harness = (method: string, params: Json) => client.call(method, params);
  const write = (name: string, path: string, value: unknown) => harness("harness.set", { harness: name, path, value });

  test("harness.config describes every harness", async () => {
    for (const name of HARNESSES) {
      const config = await harness("harness.config", { harness: name });
      expect(config).toMatchObject({ harness: name, enabled: true, problem: null, picked: null });
      expect(config.delegation).toMatchObject({ on: true, crossHarness: true });
      expect(config.features.length).toBeGreaterThan(5);
      expect(config.claude !== undefined && config.claude !== null).toBe(name === "claude");
    }
    await refuses(harness("harness.config", { harness: "nope" }), "bad_request", /^Bad parameters:/);
  });

  test("harness.doctor answers every harness as it stands, and a harnesses event carries fresh answers", async () => {
    const mark = client.mark();
    const found = await harness("harness.doctor", {});
    expect(found.map((h: Json) => h.harness)).toEqual(HARNESSES);
    await client.event("the models", (e) => e.type === "harnesses" && e.harnesses.every((h: Json) => h.models.length === 2), mark);
  });

  test("harness.models lists what the adapter offers, and a ticked model it no longer has", async () => {
    await eventually("the catalog", async () => (await harness("harness.models", { harness: "claude" })).length === 2);
    expect(await harness("harness.models", { harness: "claude" })).toEqual([
      { id: "fake-default", name: "Fake Default", picked: true, offered: true },
      { id: "fake-fast", name: "Fake Fast", picked: true, offered: true },
    ]);
    expect(await harness("harness.setModels", { harness: "claude", picked: ["fake-fast", "retired"] })).toBeNull();
    expect(await harness("harness.models", { harness: "claude" })).toEqual([
      { id: "fake-default", name: "Fake Default", picked: false, offered: true },
      { id: "fake-fast", name: "Fake Fast", picked: true, offered: true },
      { id: "retired", name: "retired", picked: true, offered: false },
    ]);
    expect((await harness("harness.config", { harness: "claude" })).picked).toEqual(["fake-fast", "retired"]);
    await harness("harness.setModels", { harness: "claude", picked: [] });
    expect((await harness("harness.config", { harness: "claude" })).picked).toBeNull();
    await refuses(harness("harness.setModels", { harness: "claude" }), "bad_request", /^Bad parameters: missing field `picked`/);
  });

  test("harness.set writes its page's own settings", async () => {
    await write("claude", "chrome_default", true);
    await write("claude", "claude_subagents.cross_harness", false);
    expect((await get()).claude_subagents).toMatchObject({ on: false, cross_harness: false });
    await write("claude", "claude_subagents.cross_harness", true);
    expect((await get()).claude_subagents).toMatchObject({ on: true, cross_harness: true });
    await write("claude", "claude_subagents.on", false);
    await write("claude", "claude_subagents.edits", false);
    expect((await get()).claude_subagents).toEqual({ on: false, cross_harness: false, edits: false });
    await write("codex", "custom_subagents.codex", false);
    await write("codex", "custom_subagents.codex_models", ["m"]);
    expect((await get()).custom_subagents).toMatchObject({ codex: false, codex_cross_harness: false, codex_models: ["m"] });
    await write("claude", "chrome_default", false);
    await write("claude", "claude_subagents", { on: true, cross_harness: true, edits: true });
    await write("codex", "custom_subagents.codex", true);
  });

  test("harness.set refuses the last harness, another harness's path, a bad executable and a bad skill name", async () => {
    await refuses(write("claude", "enabled_harnesses", []), "bad_request", "At least one harness stays on: m4code needs somewhere to start a session.");
    for (const [name, path] of [["codex", "claude_path"], ["codex", "chrome_default"], ["vibe", "limits"], ["codex", "claude_models"]]) {
      await refuses(write(name, path, null), "bad_request", /Claude/);
    }
    await refuses(write("claude", "custom_subagents.codex", true), "bad_request", "Codex's subagent settings belong to its own page, not this one.");
    await refuses(write("codex", "custom_subagents", {}), "bad_request", "Codex's subagent settings belong to its own page, not this one.");
    await refuses(write("codex", "custom_subagents.codex_colour", 1), "bad_request", /is not a setting this page writes\.$/);
    await refuses(write("claude", "custom_subagents.nobody", true), "bad_request", "nobody is not one of m4code's subagents.");
    await refuses(write("claude", "shell", "x"), "bad_request", "shell is not a setting this page writes.");
    await refuses(write("claude", "claude_path", join(host.work, "no-such-claude")), "bad_request", /no-such-claude/);
    await refuses(write("claude", "limits", "not a skill!"), "bad_request", /skill/i);
  });

  test("a configured claude is the one config, sign-out and the update check run", async () => {
    const claude = fakeClaude(host.folders.root);
    await write("claude", "claude_path", claude.script);
    const config = await harness("harness.config", { harness: "claude" });
    expect(config.claude).toMatchObject({ executable: claude.script, found: claude.script });
    expect(await harness("harness.signOut", { harness: "claude" })).toBeNull();
    expect(claude.ran()).toContain("auth logout");
    // The registry cannot be reached, so only what the CLI says is known; a configured path has no installer command.
    expect(await harness("harness.checkUpdate", { harness: "claude" })).toEqual({ current: "9.9.9", latest: null, selfUpdates: false, command: null });
    await refuses(harness("harness.install", { harness: "claude" }), "conflict", "Use the original installer to update Claude Code or check its configured path.");
  });

  test("harness.signIn runs the CLI in a terminal of the caller's", async () => {
    const claude = fakeClaude(host.folders.root);
    await write("claude", "claude_path", claude.script);
    const mark = client.mark();
    const started = await harness("harness.signIn", { harness: "claude", switchAccount: true, cols: 80, rows: 24 });
    expect(started).toEqual({ terminalId: expect.any(String), command: "claude auth login" });
    await client.event("its output or exit", (e) => (e.type === "terminal" || e.type === "terminalExit") && e.id === started.terminalId, mark);
    // ConPTY waits for the cursor position before it runs anything.
    if (windows) await client.call("terminal.input", { id: started.terminalId, data: "\u001b[1;1R" }).catch(() => undefined);
    const exit = await client.event("the exit", (e) => e.type === "terminalExit" && e.id === started.terminalId, mark);
    // Until the host has looked at its harnesses again, the sign-in still holds the CLI against the next action.
    await client.event("the harnesses again", (e) => e.type === "harnesses", client.events.indexOf(exit));
    expect(claude.ran()).toContain("auth logout");
    expect(claude.ran()).toContain("auth login");
  });

  test("a CLI that fails says why", async () => {
    const claude = fakeClaude(host.folders.root, true);
    await write("claude", "claude_path", claude.script);
    await refuses(harness("harness.signOut", { harness: "claude" }), "failed", /^Could not sign out of Claude Code\. nope/);
    await refuses(harness("harness.checkUpdate", { harness: "claude" }), "failed", "Could not read the installed version.");
    await write("claude", "claude_path", null);
  });

  // Only bad names here: on a developer's machine the host can find the real CLIs, and these calls would run them.
  test("the calls that run a CLI refuse bad names", async () => {
    for (const method of ["harness.checkUpdate", "harness.signIn", "harness.signOut", "harness.install", "harness.models"]) {
      await refuses(client.call(method, { harness: "nope" }), "bad_request", /^Bad parameters:/);
    }
  });
});

describe("platform", () => {
  test("platform.editors lists VS Code and Zed", async () => {
    const editors = await client.call("platform.editors");
    expect(editors.map((e: Json) => [e.id, e.label])).toEqual([["vscode", "VS Code"], ["zed", "Zed"]]);
    expect(editors.every((e: Json) => typeof e.available === "boolean" && typeof e.preferred === "boolean")).toBe(true);
  });

  test("platform.reveal and openEditor refuse what is no folder, or outside the host", async () => {
    const gone = join(host.work, "gone");
    const outside = outsideDir();
    for (const method of ["platform.reveal", "platform.openEditor"]) {
      await refuses(client.call(method, { path: gone }), "not_found", `${gone} is not a folder on this machine.`);
      await refuses(client.call(method, { path: outside }), "forbidden", "That folder is outside the folders m4code may read.");
      await refuses(client.call(method, {}), "bad_request", /^Bad parameters:/);
    }
  });

  test("platform.openEditor knows only its two editors", async () => {
    await client.call("projects.add", { path: host.work });
    await refuses(client.call("platform.openEditor", { path: host.work, editor: "emacs" }), "bad_request", "There is no editor called emacs.");
  });

  test("platform.checks reports the tools (not in CONTRACT.md)", async () => {
    const fresh = await Host.start();
    const checks = await (await fresh.connect()).call("platform.checks");
    expect(checks.tools.map((t: Json) => t.id)).toEqual(["git", "node", "gh"]);
    expect(checks.tools[0]).toMatchObject({ installed: true, version: expect.stringMatching(/^git version/) });
    expect(checks.tools[1]).toMatchObject({ installed: true, version: expect.stringMatching(/^v\d/) });
    expect(typeof checks.tailscale.installed).toBe("boolean");
    expect(checks.editors).toHaveLength(2);
  });

  test("platform.enableTailscaleHttps needs remote access on (not in CONTRACT.md)", async () => {
    await refuses(client.call("platform.enableTailscaleHttps"), "failed", "Turn on Remote access in Settings > Devices and restart m4code first.");
  });
});

/** A usage window on record, as a harness's reader would leave it. */
function window(target: Host, harness: string, id: string, used: number, resetsIn: number, minutes: number) {
  const now = Date.now();
  target.db((db) => db.prepare("INSERT OR REPLACE INTO usage_windows VALUES (?, ?, ?, ?, ?, ?, ?)").run(harness, id, id, used, now + resetsIn, minutes, now));
}

describe("usage.windows", () => {
  test("nothing on record, nothing answered", async () => {
    const fresh = await Host.start();
    expect(await (await fresh.connect()).call("usage.windows")).toEqual([]);
  });

  test("the stored readings in harness order, each with its pace, also in the welcome", async () => {
    const fresh = await Host.start();
    const c = await fresh.connect();
    await c.call("settings.set", { path: "enabled_harnesses", value: ["opencode"] });
    window(fresh, "codex", "five_hour", 90, 4 * 3_600_000, 300);
    window(fresh, "claude", "seven_day", 10, 7 * 86_400_000 / 2, 7 * 24 * 60);
    window(fresh, "claude", "five_hour", 50, 9_000_000, 300);
    window(fresh, "opencode", "five_hour", 50, -1000, 300);
    const windows = await c.call("usage.windows", { force: true });
    expect(windows.map((w: Json) => [w.harness, w.id, w.usedPct, w.windowDurationMins])).toEqual([
      ["claude", "five_hour", 50, 300], ["claude", "seven_day", 10, 10080], ["codex", "five_hour", 90, 300], ["opencode", "five_hour", 50, 300],
    ]);
    expect(windows.map((w: Json) => w.pace.kind ?? w.pace)).toEqual(["onPace", "behind", "ahead", "unknown"]);
    expect((await fresh.connect()).welcome.usage).toHaveLength(4);
  });
});

describe("intelligence", () => {
  test("intelligence.advisor sets one session's model, and session reads it", async () => {
    const thread = await client.chat(host.work);
    const read = () => client.call("intelligence.session", { id: thread.id });
    // The Rust host has no completion review, so says nothing of a reviewer.
    const review = HOST === "node" ? { review: null } : {};
    expect(await read()).toEqual({ advisor: null, ...review });
    expect(await client.call("intelligence.advisor", { id: thread.id, model: { harness: "codex", id: "m" } })).toBe(true);
    expect(await read()).toEqual({ advisor: { harness: "codex", id: "m" }, ...review });
    await client.call("intelligence.advisor", { id: thread.id, model: null });
    expect(await read()).toEqual({ advisor: null, ...review });
  });

  test("malformed requests are refused", async () => {
    for (const params of [{}, { id: 1 }]) {
      await refuses(client.call("intelligence.session", params), "bad_request", "Malformed intelligence request.");
    }
    await refuses(client.call("intelligence.advisor", { id: "x", model: { harness: "nope" } }), "bad_request", "Malformed intelligence request.");
  });

  test("intelligence.nudge is null without a reason, and names another agent when this one is nearly spent", async () => {
    const fresh = await Host.start();
    const c = await fresh.connect();
    const nudge = (params: Json) => c.call("intelligence.nudge", params);
    expect(await nudge({ harness: "claude" })).toBeNull();
    expect(await nudge({})).toBeNull();
    await eventually("models", async () => (await c.call("harness.models", { harness: "codex" })).length > 0);
    window(fresh, "claude", "five_hour", 95, 3_600_000, 300);
    window(fresh, "codex", "five_hour", 10, 3_600_000, 300);
    const found = await nudge({ harness: "claude" });
    expect(found).toMatchObject({ kind: "limit", harness: "codex", model: "fake-default" });
    expect(found.text).toMatch(/^Claude Code has 5% of its five_hour limit left \(resets in .+\)\. Codex has 90% of its five_hour limit left\.$/);
    await c.call("settings.set", { path: "client.intelligence.suggestions", value: false });
    expect(await nudge({ harness: "claude" })).toBeNull();
  });
});

const b64 = (bytes: Buffer) => bytes.toString("base64url");
function subscription(endpoint = "https://push.example.test/send/abc") {
  const keys = () => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return ecdh;
  };
  const [browser, vapid] = [keys(), keys()];
  const scalar = vapid.getPrivateKey();
  return {
    endpoint,
    p256dh: b64(browser.getPublicKey()),
    auth: b64(randomBytes(16)),
    vapidPrivate: b64(Buffer.concat([Buffer.alloc(32 - scalar.length), scalar])),
    vapidPublic: b64(vapid.getPublicKey()),
  };
}

describe("push", () => {
  async function phone() {
    const fresh = await Host.start();
    const device = await fresh.pair("phone");
    return { fresh, device, c: await fresh.connect({}, device.token) };
  }
  const rows = (target: Host) => target.db((db) => db.prepare("SELECT count(*) AS n FROM push_subscriptions").get()) as { n: number };

  test("only a paired device subscribes", async () => {
    for (const method of ["push.subscribe", "push.unsubscribe"]) {
      await refuses(client.call(method, subscription()), "unsupported", "Only a paired device subscribes to push notices.");
    }
  });

  test("a subscription is kept, replaced by endpoint, and removed", async () => {
    const { fresh, c } = await phone();
    const one = subscription();
    expect(await c.call("push.subscribe", one)).toBeNull();
    expect(await c.call("push.subscribe", one)).toBeNull();
    expect(rows(fresh).n).toBe(1);
    expect(await c.call("push.unsubscribe", { endpoint: one.endpoint })).toBeNull();
    expect(rows(fresh).n).toBe(0);
  });

  test("what is no push service, or no key, is refused", async () => {
    const { fresh, c } = await phone();
    const refused = (change: Json, message: string) => refuses(c.call("push.subscribe", { ...subscription(), ...change }), "bad_request", message);
    await refused({ endpoint: "http://push.example.test/x" }, "endpoint is not an https URL");
    for (const endpoint of ["https://desk.tail1.ts.net.:8734/x", "https://127.0.0.1?a=.x", "https://a.b@127.0.0.1:8443/x", "https://[::1]/x", "https://a.localhost:8734/x", "https://a:b@push.example.com/x"]) {
      await refused({ endpoint }, "endpoint is not a push service");
    }
    for (const endpoint of ["https://127.0.0.1/x", "https://localhost/x", "https://box.local/x", "https://pc.tail.ts.net/x", "https://u@push.example.test/x"]) {
      await refused({ endpoint }, "endpoint is not a push service");
    }
    await refused({ p256dh: "AA" }, "p256dh is not a 65-byte base64url value");
    await refused({ auth: "AA" }, "auth is not a 16-byte base64url value");
    await refused({ vapidPrivate: "AA" }, "vapidPrivate is not a 32-byte base64url value");
    await refused({ vapidPublic: "AA" }, "vapidPublic is not a 65-byte base64url value");
    await refused({ vapidPublic: subscription().vapidPublic }, "vapidPrivate and vapidPublic are not one P-256 key pair");
    await refused({ p256dh: b64(Buffer.alloc(65, 1)) }, "p256dh is not a P-256 public key");
    expect(rows(fresh).n).toBe(0);
  });

  test("a notice is sent to the push service only while no window is visible", async () => {
    const asked: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (request, socket) => {
      asked.push(request.url!);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      const fresh = await Host.start({ env: { HTTPS_PROXY: url, ALL_PROXY: url } });
      const device = await fresh.pair("pushed");
      const c = await fresh.connect({}, device.token);
      await c.call("push.subscribe", subscription());
      await c.call("host.visibility", { visible: true });
      const thread = await c.chat(fresh.work);
      await c.say(thread.id, "seen");
      expect(asked).toEqual([]);
      await c.call("host.visibility", { visible: false });
      await c.say(thread.id, "unseen");
      await eventually("the delivery", () => asked.includes("push.example.test:443"));
    } finally {
      proxy.close();
    }
  });
});
