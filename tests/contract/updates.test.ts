// `update.*`: centralized app updates driven from one host across a linked pair, with each host's desktop shell played
// by a bootstrap socket that reports state and answers `updateCommand` events.

import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { eventually, Host } from "./lib/host.ts";

let a: Host;
let b: Host;
/** The desktop shell's socket on each host: the bootstrap token, so `device === null`. */
let shellA: Client & { welcome: Json };
let shellB: Client & { welcome: Json };
/** A paired device on each, for the refusals. */
let deviceA: Client;
let aId: string;
let bId: string;

beforeAll(async () => {
  a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
  b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
  shellA = await a.connect();
  shellB = await b.connect();
  aId = shellA.welcome.host.environmentId;
  bId = shellB.welcome.host.environmentId;
  deviceA = await a.socket((await a.pair("phone")).token);
  await deviceA.hello();
});

/** The state a shell reports. */
const state = (over: Partial<Json> = {}): Json => ({
  canUpdate: true,
  version: "1.0.0",
  status: "idle",
  availableVersion: null,
  waitingSessions: 0,
  error: null,
  checkedAt: null,
  ...over,
});

/**
 * Call an update method and answer the `updateCommand` event it raises on `shell` with `reply`, returning the call's
 * result. The command event goes only to the shell's socket, so the shell reads it and reports back with the requestId.
 */
const callAndAnswer = async (
  caller: Client,
  shell: Client,
  method: string,
  params: Json,
  reply: (command: string) => Json,
): Promise<{ result: Json; command: string }> => {
  const mark = shell.mark();
  const pending = caller.call(method, params);
  const event = await shell.event("updateCommand", (e) => e.type === "updateCommand", mark);
  await shell.call("update.report", { state: reply(event.command), replyTo: event.requestId });
  return { result: await pending, command: event.command as string };
};

describe("update.status and update.report", () => {
  test("a fresh host is not updatable", async () => {
    const status = await shellA.call("update.status");
    expect(status).toMatchObject({ canUpdate: false, status: "idle" });
  });

  test("update.report is refused for a paired device", async () => {
    await refuses(
      deviceA.call("update.report", { state: state() }),
      "forbidden",
      "Only the local desktop shell may report update state.",
    );
  });

  test("the shell reports state and it reaches update.status and the welcome", async () => {
    await shellA.call("update.report", { state: state({ status: "ready", availableVersion: "1.1.0" }) });
    expect(await shellA.call("update.status")).toMatchObject({ canUpdate: true, status: "ready", availableVersion: "1.1.0" });
    const fresh = await a.connect();
    expect(fresh.welcome.update).toMatchObject({ canUpdate: true, status: "ready" });
    await fresh.close();
  });
});

describe("update.check, update.install, update.cancel on the local host", () => {
  test("check publishes updateCommand to the shell and resolves with its reply", async () => {
    const { result, command } = await callAndAnswer(shellA, shellA, "update.check", {}, () =>
      state({ status: "ready", availableVersion: "1.1.0", checkedAt: Date.now() }),
    );
    expect(command).toBe("check");
    expect(result).toMatchObject({ status: "ready", availableVersion: "1.1.0" });
  });

  test("install and cancel go through the same round trip", async () => {
    const install = await callAndAnswer(shellA, shellA, "update.install", {}, () =>
      state({ status: "installing", availableVersion: "1.1.0" }),
    );
    expect(install.command).toBe("install");
    expect(install.result.status).toBe("installing");
    const cancel = await callAndAnswer(shellA, shellA, "update.cancel", {}, () => state({ status: "idle" }));
    expect(cancel.command).toBe("cancel");
    expect(cancel.result.status).toBe("idle");
  });

  test("a host with no shell refuses commands", async () => {
    // Host B has not had a shell report yet.
    await refuses(shellB.call("update.check"), "unsupported", "This host cannot update itself: it is neither a packaged desktop app with its shell attached nor a Linux server running under systemd.");
  });
});

