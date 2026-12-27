import { Deferred, Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { UpdateState } from "@/protocol/UpdateState";

import { refuse, type RpcError } from "../base/errors.ts";
import { AUTH_UNKNOWN, type Adapter } from "../harness/adapter.ts";
import type { InstallPlan, UpdateCheck } from "../harness/maintenance.ts";
import { createMaintenance } from "../harness/maintenance.ts";
import { HarnessUpdater } from "../harness/updates.ts";
import type { Host } from "../host.ts";
import { testAdapter } from "../session/bench.ts";
import { closeTestHosts, testHost, type TestHost } from "../test-host.ts";

afterEach(closeTestHosts);

const PLAN: InstallPlan = { program: "npm", args: ["install", "-g", "claude"], command: "npm install -g claude", fresh: false };

const checked = (over: Partial<UpdateCheck> = {}): UpdateCheck => ({
  current: "1.0.0",
  latest: "1.1.0",
  selfUpdates: false,
  command: "npm install -g claude",
  ...over,
});

/** A maintenance stub whose check and plan the test controls; the claim locking is real. */
const maintenance = (over: {
  checkUpdate?: (adapter: Adapter, configured: string | null) => Effect.Effect<UpdateCheck | null, RpcError>;
  installPlan?: (adapter: Adapter, configured: string | null) => Effect.Effect<InstallPlan, RpcError>;
}): ReturnType<typeof createMaintenance> => {
  const busy = new Set<Harness>();
  return {
    claim: (adapter: Adapter) =>
      Effect.suspend(() => {
        if (busy.has(adapter.harness)) return Effect.fail(refuse("conflict", "busy"));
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
    checkUpdate: over.checkUpdate ?? (() => Effect.succeed(checked())),
    installPlan: over.installPlan ?? (() => Effect.succeed(PLAN)),
    prepareAuth: () => Effect.die("not in tests"),
    reloadPath: Effect.void,
  };
};

/** A harness updater on the test host with a gated installer; one claude adapter unless the test says otherwise. */
const updaterOn = (
  host: Host,
  options: {
    adapters?: readonly Adapter[];
    checkUpdate?: (adapter: Adapter, configured: string | null) => Effect.Effect<UpdateCheck | null, RpcError>;
    installPlan?: (adapter: Adapter, configured: string | null) => Effect.Effect<InstallPlan, RpcError>;
    installer?: (program: string, args: readonly string[], cwd: string) => Effect.Effect<{ ok: boolean; output: string }>;
  } = {},
): HarnessUpdater =>
  new HarnessUpdater({
    maintenance: maintenance({
      ...(options.checkUpdate !== undefined ? { checkUpdate: options.checkUpdate } : {}),
      ...(options.installPlan !== undefined ? { installPlan: options.installPlan } : {}),
    }),
    adapters: () => options.adapters ?? [testAdapter("claude")],
    configured: () => null,
    busyCount: () => 0,
    onChange: (entry) => host.updates.setHarness(entry),
    onRemoved: (harness) => host.updates.removeHarness(harness),
    getState: (harness) => host.updates.harnessState(harness),
    refreshHarnesses: () => undefined,
    fork: (effect) => void Effect.runFork(Effect.catchCause(effect, (cause) => Effect.logError("a background job broke", cause))),
    runInstaller: options.installer ?? (() => Effect.succeed({ ok: true, output: "" })),
    now: () => 1_000,
  });

const gated = <A>(entered: Deferred.Deferred<void>, gate: Deferred.Deferred<void>, value: A) =>
  Effect.gen(function* () {
    Effect.runSync(Deferred.succeed(entered, undefined));
    yield* Deferred.await(gate);
    return value;
  });

const open = (gate: Deferred.Deferred<void>): void => {
  Effect.runSync(Deferred.succeed(gate, undefined));
};

const reached = (barrier: Deferred.Deferred<void>): Promise<void> => Effect.runPromise(Deferred.await(barrier));

const appState = (over: Partial<UpdateState> = {}): UpdateState => ({
  canUpdate: true,
  version: "1.0.0",
  status: "ready",
  availableVersion: "1.1.0",
  waitingSessions: 0,
  error: null,
  checkedAt: null,
  ...over,
});

/** Resolves with the next updateCommand event the host publishes. */
const nextCommand = (h: TestHost): Promise<{ command: string; requestId: string }> =>
  new Promise((resolve) => {
    const unsubscribe = h.host.events.subscribe(({ event }) => {
      if (event.type === "updateCommand") {
        unsubscribe();
        resolve({ command: event.command, requestId: event.requestId });
      }
    });
  });

const commands = (h: TestHost): string[] =>
  h.events.filter((e) => e.type === "updateCommand").map((e) => (e.type === "updateCommand" ? e.command : ""));

test("install target all holds the app install until the harness install settles, then fires it", async () => {
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  const h = await testHost({
    harnessUpdater: (host) =>
      updaterOn(host, { installer: () => gated(installerEntered, installerGate, { ok: true, output: "" }) }),
  });
  const client = h.client();
  const shell = h.client();
  h.host.updates.report(shell.connection, appState());
  await h.call(client, "update.check", { harness: "claude" });
  expect(h.host.updates.harnessState("claude")?.status).toBe("ready");

  // Everything at once: the harness install starts in the background, the app install is held.
  const command = nextCommand(h);
  const result = (await h.call(client, "update.install", { target: "all" })) as UpdateState;
  expect(h.host.updates.harnessState("claude")?.status).toBe("installing");
  await reached(installerEntered);
  expect(commands(h)).toHaveLength(0);
  expect(result.status).toBe("ready");

  // The installer ends: the held app install fires on its own, without anyone asking again.
  open(installerGate);
  const fired = await command;
  expect(fired.command).toBe("install");
  h.host.updates.report(shell.connection, appState({ status: "installing" }), fired.requestId);
  await h.harnessUpdater.whenSettled();
});

test("cancel target all releases a held app install without firing it", async () => {
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  const h = await testHost({
    harnessUpdater: (host) =>
      updaterOn(host, { installer: () => gated(installerEntered, installerGate, { ok: true, output: "" }) }),
  });
  const client = h.client();
  const shell = h.client();
  h.host.updates.report(shell.connection, appState());
  await h.call(client, "update.check", { harness: "claude" });
  await h.call(client, "update.install", { target: "all" });
  await reached(installerEntered);
  expect(commands(h)).toHaveLength(0);

  // Cancelling everything clears the held app install.
  await h.call(client, "update.cancel", { target: "all" });
  open(installerGate);
  await h.harnessUpdater.whenSettled();
  expect(commands(h)).toHaveLength(0);
});

test("install target all attempts every ready harness even when one refuses", async () => {
  const installerEntered = Deferred.makeUnsafe<void>();
  const installerGate = Deferred.makeUnsafe<void>();
  const h = await testHost({
    harnessUpdater: (host) =>
      updaterOn(host, {
        adapters: [testAdapter("claude"), testAdapter("codex")],
        installPlan: (adapter) =>
          adapter.harness === "claude"
            ? Effect.fail(refuse("unsupported", "claude cannot be installed from here."))
            : Effect.succeed(PLAN),
        installer: () => gated(installerEntered, installerGate, { ok: true, output: "" }),
      }),
  });
  const client = h.client();
  // Two ready harnesses; claude's plan refuses, codex's installer is gated. The app is not ready, so no app
  // install is in play: this is only about the harnesses.
  h.host.updates.setHarness({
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
  });
  h.host.updates.setHarness({
    harness: "codex",
    name: "Codex",
    current: "2.0.0",
    latest: "2.1.0",
    canUpdate: true,
    selfUpdates: false,
    status: "ready",
    waitingSessions: 0,
    error: null,
    checkedAt: null,
  });
  const result = (await h.call(client, "update.install", { target: "all" })) as UpdateState;
  // Claude's refusal never skipped codex: its installer started, and claude was left as it was.
  expect(h.host.updates.harnessState("codex")?.status).toBe("installing");
  expect(h.host.updates.harnessState("claude")?.status).toBe("ready");
  await reached(installerEntered);
  expect(commands(h)).toHaveLength(0);
  expect(result.harnesses?.find((entry) => entry.harness === "codex")?.status).toBe("installing");
  open(installerGate);
  await h.harnessUpdater.whenSettled();
});

test("specifying both harness and target is refused on every update call", async () => {
  const h = await testHost();
  const client = h.client();
  for (const method of ["update.check", "update.install", "update.cancel", "update.checkAll", "update.installAll"]) {
    const result = (await h.call(client, method, { harness: "claude", target: "all" })) as RpcError;
    expect(result.code).toBe("bad_request");
    expect(result.message).toBe("Specify either harness or target, not both.");
  }
});

test("cancel target harnesses reverts deferred harnesses and never touches the app", async () => {
  const h = await testHost();
  const client = h.client();
  const shell = h.client();
  // The app itself is waiting for idle, and a harness install is deferred.
  h.host.updates.report(shell.connection, appState({ status: "waitingForIdle", availableVersion: "1.1.0", waitingSessions: 1 }));
  h.host.updates.setHarness({
    harness: "claude",
    name: "Claude Code",
    current: "1.0.0",
    latest: "1.1.0",
    canUpdate: true,
    selfUpdates: false,
    status: "waitingForIdle",
    waitingSessions: 2,
    error: null,
    checkedAt: null,
  });
  const result = (await h.call(client, "update.cancel", { target: "harnesses" })) as UpdateState;
  // The harness reverted; the app was not sent a cancel command.
  expect(h.host.updates.harnessState("claude")).toMatchObject({ status: "ready", waitingSessions: 0 });
  expect(h.host.updates.state.status).toBe("waitingForIdle");
  expect(commands(h)).toHaveLength(0);
  expect(result.status).toBe("waitingForIdle");

  // The plain app cancel does go to the shell.
  const command = nextCommand(h);
  const pending = h.call(client, "update.cancel", {});
  const fired = await command;
  expect(fired.command).toBe("cancel");
  h.host.updates.report(shell.connection, appState({ status: "idle", availableVersion: null }), fired.requestId);
  await pending;
});

test("checkAll judges the result strictly for what was asked", async () => {
  const h = await testHost({
    harnessUpdater: (host) =>
      updaterOn(host, {
        checkUpdate: (adapter) =>
          adapter.harness === "claude" ? Effect.fail(refuse("failed", "claude is broken")) : Effect.succeed(checked()),
      }),
  });
  const client = h.client();
  const shell = h.client();
  const id = h.host.environmentId;

  // An app error must not fail a harnesses check.
  h.host.updates.report(shell.connection, appState({ status: "error", error: "app broken", availableVersion: null }));
  const harnessesOnly = (await h.call(client, "update.checkAll", { target: "harnesses" })) as Record<
    string,
    { ok: boolean; error?: string }
  >;
  // claude's check failed, so the harnesses result is a failure — but for claude's reason, not the app's.
  expect(harnessesOnly[id]?.ok).toBe(false);
  expect(harnessesOnly[id]?.error).toBe("claude is broken");

  // A single harness check reports that harness's failure.
  const one = (await h.call(client, "update.checkAll", { harness: "claude" })) as Record<string, { ok: boolean; error?: string }>;
  expect(one[id]?.ok).toBe(false);
  expect(one[id]?.error).toBe("claude is broken");

  // The default app check still judges the app: the shell answers the check command with an error state.
  const command = nextCommand(h);
  const pending = h.call(client, "update.checkAll", {});
  const fired = await command;
  expect(fired.command).toBe("check");
  h.host.updates.report(shell.connection, appState({ status: "error", error: "app broken", availableVersion: null }), fired.requestId);
  const app = (await pending) as Record<string, { ok: boolean }>;
  expect(app[id]?.ok).toBe(false);
});

test("checkAll with a harness dispatches only that harness, locally and on peers", async () => {
  const h = await testHost();
  const client = h.client();
  const id = h.host.environmentId;
  const results = (await h.call(client, "update.checkAll", { harness: "claude" })) as Record<string, { ok: boolean; state: UpdateState }>;
  // The inert default updater finds no CLI, so the check removed nothing and answered successfully.
  expect(results[id]?.ok).toBe(true);
  expect(results[id]?.state.harnesses ?? []).toEqual([]);
});
