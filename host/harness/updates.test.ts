import { Deferred, Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { HarnessUpdateState } from "@/protocol/UpdateState";

import { refuse, type RpcError } from "../base/errors.ts";
import { EventBus } from "../core/events.ts";
import { UpdateController } from "../core/updates.ts";
import { testAdapter } from "../session/bench.ts";
import { AUTH_UNKNOWN, type Adapter } from "./adapter.ts";
import type { InstallPlan, UpdateCheck } from "./maintenance.ts";
import { createMaintenance } from "./maintenance.ts";
import { HarnessUpdater, isHarnessReadyToInstall, newerStableVersion, type HarnessUpdaterNeeds } from "./updates.ts";

/** A maintenance stub with the real claim locking; every other part is whatever the test says. */
const fakeMaintenance = (
  over: Partial<ReturnType<typeof createMaintenance>> = {},
): ReturnType<typeof createMaintenance> => {
  const busy = new Set<Harness>();
  return {
    claim: (adapter: Adapter) =>
      Effect.suspend(() => {
        if (busy.has(adapter.harness)) {
          return Effect.fail(
            refuse("conflict", `Another setup action for ${adapter.name} is running. Wait for it to finish and try again.`),
          );
        }
        busy.add(adapter.harness);
        let held = true;
        return Effect.succeed(() => {
          if (held) busy.delete(adapter.harness);
          held = false;
        });
      }),
    invalidate: () => undefined,
    authReading: () => Effect.succeed(AUTH_UNKNOWN),
    lastReading: () => AUTH_UNKNOWN,
    setup: () => Effect.die("not in tests"),
    checkUpdate: () => Effect.succeed(null),
    installPlan: () => Effect.die("not in tests"),
    prepareAuth: () => Effect.die("not in tests"),
    reloadPath: Effect.void,
    ...over,
  };
};

const PLAN: InstallPlan = { program: "npm", args: ["install", "-g", "claude"], command: "npm install -g claude", fresh: false };

const checked = (over: Partial<UpdateCheck> = {}): UpdateCheck => ({
  current: "1.0.0",
  latest: "1.1.0",
  selfUpdates: false,
  command: "npm install -g claude",
  ...over,
});

const entry = (over: Partial<HarnessUpdateState> = {}): HarnessUpdateState => ({
  harness: "claude",
  name: "Claude Code",
  current: "1.0.0",
  latest: "1.1.0",
  canUpdate: true,
  selfUpdates: false,
  status: "ready",
  waitingSessions: 0,
  error: null,
  checkedAt: null,
  ...over,
});

/** A barrier: signals `entered` when the operation starts, then waits for `gate` before answering. */
const gated = <A>(entered: Deferred.Deferred<void>, gate: Deferred.Deferred<void>, value: A | (() => A)) =>
  Effect.gen(function* () {
    Effect.runSync(Deferred.succeed(entered, undefined));
    yield* Deferred.await(gate);
    return typeof value === "function" ? (value as () => A)() : value;
  });

const open = (gate: Deferred.Deferred<void>): void => {
  Effect.runSync(Deferred.succeed(gate, undefined));
};

interface Rig {
  readonly updater: HarnessUpdater;
  readonly controller: UpdateController;
  readonly maintenance: ReturnType<typeof createMaintenance>;
  readonly busy: Map<Harness, number>;
  readonly installed: { program: string; args: readonly string[]; cwd: string }[];
  readonly adapters: readonly Adapter[];
  refreshed: number;
  setCheck: (fn: (adapter: Adapter, configured: string | null) => Effect.Effect<UpdateCheck | null, RpcError>) => void;
  setPlan: (fn: (adapter: Adapter, configured: string | null) => Effect.Effect<InstallPlan, RpcError>) => void;
  setInstaller: (fn: (program: string, args: readonly string[], cwd: string) => Effect.Effect<{ ok: boolean; output: string }>) => void;
  state: (harness: Harness) => HarnessUpdateState | null;
}

const rig = (options: { maintenance?: ReturnType<typeof createMaintenance> } & Partial<HarnessUpdaterNeeds> = {}): Rig => {
  const controller = new UpdateController({ events: new EventBus(), onChanged: () => undefined });
  const busy = new Map<Harness, number>();
  const installed: Rig["installed"] = [];
  const adapters = [testAdapter("claude"), testAdapter("codex")];
  let checkFn: (adapter: Adapter, configured: string | null) => Effect.Effect<UpdateCheck | null, RpcError> = () =>
    Effect.succeed(checked());
  let planFn: (adapter: Adapter, configured: string | null) => Effect.Effect<InstallPlan, RpcError> = () => Effect.succeed(PLAN);
  let installerFn: (program: string, args: readonly string[], cwd: string) => Effect.Effect<{ ok: boolean; output: string }> = () =>
    Effect.succeed({ ok: true, output: "" });
  const maintenance =
    options.maintenance ??
    fakeMaintenance({
      checkUpdate: (adapter, configured) => checkFn(adapter, configured),
      installPlan: (adapter, configured) => planFn(adapter, configured),
    });
  const r: Rig = {
    updater: new HarnessUpdater({
      maintenance,
      adapters: () => adapters,
      configured: () => null,
      busyCount: (harness) => busy.get(harness) ?? 0,
      onChange: (e) => controller.setHarness(e),
      onRemoved: (harness) => controller.removeHarness(harness),
      getState: (harness) => controller.harnessState(harness),
      refreshHarnesses: () => {
        r.refreshed++;
      },
      fork: (effect) => void Effect.runFork(Effect.catchCause(effect, (cause) => Effect.logError("a background job broke", cause))),
      runInstaller: (program, args, cwd) => {
        installed.push({ program, args, cwd });
        return installerFn(program, args, cwd);
      },
      now: () => 1_000,
      ...options,
    }),
    controller,
    maintenance,
    busy,
    installed,
    adapters,
    refreshed: 0,
    setCheck: (fn) => {
      checkFn = fn;
    },
    setPlan: (fn) => {
      planFn = fn;
    },
    setInstaller: (fn) => {
      installerFn = fn;
    },
    state: (harness) => controller.harnessState(harness),
  };
  return r;
};

/** Runs an effect to its end, failing or succeeding. */
const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** Runs an effect, answering the error it fails with. */
const runError = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));