describe("linked hosts: sync and remote commands", () => {
  beforeAll(async () => {
    // B's shell reports too, so both hosts are updatable.
    await shellB.call("update.report", { state: state() });
    const { code } = await shellA.call("devices.pair");
    await shellB.call("peers.link", { address: a.http, code });
    // Let the sync carry each host's update state to the other.
    await eventually("B to see A's update state", async () => {
      await shellB.call("peers.sync");
      const peers = await shellB.call("peers.list");
      return peers[0]?.update?.canUpdate === true;
    });
    await eventually("A to see B's update state", async () => {
      await shellA.call("peers.sync");
      const peers = await shellA.call("peers.list");
      return peers[0]?.update?.canUpdate === true;
    });
  });

  test("peer sync carries UpdateState in both directions", async () => {
    const fromB = await shellA.call("peers.list");
    expect(fromB[0]).toMatchObject({ hostId: bId, linked: true, update: { canUpdate: true } });
    const fromA = await shellB.call("peers.list");
    expect(fromA[0]).toMatchObject({ hostId: aId, linked: true, update: { canUpdate: true } });
  });

  test("update.check with a hostId runs on the peer via /peer-update", async () => {
    const { result, command } = await callAndAnswer(shellA, shellB, "update.check", { hostId: bId }, () =>
      state({ status: "ready", availableVersion: "1.2.0", checkedAt: Date.now() }),
    );
    expect(command).toBe("check");
    expect(result).toMatchObject({ status: "ready", availableVersion: "1.2.0" });
    // A's peer book recorded B's new state.
    await eventually("A to record B's update state", async () => {
      const peers = await shellA.call("peers.list");
      return peers[0]?.update?.availableVersion === "1.2.0";
    });
  });

  test("update.install and update.cancel reach the peer", async () => {
    const install = await callAndAnswer(shellA, shellB, "update.install", { hostId: bId }, () =>
      state({ status: "installing", availableVersion: "1.2.0" }),
    );
    expect(install.command).toBe("install");
    expect(install.result.status).toBe("installing");
    const cancel = await callAndAnswer(shellA, shellB, "update.cancel", { hostId: bId }, () => state({ status: "idle" }));
    expect(cancel.command).toBe("cancel");
    expect(cancel.result.status).toBe("idle");
  });

  test("update.check on an unknown host is refused", async () => {
    await refuses(shellA.call("update.check", { hostId: "nobody" }), "not_found", "No such peer host.");
  });

  test("update.checkAll checks the local host and reachable peers in parallel", async () => {
    // Both shells answer their own commands; the calls go out concurrently.
    const markA = shellA.mark();
    const markB = shellB.mark();
    const pending = shellA.call("update.checkAll");
    const [eventA, eventB] = await Promise.all([
      shellA.event("updateCommand", (e) => e.type === "updateCommand", markA),
      shellB.event("updateCommand", (e) => e.type === "updateCommand", markB),
    ]);
    await Promise.all([
      shellA.call("update.report", { state: state({ status: "ready", availableVersion: "1.1.0" }), replyTo: eventA.requestId }),
      shellB.call("update.report", { state: state({ status: "ready", availableVersion: "1.2.0" }), replyTo: eventB.requestId }),
    ]);
    const results = await pending;
    expect(results[aId]).toMatchObject({ ok: true, state: { status: "ready" } });
    expect(results[bId]).toMatchObject({ ok: true, state: { status: "ready" } });
  });

  test("update.installAll dispatches to linked peers BEFORE the local host", async () => {
    // Both shells are ready with an update available.
    await shellA.call("update.report", { state: state({ status: "ready", availableVersion: "1.1.0" }) });
    await shellB.call("update.report", { state: state({ status: "ready", availableVersion: "1.2.0" }) });
    await eventually("A to see B ready", async () => {
      await shellA.call("peers.sync");
      const peers = await shellA.call("peers.list");
      return peers[0]?.update?.status === "ready" && peers[0]?.update?.availableVersion === "1.2.0";
    });

    const order: string[] = [];
    const markA = shellA.mark();
    const markB = shellB.mark();
    const pending = shellA.call("update.installAll");

    // The peer's command must arrive first; answer it, then expect the local one.
    const eventB = await shellB.event("updateCommand", (e) => e.type === "updateCommand", markB);
    // Prove the local host has NOT been sent its command yet: the peer must be answered first.
    // Flush any pending microtasks so an early local dispatch would have been delivered by now.
    await new Promise((resolve) => setImmediate(resolve));
    const localBeforePeerReply = shellA.events.slice(markA).filter((e) => e.type === "updateCommand");
    expect(localBeforePeerReply).toHaveLength(0);
    order.push("peer");
    await shellB.call("update.report", { state: state({ status: "installing", availableVersion: "1.2.0" }), replyTo: eventB.requestId });

    const eventA = await shellA.event("updateCommand", (e) => e.type === "updateCommand", markA);
    order.push("local");
    await shellA.call("update.report", { state: state({ status: "installing", availableVersion: "1.1.0" }), replyTo: eventA.requestId });

    const results = await pending;
    expect(results[bId]).toMatchObject({ ok: true, state: { status: "installing" } });
    expect(results[aId]).toMatchObject({ ok: true, state: { status: "installing" } });
    expect(order).toEqual(["peer", "local"]);
  });

  test("update.installAll skips hosts that are not ready", async () => {
    // Neither shell has an availableVersion: nothing is dispatched.
    await shellA.call("update.report", { state: state({ status: "idle", availableVersion: null }) });
    await shellB.call("update.report", { state: state({ status: "idle", availableVersion: null }) });
    await eventually("A to see B idle", async () => {
      await shellA.call("peers.sync");
      const peers = await shellA.call("peers.list");
      return peers[0]?.update?.status === "idle";
    });
    const results = await shellA.call("update.installAll");
    expect(results).toEqual({});
  });
});

