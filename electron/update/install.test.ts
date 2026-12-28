import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { UpdateState } from "@/protocol/UpdateState";

import type { HostState } from "../host-link.ts";
import { type Identity } from "../identity.ts";
import { testKey } from "../../host/update/test-sign.ts";
import { canUpdateFeed } from "./config.ts";
import { bundleOf, keepPrevious, privilegedCommand, replaceBundle } from "./install-mac.ts";
import { ShellUpdater, Updater, type UpdaterNeeds } from "./updater.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function apps() {
  const root = mkdtempSync(join(tmpdir(), "m4code-bundles-"));
  folders.push(root);
  const app = (name: string, mark: string) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "mark"), mark);
    return join(root, name);
  };
  const mark = (path: string) => readFileSync(join(path, "mark"), "utf8");
  return { root, app, mark };
}

describe("the Mac swap", () => {
  it("moves the new app in and keeps the old one until then", async () => {
    const { root, app, mark } = apps();
    const [target, staged] = [app("m4code.app", "old"), app("new.app", "new")];
    await replaceBundle(target, staged, join(root, "previous.app"));
    expect(mark(target)).toBe("new");
    expect(mark(join(root, "previous.app"))).toBe("old");
  });

  it("puts the old app back when the new one cannot be moved in", async () => {
    const { root, app, mark } = apps();
    const target = app("m4code.app", "old");
    await expect(replaceBundle(target, join(root, "missing.app"), join(root, "previous.app"))).rejects.toThrow("ENOENT");
    expect(mark(target)).toBe("old");
  });

  it("keeps a previous app that did not get back, never over something else", async () => {
    const { root, app, mark } = apps();
    const target = join(root, "m4code.app");
    const home = join(root, "home");
    mkdirSync(home);
    const backup = app("previous.app", "old");
    const kept = await keepPrevious(target, backup, home);
    expect(kept).toBe(join(root, "m4code (previous version).app"));
    expect(mark(kept!)).toBe("old");

    const second = app("second.app", "older");
    expect(await keepPrevious(target, second, home)).toBe(join(home, "m4code (previous version).app"));
    const third = app("third.app", "oldest");
    expect(await keepPrevious(target, third, home)).toBe(third);

    await rename(third, target);
    expect(await keepPrevious(target, app("fourth.app", "x"), home)).toBeNull();
  });

  it("quotes paths for the administrator's shell", () => {
    const command = privilegedCommand("/Applications/it's.app", "/tmp/new.app", "/tmp/old.app");
    expect(command).toContain(`mv -f '/Applications/it'\\''s.app' '/tmp/old.app'`);
    expect(command).toContain(`'/tmp/new.app' '/Applications/it'\\''s.app' 2>/dev/null`);
  });

  it("replaces only an app bundle that stays where it is", () => {
    expect(bundleOf("/Applications/m4code.app/Contents/MacOS/m4code")).toBe("/Applications/m4code.app");
    expect(() => bundleOf("/usr/local/bin/electron")).toThrow("app bundle");
    expect(() => bundleOf("/private/var/x/AppTranslocation/1/d/m4code.app/Contents/MacOS/m4code")).toThrow("Applications");
  });
});