/** Waits until a barrier is reached. */
const reached = (barrier: Deferred.Deferred<void>): Promise<void> => run(Deferred.await(barrier));

test("newerStableVersion compares only stable releases, numerically", () => {
  expect(newerStableVersion("1.0.0", "1.0.1")).toBe(true);
  expect(newerStableVersion("1.9.0", "1.10.0")).toBe(true);
  expect(newerStableVersion("1.10.0", "1.9.0")).toBe(false);
  expect(newerStableVersion("1.0.0", "1.0.0")).toBe(false);
  expect(newerStableVersion("1.0.0-beta.1", "1.0.0")).toBe(false);
  expect(newerStableVersion("1.0.0", "1.0.0-beta.1")).toBe(false);
  expect(newerStableVersion("1.0", "1.0.1")).toBe(false);
});

test("isHarnessReadyToInstall requires an upgrade the host can install", () => {
  expect(isHarnessReadyToInstall(entry())).toBe(true);
  expect(isHarnessReadyToInstall(entry({ status: "error" }))).toBe(true);
  expect(isHarnessReadyToInstall(entry({ status: "idle" }))).toBe(false);
  expect(isHarnessReadyToInstall(entry({ status: "installing" }))).toBe(false);
  expect(isHarnessReadyToInstall(entry({ canUpdate: false }))).toBe(false);
  expect(isHarnessReadyToInstall(entry({ latest: null }))).toBe(false);
  expect(isHarnessReadyToInstall(entry({ latest: "1.0.0" }))).toBe(false);
  expect(isHarnessReadyToInstall(null)).toBe(false);
});

test("check marks a harness ready when a newer stable release can be installed", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  expect(r.state("claude")).toMatchObject({
    harness: "claude",
    name: "Claude Code",
    current: "1.0.0",
    latest: "1.1.0",
    canUpdate: true,
    selfUpdates: false,
    status: "ready",
    waitingSessions: 0,
    error: null,
    checkedAt: 1_000,
  });
  expect(r.state("claude")?.updatedAt).toBeGreaterThan(0);
});

test("check marks an up-to-date harness idle", async () => {
  const r = rig();
  r.setCheck(() => Effect.succeed(checked({ latest: "1.0.0" })));
  await run(r.updater.check("claude"));
  expect(r.state("claude")).toMatchObject({ status: "idle", canUpdate: true, latest: "1.0.0" });
});