const windows = process.platform === "win32";

/** A `claude` of our own that answers `--version`, configured by path so no real CLI is ever run or installed. */
function fakeClaude(into: string): string {
  const script = join(into, windows ? "claude.cmd" : "claude");
  writeFileSync(
    script,
    windows
      ? `@echo off\r\nif "%1"=="--version" echo v9.9.9 (Claude Code)\r\nexit /b 0\r\n`
      : `#!/bin/sh\n[ "$1" = --version ] && echo 'v9.9.9 (Claude Code)'\nexit 0\n`,
  );
  if (!windows) chmodSync(script, 0o755);
  return script;
}

const harnessEntry = (state: Json, harness = "claude") => (state.harnesses ?? []).find((h: Json) => h.harness === harness);

describe("coding-agent updates on the local host", () => {
  test("update.check with a harness checks that CLI and reports its state", async () => {
    const script = fakeClaude(a.folders.root);
    await shellA.call("harness.set", { harness: "claude", path: "claude_path", value: script });
    const checked = await shellA.call("update.check", { harness: "claude" });
    // A configured path has no installer command, and the registry is unreachable, so only the CLI's own version is known.
    expect(harnessEntry(checked)).toMatchObject({
      harness: "claude",
      name: "Claude Code",
      current: "9.9.9",
      latest: null,
      canUpdate: false,
      selfUpdates: false,
      status: "idle",
      waitingSessions: 0,
      error: null,
    });
    expect(typeof harnessEntry(checked).checkedAt).toBe("number");
    expect(typeof harnessEntry(checked).updatedAt).toBe("number");
    // update.status and a fresh hello carry the same state.
    expect(harnessEntry(await shellA.call("update.status"))).toMatchObject({ harness: "claude", current: "9.9.9" });
    const fresh = await a.connect();
    expect(harnessEntry(fresh.welcome.update)).toMatchObject({ harness: "claude", current: "9.9.9" });
    await fresh.close();
    await shellA.call("harness.set", { harness: "claude", path: "claude_path", value: null });
  });

  test("a shell report preserves the host-managed harness states", async () => {
    const script = fakeClaude(a.folders.root);
    await shellA.call("harness.set", { harness: "claude", path: "claude_path", value: script });
    await shellA.call("update.check", { harness: "claude" });
    // The shell reports app fields only, as it does; the harness state survives its reports.
    await shellA.call("update.report", { state: state({ status: "ready", availableVersion: "1.1.0" }) });
    const status = await shellA.call("update.status");
    expect(status).toMatchObject({ status: "ready", availableVersion: "1.1.0" });
    expect(harnessEntry(status)).toMatchObject({ harness: "claude", current: "9.9.9" });
    // Back to the app-only state the file started with.
    await shellA.call("harness.set", { harness: "claude", path: "claude_path", value: null });
    await shellA.call("update.report", { state: state() });
  });

  test("update.install with a harness refuses a configured-path CLI with the installer's own words", async () => {
    const script = fakeClaude(a.folders.root);
    await shellA.call("harness.set", { harness: "claude", path: "claude_path", value: script });
    await refuses(
      shellA.call("update.install", { harness: "claude" }),
      "conflict",
      "Use the original installer to update Claude Code or check its configured path.",
    );
    await shellA.call("harness.set", { harness: "claude", path: "claude_path", value: null });
  });

  test("update.cancel with a harness leaves a harness that is not waiting alone", async () => {
    const cancelled = await shellA.call("update.cancel", { harness: "codex" });
    expect((cancelled.harnesses ?? []).some((h: Json) => h.harness === "codex")).toBe(false);
  });
});