describe("Updater", () => {
  const key = testKey();
  const file = Buffer.from("MZ installer");
  const feed = { version: "2.0.0", platforms: { w: { url: "https://x/a", signature: key.sign(file, "2.0.0") } } };

  function updater(over: Partial<UpdaterNeeds> = {}) {
    const steps: string[] = [];
    const fetched: string[] = [];
    const needs: UpdaterNeeds = {
      source: () => ({
        endpoint: "https://x/latest.json",
        publicKey: key.publicKey,
        current: "1.0.0",
        targets: ["w"],
        fetch: async (url) => {
          fetched.push(url as string);
          return new Response((url as string).endsWith(".json") ? JSON.stringify(feed) : file);
        },
      }),
      stopForUpdate: async () => {
        steps.push("stop");
        return async () => void steps.push("start");
      },
      install: async () => void steps.push("install"),
      restart: () => void steps.push("restart"),
      ...over,
    };
    return { updater: new Updater(needs), steps, fetched };
  }

  it("downloads once, then installs with the host stopped", async () => {
    const { updater: it, steps, fetched } = updater();
    await expect(it.install()).rejects.toThrow("Check for updates again");
    expect(await Promise.all([it.check(), it.check()])).toEqual(["2.0.0", "2.0.0"]);
    expect(await it.check()).toBe("2.0.0");
    // Rechecks the feed on a later check, but downloads the same version's binary only once.
    expect(fetched).toEqual(["https://x/latest.json", "https://x/a", "https://x/latest.json"]);
    await it.install();
    expect(steps).toEqual(["stop", "install", "restart"]);
  });

  it("starts the host again when the install fails, and keeps the download", async () => {
    const install = vi.fn(async () => {
      throw new Error("no room");
    });
    const { updater: it, steps } = updater({ install });
    await it.check();
    await expect(it.install()).rejects.toThrow("no room");
    expect(steps).toEqual(["stop", "start"]);
    await expect(it.install()).rejects.toThrow("no room");
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("installs nothing while sessions run", async () => {
    const { updater: it, steps } = updater({
      stopForUpdate: async () => {
        throw new Error("Stop the active sessions first.");
      },
    });
    await it.check();
    await expect(it.install()).rejects.toThrow("active sessions");
    expect(steps).toEqual([]);
  });
});

const releaseIdentity: Identity = { flavor: "release", name: "m4code", appId: "rocks.m4.code", scheme: "m4code" };
const spikeIdentity: Identity = { flavor: "spike", name: "m4code Spike", appId: "rocks.m4.code.spike", scheme: "m4code-spike" };
const devIdentity: Identity = { flavor: "dev", name: "m4code Dev", appId: "rocks.m4.code.dev", scheme: "m4code-dev" };

describe("canUpdateFeed", () => {
  it("allows a packaged release and a packaged spike with its test feed, refuses the rest", () => {
    expect(canUpdateFeed(releaseIdentity, true, undefined, undefined, "darwin", "arm64")).toBe(true);
    expect(canUpdateFeed(releaseIdentity, true, undefined, undefined, "win32", "x64")).toBe(true);
    expect(canUpdateFeed(releaseIdentity, false, undefined, undefined, "darwin", "arm64")).toBe(false);
    expect(canUpdateFeed(spikeIdentity, true, "https://x/latest.json", "key", "darwin", "arm64")).toBe(true);
    expect(canUpdateFeed(spikeIdentity, true, undefined, undefined, "darwin", "arm64")).toBe(false);
    expect(canUpdateFeed(spikeIdentity, false, "https://x/latest.json", "key", "darwin", "arm64")).toBe(false);
    expect(canUpdateFeed(devIdentity, true, undefined, undefined, "darwin", "arm64")).toBe(false);
    expect(canUpdateFeed(devIdentity, false, undefined, undefined, "darwin", "arm64")).toBe(false);
  });

  it("refuses platforms with no installer targets", () => {
    expect(canUpdateFeed(releaseIdentity, true, undefined, undefined, "linux", "x64")).toBe(false);
    expect(canUpdateFeed(releaseIdentity, true, undefined, undefined, "freebsd", "x64")).toBe(false);
    expect(canUpdateFeed(spikeIdentity, true, "https://x/latest.json", "key", "linux", "x64")).toBe(false);
  });
});

describe("ShellUpdater", () => {
  const version = "1.0.0";

  function makeShell(over: {
    canUpdate?: boolean;
    check?: () => Promise<string | null>;
    install?: () => Promise<void>;
    now?: () => number;
  } = {}) {
    const events: UpdateState[] = [];
    const updater = {
      check: over.check ?? (async () => "2.0.0"),
      install: over.install ?? (async () => undefined),
    };
    const shell = new ShellUpdater({
      updater,
      version,
      canUpdate: over.canUpdate ?? true,
      now: over.now ?? (() => 1_000),
    });
    shell.onChange((state) => events.push({ ...state }));
    return { shell, events, updater };
  }

  const hostState = (over: Partial<HostState> = {}): HostState => ({
    working: [],
    closeToTray: true,
    autoResumeOnStartup: false,
    ...over,
  });

  it("starts idle with no update available", () => {
    const { shell } = makeShell();
    expect(shell.current()).toEqual({
      canUpdate: true,
      version,
      status: "idle",
      availableVersion: null,
      waitingSessions: 0,
      error: null,
      checkedAt: null,
    });
  });

  it("refuses to check or install when the build cannot update", async () => {
    const { shell } = makeShell({ canUpdate: false });
    expect(() => shell.check()).toThrow("Check for updates from an installed desktop build.");
    await expect(shell.install()).rejects.toThrow("Install updates from an installed desktop build.");
  });

  it("checks and reports a ready update", async () => {
    const { shell, events } = makeShell({ check: async () => "2.0.0" });
    const state = await shell.check();
    expect(state.status).toBe("ready");
    expect(state.availableVersion).toBe("2.0.0");
    expect(state.checkedAt).toBe(1_000);
    expect(events.map((e) => e.status)).toEqual(["checking", "ready"]);
  });

  it("checks and reports no update when the feed has nothing newer", async () => {
    const { shell } = makeShell({ check: async () => null });
    const state = await shell.check();
    expect(state.status).toBe("idle");
    expect(state.availableVersion).toBeNull();
  });

  it("reports a check failure and keeps any available version", async () => {
    const mixed = new ShellUpdater({
      updater: {
        check: vi
          .fn()
          .mockResolvedValueOnce("2.0.0")
          .mockRejectedValueOnce(new Error("offline")),
        install: async () => undefined,
      },
      version,
      canUpdate: true,
      now: () => 1_000,
    });
    await mixed.check();
    const state = await mixed.check();
    expect(state.status).toBe("error");
    expect(state.error).toBe("offline");
    expect(state.availableVersion).toBe("2.0.0");
  });

  it("deduplicates concurrent checks", async () => {
    let resolve: (value: string | null) => void;
    const gate = new Promise<string | null>((r) => (resolve = r));
    const check = vi.fn(() => gate);
    const { shell } = makeShell({ check });
    const first = shell.check();
    const second = shell.check();
    resolve!("2.0.0");
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not clobber an installing or waiting state on check", async () => {
    const { shell } = makeShell();
    await shell.check();
    shell.onHostState(hostState({ working: ["T a"] }));
    const waiting = await shell.install();
    expect(waiting.status).toBe("waitingForIdle");
    const duringWait = await shell.check();
    expect(duringWait.status).toBe("waitingForIdle");
  });

  it("installs right away when autoResumeOnStartup is on, even with working sessions", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: ["T a"], autoResumeOnStartup: true }));
    const state = await shell.install();
    expect(state.status).toBe("installing");
    await shell.whenSettled();
    expect(installed).toEqual(["yes"]);
  });

  it("installs right away when no sessions are working", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    const state = await shell.install();
    expect(state.status).toBe("installing");
    await shell.whenSettled();
    expect(installed).toEqual(["yes"]);
  });

  it("defers to waitingForIdle when sessions are working and autoResumeOnStartup is off", async () => {
    const { shell, events } = makeShell();
    await shell.check();
    shell.onHostState(hostState({ working: ["T a", "T b"] }));
    const state = await shell.install();
    expect(state.status).toBe("waitingForIdle");
    expect(state.waitingSessions).toBe(2);
    expect(events.at(-1)?.status).toBe("waitingForIdle");
  });

  it("updates waitingSessions as the working count changes", async () => {
    const { shell } = makeShell();
    await shell.check();
    shell.onHostState(hostState({ working: ["T a", "T b"] }));
    await shell.install();
    expect(shell.current().waitingSessions).toBe(2);
    shell.onHostState(hostState({ working: ["T a"] }));
    expect(shell.current().waitingSessions).toBe(1);
    expect(shell.current().status).toBe("waitingForIdle");
  });

  it("auto-installs when working drops to zero while waiting", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: ["T a"] }));
    await shell.install();
    expect(shell.current().status).toBe("waitingForIdle");
    shell.onHostState(hostState({ working: [] }));
    expect(shell.current().status).toBe("installing");
    await shell.whenSettled();
    expect(installed).toEqual(["yes"]);
  });

  it("auto-installs when autoResumeOnStartup toggles on while waiting", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: ["T a"] }));
    await shell.install();
    expect(shell.current().status).toBe("waitingForIdle");
    shell.onHostState(hostState({ working: ["T a"], autoResumeOnStartup: true }));
    expect(shell.current().status).toBe("installing");
    await shell.whenSettled();
    expect(installed).toEqual(["yes"]);
  });

  it("cancels a waiting install back to ready", async () => {
    const { shell } = makeShell();
    await shell.check();
    shell.onHostState(hostState({ working: ["T a"] }));
    await shell.install();
    expect(shell.current().status).toBe("waitingForIdle");
    const state = shell.cancel();
    expect(state.status).toBe("ready");
    expect(state.waitingSessions).toBe(0);
    expect(state.availableVersion).toBe("2.0.0");
  });

  it("cancel does nothing when not waiting", async () => {
    const { shell } = makeShell();
    await shell.check();
    const state = shell.cancel();
    expect(state.status).toBe("ready");
  });

  it("keeps availableVersion when the install fails", async () => {
    const { shell } = makeShell({
      install: async () => {
        throw new Error("no room");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await shell.install();
    await shell.whenSettled();
    const state = shell.current();
    expect(state.status).toBe("error");
    expect(state.error).toBe("no room");
    expect(state.availableVersion).toBe("2.0.0");
  });

  it("refuses to install when no update is downloaded", async () => {
    const { shell } = makeShell({ check: async () => null });
    await shell.check();
    await expect(shell.install()).rejects.toThrow("No downloaded update is ready. Check for updates first.");
  });

  it("returns the current state when already installing", async () => {
    let release: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { shell } = makeShell({ install: () => gate });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    const first = await shell.install();
    expect(first.status).toBe("installing");
    const second = await shell.install();
    expect(second.status).toBe("installing");
    release!();
    await shell.whenSettled();
  });

  it("runs the beforeInstall hook before the background install", async () => {
    const order: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        order.push("install");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await shell.install(async () => {
      order.push("hook");
    });
    expect(order).toEqual(["hook", "install"]);
    await shell.whenSettled();
  });

  it("aborts the install when the beforeInstall hook fails, without calling updater.install", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await expect(
      shell.install(async () => {
        throw new Error("report failed");
      }),
    ).rejects.toThrow("report failed");
    // The install was aborted before updater.install ran; the state is back to ready with the error.
    expect(installed).toEqual([]);
    const state = shell.current();
    expect(state.status).toBe("ready");
    expect(state.availableVersion).toBe("2.0.0");
    expect(state.error).toBe("report failed");
  });

  it("uses the registered beforeInstall hook when none is passed", async () => {
    const order: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        order.push("install");
      },
    });
    shell.setBeforeInstall(async () => {
      order.push("hook");
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await shell.install();
    expect(order).toEqual(["hook", "install"]);
    await shell.whenSettled();
  });

  it("aborts via the registered beforeInstall hook too", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    shell.setBeforeInstall(async () => {
      throw new Error("socket closed");
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await expect(shell.install()).rejects.toThrow("socket closed");
    expect(installed).toEqual([]);
    expect(shell.current().status).toBe("ready");
  });

  it("serializes install behind an in-flight check and re-evaluates", async () => {
    let resolveCheck: (value: string | null) => void;
    const gate = new Promise<string | null>((r) => (resolveCheck = r));
    const { shell } = makeShell({ check: () => gate });
    // Start a check that has not finished yet.
    const checkPromise = shell.check();
    // Install called while the check is in flight must wait for it.
    const installPromise = shell.install();
    resolveCheck!("2.0.0");
    await checkPromise;
    const state = await installPromise;
    // After the check delivered 2.0.0 and no sessions are working, install proceeds.
    expect(state.status).toBe("installing");
    await shell.whenSettled();
  });

  it("install behind an in-flight check throws when the check finds nothing", async () => {
    let resolveCheck: (value: string | null) => void;
    const gate = new Promise<string | null>((r) => (resolveCheck = r));
    const { shell } = makeShell({ check: () => gate });
    const checkPromise = shell.check();
    const installPromise = shell.install();
    resolveCheck!(null);
    await checkPromise;
    await expect(installPromise).rejects.toThrow("No downloaded update is ready.");
  });

  it("install behind an in-flight check defers when sessions are busy", async () => {
    let resolveCheck: (value: string | null) => void;
    const gate = new Promise<string | null>((r) => (resolveCheck = r));
    const { shell } = makeShell({ check: () => gate });
    shell.onHostState(hostState({ working: ["T a"] }));
    const checkPromise = shell.check();
    const installPromise = shell.install();
    resolveCheck!("2.0.0");
    await checkPromise;
    const state = await installPromise;
    expect(state.status).toBe("waitingForIdle");
    expect(state.waitingSessions).toBe(1);
  });

  it("a check started before install defers does not clobber waitingForIdle", async () => {
    // The first check resolves immediately; the second hangs until we release it.
    let resolveSecond: (value: string | null) => void;
    const secondGate = new Promise<string | null>((r) => (resolveSecond = r));
    const shell = new ShellUpdater({
      updater: {
        check: vi.fn().mockReturnValueOnce(Promise.resolve("2.0.0")).mockReturnValueOnce(secondGate),
        install: async () => undefined,
      },
      version,
      canUpdate: true,
      now: () => 1_000,
    });
    await shell.check();
    expect(shell.current().status).toBe("ready");
    // Defer the install first.
    shell.onHostState(hostState({ working: ["T a"] }));
    await shell.install();
    expect(shell.current().status).toBe("waitingForIdle");
    // A check called now returns the current state without starting a new one.
    const duringWait = await shell.check();
    expect(duringWait.status).toBe("waitingForIdle");
    // Release the unused second gate so the mock does not leak.
    resolveSecond!(null);
  });

  it("defers to waitingForIdle when sessions start during the beforeInstall hook", async () => {
    const installed: string[] = [];
    const { shell } = makeShell({
      install: async () => {
        installed.push("yes");
      },
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    // The hook simulates a session starting while the ack is in flight.
    const state = await shell.install(async () => {
      shell.onHostState(hostState({ working: ["T a"] }));
    });
    expect(state.status).toBe("waitingForIdle");
    expect(state.waitingSessions).toBe(1);
    expect(installed).toEqual([]);
  });

  it("recovers to waitingForIdle when the install fails with a busy-session error", async () => {
    const shell = new ShellUpdater({
      updater: {
        check: async () => "2.0.0",
        install: async () => {
          // Sessions start while the install is in flight, then it fails as busy.
          shell.onHostState({ working: ["T a"], closeToTray: true, autoResumeOnStartup: false });
          throw new Error("Stop the active sessions first.");
        },
      },
      version,
      canUpdate: true,
      now: () => 1_000,
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await shell.install();
    await shell.whenSettled();
    expect(shell.current().status).toBe("waitingForIdle");
    expect(shell.current().waitingSessions).toBe(1);
    expect(shell.current().availableVersion).toBe("2.0.0");
  });

  it("does not recover to waitingForIdle for non-busy install errors", async () => {
    const shell = new ShellUpdater({
      updater: {
        check: async () => "2.0.0",
        install: async () => {
          throw new Error("no room on disk");
        },
      },
      version,
      canUpdate: true,
      now: () => 1_000,
    });
    await shell.check();
    shell.onHostState(hostState({ working: [] }));
    await shell.install();
    await shell.whenSettled();
    expect(shell.current().status).toBe("error");
    expect(shell.current().error).toBe("no room on disk");
  });

  it("sets a monotonic updatedAt on every emission", async () => {
    const { shell, events } = makeShell();
    await shell.check();
    shell.onHostState(hostState({ working: ["T a"] }));
    await shell.install();
    shell.cancel();
    const stamps = events.map((e) => e.updatedAt);
    // Every emission has an updatedAt, and they are strictly increasing.
    expect(stamps.every((s) => typeof s === "number")).toBe(true);
    for (let i = 1; i < stamps.length; i++) {
      expect(stamps[i]!).toBeGreaterThan(stamps[i - 1]!);
    }
  });
});