test("check marks a self-updating CLI as not updatable, however new the release", async () => {
  const r = rig();
  r.setCheck(() => Effect.succeed(checked({ selfUpdates: true, command: null })));
  await run(r.updater.check("claude"));
  expect(r.state("claude")).toMatchObject({ status: "idle", canUpdate: false, selfUpdates: true });
});

test("check marks a CLI with no installer command (a custom path) as not updatable", async () => {
  const r = rig();
  r.setCheck(() => Effect.succeed(checked({ command: null })));
  await run(r.updater.check("claude"));
  expect(r.state("claude")).toMatchObject({ status: "idle", canUpdate: false });
});

test("a failed check records an error without a stale latest, and fails the call", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.setCheck(() => Effect.fail(refuse("failed", "Could not read the installed version.")));
  const error = await runError(r.updater.check("claude"));
  expect(error.message).toBe("Could not read the installed version.");
  expect(r.state("claude")).toMatchObject({
    status: "error",
    error: "Could not read the installed version.",
    latest: null,
    checkedAt: 1_000,
  });
});

test("check removes the state of a CLI that is no longer installed", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  expect(r.state("claude")).not.toBeNull();
  r.setCheck(() => Effect.succeed(null));
  await run(r.updater.check("claude"));
  expect(r.state("claude")).toBeNull();
  expect(r.controller.state.harnesses).toBeUndefined();
});

test("check leaves a harness mid-install or waiting for idle untouched", async () => {
  const r = rig();
  r.controller.setHarness(entry({ status: "installing" }));
  let asked = 0;
  r.setCheck(() => {
    asked++;
    return Effect.succeed(checked());
  });
  await run(r.updater.check("claude"));
  expect(asked).toBe(0);
  expect(r.state("claude")?.status).toBe("installing");
});

test("check is refused while an install is being prepared", async () => {
  const r = rig();
  r.controller.setHarness(entry());
  const planEntered = Deferred.makeUnsafe<void>();
  const planGate = Deferred.makeUnsafe<void>();
  r.setPlan(() => gated(planEntered, planGate, PLAN));
  let asked = 0;
  r.setCheck(() => {
    asked++;
    return Effect.succeed(checked());
  });
  const installing = run(r.updater.install("claude"));
  await reached(planEntered);
  // The install is still making its plan: a check must not run alongside it.
  await run(r.updater.check("claude"));
  expect(asked).toBe(0);
  open(planGate);
  await installing;
  await r.updater.whenSettled();
});

test("concurrent checks of one harness share a single run", async () => {
  const r = rig();
  const entered = Deferred.makeUnsafe<void>();
  const gate = Deferred.makeUnsafe<void>();
  let asked = 0;
  r.setCheck(() =>
    Effect.gen(function* () {
      asked++;
      return yield* gated(entered, gate, checked());
    }),
  );
  const first = run(r.updater.check("claude"));
  await reached(entered);
  const second = run(r.updater.check("claude"));
  open(gate);
  await Promise.all([first, second]);
  expect(asked).toBe(1);
  expect(r.state("claude")?.status).toBe("ready");
});

test("checking every harness does not let one broken CLI abort the others", async () => {
  const r = rig();
  r.setCheck((adapter) =>
    adapter.harness === "claude" ? Effect.fail(refuse("failed", "claude is broken")) : Effect.succeed(checked()),
  );
  await run(r.updater.check());
  expect(r.state("claude")).toMatchObject({ status: "error", error: "claude is broken", latest: null });
  expect(r.state("codex")).toMatchObject({ status: "ready" });
});

test("install starts at once when idle and reports the new version after a fresh recheck", async () => {
  const r = rig();
  // The installer brings 1.1.0, so the recheck afterwards reads it as current.
  let calls = 0;
  r.setCheck(() => {
    calls++;
    return Effect.succeed(calls === 1 ? checked() : checked({ current: "1.1.0", latest: "1.1.0" }));
  });
  await run(r.updater.check("claude"));
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  const installing = await run(r.updater.install("claude"));
  // The call returns while the installer is still running: it never blocks on it.
  expect(installing.status).toBe("installing");
  await reached(installerEntered);
  expect(r.installed).toHaveLength(1);
  expect(r.installed[0]).toMatchObject({ program: "npm", args: ["install", "-g", "claude"] });
  open(installerGate);
  await r.updater.whenSettled();
  // The recheck was a fresh checkUpdate, not a join of the pre-install check.
  expect(calls).toBe(2);
  expect(r.state("claude")).toMatchObject({ status: "idle", current: "1.1.0", latest: "1.1.0", error: null });
  expect(r.refreshed).toBe(1);
});