describe("peer-relayed coding-agent updates", () => {
  test("update.check with a hostId and harness runs on the peer and syncs back", async () => {
    const script = fakeClaude(b.folders.root);
    await shellB.call("harness.set", { harness: "claude", path: "claude_path", value: script });
    const checked = await shellA.call("update.check", { hostId: bId, harness: "claude" });
    expect(harnessEntry(checked)).toMatchObject({ harness: "claude", current: "9.9.9", status: "idle" });
    // A recorded B's answered state, harnesses included.
    await eventually("A to record B's harness state", async () => {
      const peers = await shellA.call("peers.list");
      return peers[0]?.update?.harnesses?.some((h: Json) => h.harness === "claude" && h.current === "9.9.9");
    });
    await shellB.call("harness.set", { harness: "claude", path: "claude_path", value: null });
  });

  test("update.install with a hostId and harness relays the peer's refusal", async () => {
    const script = fakeClaude(b.folders.root);
    await shellB.call("harness.set", { harness: "claude", path: "claude_path", value: script });
    await refuses(
      shellA.call("update.install", { hostId: bId, harness: "claude" }),
      "failed",
      "Use the original installer to update Claude Code or check its configured path.",
    );
    await shellB.call("harness.set", { harness: "claude", path: "claude_path", value: null });
  });
});

describe("a headless host's coding-agent updates", () => {
  let c: Host;
  let client: Client & { welcome: Json };
  let cId: string;

  beforeAll(async () => {
    // No desktop shell ever reports on this host, so its app canUpdate stays false.
    c = await Host.start({ env: { M4CODE_HOST_NAME: "gamma" } });
    client = await c.connect();
    cId = client.welcome.host.environmentId;
    const script = fakeClaude(c.folders.root);
    await client.call("harness.set", { harness: "claude", path: "claude_path", value: script });
  });

  test("update.check with target harnesses checks coding agents without a shell", async () => {
    const checked = await client.call("update.check", { target: "harnesses" });
    expect(checked.canUpdate).toBe(false);
    expect(harnessEntry(checked)).toMatchObject({ current: "9.9.9", latest: null, canUpdate: false, status: "idle" });
  });

  test("update.check with target all skips the app and still checks the harnesses", async () => {
    const checked = await client.call("update.check", { target: "all" });
    expect(checked.canUpdate).toBe(false);
    expect(harnessEntry(checked)).toMatchObject({ current: "9.9.9" });
  });

  test("the default app target still refuses on a host with no shell", async () => {
    await refuses(
      client.call("update.check", {}),
      "unsupported",
      "This host cannot update itself: it is neither a packaged desktop app with its shell attached nor a Linux server running under systemd.",
    );
  });

  test("update.checkAll with target harnesses includes the headless host", async () => {
    const results = await client.call("update.checkAll", { target: "harnesses" });
    expect(results[cId]).toMatchObject({ ok: true, state: { canUpdate: false } });
    expect(harnessEntry(results[cId].state)).toMatchObject({ current: "9.9.9" });
  });

  test("update.install with a harness fails fast on a headless host", async () => {
    await refuses(
      client.call("update.install", { harness: "claude" }),
      "conflict",
      "Use the original installer to update Claude Code or check its configured path.",
    );
  });
});