test("install defers to waitingForIdle while that harness has busy sessions", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.busy.set("claude", 2);
  const waiting = await run(r.updater.install("claude"));
  expect(waiting).toMatchObject({ status: "waitingForIdle", waitingSessions: 2, error: null });
  expect(r.state("claude")).toMatchObject({ status: "waitingForIdle", waitingSessions: 2 });
  expect(r.installed).toHaveLength(0);
});

test("install ignores busy sessions of other harnesses", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.busy.set("codex", 3);
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  const installing = await run(r.updater.install("claude"));
  expect(installing.status).toBe("installing");
  await reached(installerEntered);
  open(installerGate);
  await r.updater.whenSettled();
  expect(r.state("claude")?.status).not.toBe("waitingForIdle");
  expect(r.installed).toHaveLength(1);
});

test("a deferred install follows the waiting count and starts once, however often idle fires", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.busy.set("claude", 3);
  await run(r.updater.install("claude"));
  expect(r.state("claude")).toMatchObject({ status: "waitingForIdle", waitingSessions: 3 });

  // Sessions end one by one: the count follows, and nothing installs while any are busy.
  r.busy.set("claude", 1);
  r.updater.onThreadsChanged();
  expect(r.state("claude")).toMatchObject({ status: "waitingForIdle", waitingSessions: 1 });
  expect(r.installed).toHaveLength(0);

  // The last session ends: repeated idle events start the installer exactly once.
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  r.busy.set("claude", 0);
  r.setCheck(() => Effect.succeed(checked({ current: "1.1.0", latest: "1.1.0" })));
  r.updater.onThreadsChanged();
  r.updater.onThreadsChanged();
  r.updater.onThreadsChanged();
  await reached(installerEntered);
  expect(r.installed).toHaveLength(1);
  open(installerGate);
  await r.updater.whenSettled();
  expect(r.installed).toHaveLength(1);
  expect(r.state("claude")).toMatchObject({ status: "idle", current: "1.1.0" });
});

test("cancel reverts a deferred install to ready, or idle when there is no upgrade", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.busy.set("claude", 1);
  await run(r.updater.install("claude"));
  const cancelled = r.updater.cancel("claude");
  expect(cancelled).toMatchObject({ status: "ready", waitingSessions: 0, error: null });
  expect(r.state("claude")).toMatchObject({ status: "ready" });
  expect(r.installed).toHaveLength(0);

  // Without an upgrade behind it, a deferred install reverts to idle. (No install defers without an upgrade
  // any more, so the state is seeded directly.)
  r.controller.setHarness(entry({ status: "waitingForIdle", waitingSessions: 2, latest: "1.0.0" }));
  expect(r.updater.cancel("claude")).toMatchObject({ status: "idle", waitingSessions: 0 });

  // Cancelling anything else leaves it as it is.
  expect(r.updater.cancel("codex")).toBeNull();
});

test("cancel during an install plan aborts the install before the installer runs", async () => {
  const r = rig();
  r.controller.setHarness(entry());
  const planEntered = Deferred.makeUnsafe<void>();
  const planGate = Deferred.makeUnsafe<void>();
  r.setPlan(() => gated(planEntered, planGate, PLAN));
  const installing = run(r.updater.install("claude"));
  await reached(planEntered);
  // The user cancels while the plan is still being made.
  r.updater.cancel("claude");
  open(planGate);
  const state = await installing;
  expect(state.status).toBe("ready");
  expect(r.installed).toHaveLength(0);
  expect(r.state("claude")?.status).toBe("ready");
});

test("cancel during a deferred trigger's install plan aborts the queued install", async () => {
  const r = rig();
  r.controller.setHarness(entry({ status: "waitingForIdle", waitingSessions: 1 }));
  const planEntered = Deferred.makeUnsafe<void>();
  const planGate = Deferred.makeUnsafe<void>();
  r.setPlan(() => gated(planEntered, planGate, PLAN));
  r.updater.onThreadsChanged();
  await reached(planEntered);
  // The cancel reverts the deferral and invalidates the queued trigger.
  expect(r.updater.cancel("claude")).toMatchObject({ status: "ready" });
  open(planGate);
  await r.updater.whenSettled();
  expect(r.installed).toHaveLength(0);
  expect(r.state("claude")?.status).toBe("ready");
});

test("a check that started before an install never writes over it, and the recheck runs fresh", async () => {
  const r = rig();
  r.controller.setHarness(entry());
  const checkEntered = Deferred.makeUnsafe<void>();
  const checkGate = Deferred.makeUnsafe<void>();
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  let calls = 0;
  r.setCheck(() => {
    calls++;
    return calls === 1 ? gated(checkEntered, checkGate, checked()) : Effect.succeed(checked({ current: "1.1.0", latest: "1.1.0" }));
  });
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  const checking = run(r.updater.check("claude"));
  await reached(checkEntered);
  // The install starts while the check is still asking the CLI.
  const installing = await run(r.updater.install("claude"));
  expect(installing.status).toBe("installing");
  await reached(installerEntered);
  // The stale check answers: its result must not land on the installing state.
  open(checkGate);
  await checking;
  expect(r.state("claude")?.status).toBe("installing");
  open(installerGate);
  await r.updater.whenSettled();
  // The post-install recheck was a fresh checkUpdate (call 2), and reports the new version.
  expect(calls).toBe(2);
  expect(r.state("claude")).toMatchObject({ status: "idle", current: "1.1.0" });
});

test("install captures the installer's last word as the error", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.setInstaller(() => Effect.succeed({ ok: false, output: "npm warn old\nnpm ERR! code E403\nnpm ERR! 403 Forbidden\n\n" }));
  await run(r.updater.install("claude"));
  await r.updater.whenSettled();
  expect(r.state("claude")).toMatchObject({ status: "error", error: "npm ERR! 403 Forbidden", waitingSessions: 0 });
});

test("install falls back to a plain message when the installer says nothing", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.setInstaller(() => Effect.succeed({ ok: false, output: "  \n\n" }));
  await run(r.updater.install("claude"));
  await r.updater.whenSettled();
  expect(r.state("claude")).toMatchObject({ status: "error", error: "Installer exited with an error." });
});

test("install captures a defect in the installer as an error state", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  r.setInstaller(() => Effect.die(new Error("spawn npm ENOENT")));
  await run(r.updater.install("claude"));
  await r.updater.whenSettled();
  expect(r.state("claude")).toMatchObject({ status: "error", error: "spawn npm ENOENT" });
});

test("install refuses while another setup action holds the harness's claim", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  const release = await run(r.maintenance.claim(r.adapters[0]!));
  const error = await runError(r.updater.install("claude"));
  expect(error.code).toBe("conflict");
  expect(r.state("claude")?.status).toBe("ready");
  expect(r.installed).toHaveLength(0);
  release();
  // Once the claim is free, the install goes ahead.
  await run(r.updater.install("claude"));
  await r.updater.whenSettled();
  expect(r.installed).toHaveLength(1);
});

test("the real maintenance claim excludes other actions across the installer and the recheck", async () => {
  const real = createMaintenance({ fakeAgent: true });
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  const recheckEntered = Deferred.makeUnsafe<void>();
  const recheckGate = Deferred.makeUnsafe<void>();
  let calls = 0;
  const r = rig({
    maintenance: {
      ...real,
      checkUpdate: () => {
        calls++;
        return calls === 1
          ? Effect.succeed(checked())
          : gated(recheckEntered, recheckGate, checked({ current: "1.1.0", latest: "1.1.0" }));
      },
      installPlan: () => Effect.succeed(PLAN),
    },
  });
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  await run(r.updater.check("claude"));
  const installing = run(r.updater.install("claude"));
  await reached(installerEntered);
  // The harness pages cannot claim the CLI while the install holds it.
  const duringInstall = await run(Effect.result(real.claim(r.adapters[0]!)));
  expect(duringInstall._tag).toBe("Failure");
  open(installerGate);
  // The recheck still holds the claim: it is part of the install, not a free-for-all.
  await reached(recheckEntered);
  const duringRecheck = await run(Effect.result(real.claim(r.adapters[0]!)));
  expect(duringRecheck._tag).toBe("Failure");
  open(recheckGate);
  await installing;
  await r.updater.whenSettled();
  expect(r.state("claude")).toMatchObject({ status: "idle", current: "1.1.0" });
  // Once the install has fully settled, the claim is free again.
  const after = await run(Effect.result(real.claim(r.adapters[0]!)));
  expect(after._tag).toBe("Success");
  if (after._tag === "Success") after.success();
});

test("install validates the plan before deferring, so a refusal fails fast", async () => {
  const r = rig();
  r.setPlan(() => Effect.fail(refuse("conflict", "Use the original installer to update Claude Code or check its configured path.")));
  r.busy.set("claude", 2);
  const error = await runError(r.updater.install("claude"));
  expect(error.code).toBe("conflict");
  expect(error.message).toBe("Use the original installer to update Claude Code or check its configured path.");
  // No waitingForIdle was entered on a CLI that cannot be installed anyway.
  expect(r.state("claude")).toBeNull();
});

test("a first-time install is refused: fresh CLIs are installed from Settings", async () => {
  const r = rig();
  r.controller.setHarness(entry());
  r.setPlan(() => Effect.succeed({ ...PLAN, fresh: true }));
  const error = await runError(r.updater.install("claude"));
  expect(error.code).toBe("unsupported");
  expect(error.message).toBe("Install Claude Code from Settings -> Agents first.");
  expect(r.state("claude")?.status).toBe("ready");
  expect(r.installed).toHaveLength(0);
});

test("install without an upgrade to install is refused", async () => {
  const r = rig();
  // Never checked: no evidence of an upgrade.
  const error = await runError(r.updater.install("claude"));
  expect(error.code).toBe("unsupported");
  expect(error.message).toBe("No update is available for Claude Code. Check for updates first.");
  // Checked and up to date: still nothing to install.
  r.setCheck(() => Effect.succeed(checked({ latest: "1.0.0" })));
  await run(r.updater.check("claude"));
  const again = await runError(r.updater.install("claude"));
  expect(again.code).toBe("unsupported");
  expect(r.installed).toHaveLength(0);
});

test("install is idempotent while installing or waiting for idle", async () => {
  const r = rig();
  await run(r.updater.check("claude"));
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  const first = await run(r.updater.install("claude"));
  expect(first.status).toBe("installing");
  await reached(installerEntered);
  const again = await run(r.updater.install("claude"));
  expect(again.status).toBe("installing");
  expect(r.installed).toHaveLength(1);
  open(installerGate);
  await r.updater.whenSettled();

  r.busy.set("claude", 1);
  r.setCheck(() => Effect.succeed(checked()));
  await run(r.updater.check("claude"));
  const waiting = await run(r.updater.install("claude"));
  expect(waiting.status).toBe("waitingForIdle");
  const twice = await run(r.updater.install("claude"));
  expect(twice.status).toBe("waitingForIdle");
});

test("hasPendingHarnesses and onAllHarnessesSettled track installs end to end", async () => {
  const r = rig();
  let settled = 0;
  r.updater.onAllHarnessesSettled(() => settled++);
  expect(r.updater.hasPendingHarnesses()).toBe(false);

  // A deferred install is pending, and cancelling it settles.
  await run(r.updater.check("claude"));
  r.busy.set("claude", 1);
  await run(r.updater.install("claude"));
  expect(r.updater.hasPendingHarnesses()).toBe(true);
  expect(settled).toBe(0);
  r.updater.cancel("claude");
  expect(r.updater.hasPendingHarnesses()).toBe(false);
  expect(settled).toBe(1);

  // A running install is pending until it fully settles, recheck included.
  r.busy.set("claude", 0);
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  r.setInstaller(() => gated(installerEntered, installerGate, { ok: true, output: "" }));
  await run(r.updater.install("claude"));
  await reached(installerEntered);
  expect(r.updater.hasPendingHarnesses()).toBe(true);
  expect(settled).toBe(1);
  open(installerGate);
  await r.updater.whenSettled();
  expect(r.updater.hasPendingHarnesses()).toBe(false);
  expect(settled).toBe(2);
});
