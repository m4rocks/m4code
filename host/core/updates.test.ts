import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { HarnessUpdateState, UpdateState } from "@/protocol/UpdateState";

import type { RpcError } from "../base/errors.ts";
import { EventBus, type Published } from "./events.ts";
import { PeerBook } from "./peer-book.ts";
import { UpdateController } from "./updates.ts";

/** What an Effect ends with: its value, or the error it fails with. */
const outcome = <A, E>(effect: Effect.Effect<A, E>): Promise<A | E> =>
  Effect.runPromise(Effect.match(effect, { onFailure: (error): A | E => error, onSuccess: (value): A | E => value }));

const idle: UpdateState = {
  canUpdate: false,
  version: "1.0.0",
  status: "idle",
  availableVersion: null,
  waitingSessions: 0,
  error: null,
  checkedAt: null,
};

const updatable: UpdateState = {
  canUpdate: true,
  version: "1.0.0",
  status: "idle",
  availableVersion: null,
  waitingSessions: 0,
  error: null,
  checkedAt: null,
};

const harnessEntry = (over: Partial<HarnessUpdateState> = {}): HarnessUpdateState => ({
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

const setup = (version?: string) => {
  const events = new EventBus();
  const published: Published[] = [];
  events.subscribe((p) => published.push(p));
  let changed = 0;
  const controller = new UpdateController({ events, onChanged: () => changed++, ...(version !== undefined ? { version } : {}) });
  return { events, published, controller, changed: () => changed };
};

/** Resolves with the next `updateCommand` event published on the bus. */
const nextCommand = (events: EventBus): Promise<Published> =>
  new Promise((resolve) => {
    const unsubscribe = events.subscribe((p) => {
      if (p.event.type === "updateCommand") {
        unsubscribe();
        resolve(p);
      }
    });
  });

test("default state is not updatable", () => {
  const { controller } = setup("1.2.3");
  expect(controller.state).toMatchObject({ ...idle, version: "1.2.3" });
  expect(controller.state.harnesses).toBeUndefined();
});

test("report records the shell socket and publishes on change", () => {
  const { controller, published, changed } = setup();
  controller.report("socket-1", updatable);
  expect(controller.state).toMatchObject(updatable);
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
  expect(changed()).toBe(1);
  // The same state again changes nothing.
  controller.report("socket-1", updatable);
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
  expect(changed()).toBe(1);
});

test("command refuses when neither a shell nor a host updater is attached", async () => {
  const { controller } = setup();
  const result = await outcome(controller.command("check"));
  expect((result as RpcError).code).toBe("unsupported");
  expect((result as RpcError).message).toBe(
    "This host cannot update itself: it is neither a packaged desktop app with its shell attached nor a Linux server running under systemd.",
  );
});

test("command emits updateCommand to the shell socket and resolves on replyTo", async () => {
  const { events, controller } = setup();
  controller.report("socket-1", updatable);

  const commandPromise = nextCommand(events);
  const pending = Effect.runPromise(controller.command("check"));
  const command = await commandPromise;

  expect(command.socket).toBe("socket-1");
  if (command.event.type === "updateCommand") {
    expect(command.event.command).toBe("check");
    const ready: UpdateState = { ...updatable, status: "ready", availableVersion: "1.1.0" };
    controller.report("socket-1", ready, command.event.requestId);
    const state = await pending;
    expect(state).toMatchObject(ready);
  }
});

test("command rejects when the reply carries replyError", async () => {
  const { events, controller } = setup();
  controller.report("socket-1", updatable);

  const commandPromise = nextCommand(events);
  const pending = outcome(controller.command("install"));
  const command = await commandPromise;

  if (command.event.type === "updateCommand") {
    controller.report("socket-1", updatable, command.event.requestId, "no signed build");
    const result = await pending;
    expect((result as RpcError).code).toBe("failed");
    expect((result as RpcError).message).toBe("no signed build");
  }
});

test("disconnect from a different socket is a no-op", () => {
  const { controller, published, changed } = setup();
  controller.report("socket-1", updatable);
  published.length = 0;
  const before = changed();
  controller.disconnect("socket-2");
  expect(controller.state.canUpdate).toBe(true);
  expect(published).toHaveLength(0);
  expect(changed()).toBe(before);
});

test("disconnect resets canUpdate unless installing", () => {
  const { controller, published } = setup();
  controller.report("socket-1", updatable);
  published.length = 0;
  controller.disconnect("socket-1");
  expect(controller.state).toMatchObject({ canUpdate: false, status: "idle", waitingSessions: 0 });
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
});

test("disconnect during install rejects the pending install and keeps status", async () => {
  const { events, controller } = setup();
  const installing: UpdateState = { ...updatable, status: "installing", availableVersion: "1.1.0" };
  controller.report("socket-1", installing);

  const commandPromise = nextCommand(events);
  const pending = outcome(controller.command("install"));
  await commandPromise;
  controller.disconnect("socket-1");
  const result = await pending;
  // The shell disconnected before acknowledging: the install is failed, not resolved.
  expect((result as RpcError).code).toBe("failed");
  expect((result as RpcError).message).toBe("The desktop shell disconnected.");
  // The state keeps "installing" so clients see "Restarting…", but canUpdate is cleared.
  expect(controller.state.canUpdate).toBe(false);
  expect(controller.state.status).toBe("installing");
});

test("disconnect fails a pending check", async () => {
  const { events, controller } = setup();
  controller.report("socket-1", updatable);

  const commandPromise = nextCommand(events);
  const pending = outcome(controller.command("check"));
  await commandPromise;
  controller.disconnect("socket-1");
  const result = await pending;
  expect((result as RpcError).code).toBe("failed");
  expect((result as RpcError).message).toBe("The desktop shell disconnected.");
});

test("setHarness stores the entry with a monotonic stamp and publishes the whole state", () => {
  const { controller, published, changed } = setup();
  controller.report("socket-1", updatable);
  published.length = 0;
  const before = changed();
  const stampBefore = controller.state.updatedAt ?? 0;

  controller.setHarness(harnessEntry());
  const state = controller.state;
  expect(state.harnesses).toHaveLength(1);
  expect(state.harnesses?.[0]).toMatchObject({ harness: "claude", status: "ready" });
  expect(state.harnesses?.[0]?.updatedAt).toBeGreaterThan(stampBefore);
  // The app fields survive beside the harness state.
  expect(state).toMatchObject({ canUpdate: true, status: "idle" });
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
  expect(published[0]?.event).toMatchObject({ type: "update", update: { harnesses: [{ harness: "claude" }] } });
  expect(changed()).toBe(before + 1);
  expect(controller.harnessState("claude")).toMatchObject({ harness: "claude" });
  expect(controller.harnessState("codex")).toBeNull();
});

test("setHarness with an unchanged entry publishes nothing", () => {
  const { controller, published, changed } = setup();
  controller.setHarness(harnessEntry());
  published.length = 0;
  const before = changed();
  controller.setHarness(harnessEntry());
  expect(published).toHaveLength(0);
  expect(changed()).toBe(before);
  // A changed entry publishes again.
  controller.setHarness(harnessEntry({ status: "idle", latest: null }));
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
});

test("removeHarness drops the entry, publishes and bumps the stamp; an absent one is a no-op", () => {
  const { controller, published, changed } = setup();
  controller.setHarness(harnessEntry());
  published.length = 0;
  const before = changed();
  const stampBefore = controller.state.updatedAt ?? 0;

  controller.removeHarness("codex");
  expect(published).toHaveLength(0);
  expect(changed()).toBe(before);

  controller.removeHarness("claude");
  expect(controller.state.harnesses).toBeUndefined();
  expect(controller.harnessState("claude")).toBeNull();
  expect((controller.state.updatedAt ?? 0) > stampBefore).toBe(true);
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
  expect(changed()).toBe(before + 1);
});

test("a shell report never clobbers host-owned harness state and ignores its own harnesses field", () => {
  const { controller, published } = setup();
  controller.setHarness(harnessEntry());
  published.length = 0;

  // The shell reports app fields only, as it does; the harness state survives.
  controller.report("socket-1", { ...updatable, status: "ready", availableVersion: "1.1.0" });
  expect(controller.state.harnesses?.[0]).toMatchObject({ harness: "claude", status: "ready" });
  expect(controller.state).toMatchObject({ status: "ready", availableVersion: "1.1.0" });

  // Even a report that carries a harnesses field cannot replace or drop the host's own.
  controller.report("socket-1", {
    ...updatable,
    status: "idle",
    availableVersion: null,
    harnesses: [harnessEntry({ harness: "codex", name: "Codex" })],
  });
  expect(controller.state.harnesses?.map((entry) => entry.harness)).toEqual(["claude"]);
  expect(published.filter((p) => p.event.type === "update").length).toBeGreaterThan(0);

  // And a shell cannot inject harness state into a host that has none of its own.
  const fresh = setup();
  fresh.controller.report("socket-1", { ...updatable, harnesses: [harnessEntry({ harness: "codex", name: "Codex" })] });
  expect(fresh.controller.state.harnesses).toBeUndefined();
});

test("the state sorts harnesses by harness id and stamps every mutation monotonically", () => {
  const { controller } = setup();
  controller.setHarness(harnessEntry({ harness: "vibe", name: "Vibe" }));
  controller.setHarness(harnessEntry({ harness: "claude" }));
  controller.setHarness(harnessEntry({ harness: "codex", name: "Codex" }));
  expect(controller.state.harnesses?.map((entry) => entry.harness)).toEqual(["claude", "codex", "vibe"]);

  // App and harness mutations share one monotonic stamp.
  const stamps: number[] = [controller.state.updatedAt ?? 0];
  controller.report("socket-1", updatable);
  stamps.push(controller.state.updatedAt ?? 0);
  controller.setHarness(harnessEntry({ status: "checking" }));
  stamps.push(controller.state.updatedAt ?? 0);
  controller.removeHarness("codex");
  stamps.push(controller.state.updatedAt ?? 0);
  for (let i = 1; i < stamps.length; i++) expect(stamps[i]!).toBeGreaterThan(stamps[i - 1]!);
});

test("a restarted host's initial state is newer than what a peer recorded before the restart", () => {
  const book = new PeerBook(() => true);
  // Before the restart: the host reported a deferred install, stamped just after its boot time.
  const before = new UpdateController({ events: new EventBus(), onChanged: () => undefined, now: () => 1_000 });
  before.report("socket-1", { ...updatable, status: "waitingForIdle", availableVersion: "1.1.0", waitingSessions: 2 });
  expect(book.recordUpdate("H", before.state)).toBe(true);
  const preRestartStamp = before.state.updatedAt ?? 0;

  // The host restarts later: its very first state already carries the current time as its stamp, so a peer
  // accepts it over the pre-restart state instead of rejecting it as stale.
  const after = new UpdateController({ events: new EventBus(), onChanged: () => undefined, now: () => 5_000 });
  expect(after.state.updatedAt).toBe(5_000);
  expect(after.state.updatedAt).toBeGreaterThan(preRestartStamp);
  expect(book.recordUpdate("H", after.state)).toBe(true);
  expect(book.updateOf("H")).toEqual(after.state);
});

test("attaching a host updater makes the host updatable and answers commands through it", async () => {
  const { controller, published } = setup();
  const calls: string[] = [];
  controller.attachHostUpdater({
    command: (action, requestId) => {
      calls.push(action);
      controller.ownReport({ status: "ready", availableVersion: "1.1.0" }, requestId);
    },
    swapOnExit: () => true,
  });
  expect(controller.state.canUpdate).toBe(true);
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);

  const state = await outcome(controller.command("check"));
  expect(calls).toEqual(["check"]);
  expect(state).toMatchObject({ status: "ready", availableVersion: "1.1.0" });
  expect(controller.swapOnExit()).toBe(true);
});

test("a host updater's reply error fails the command", async () => {
  const { controller } = setup();
  controller.attachHostUpdater({
    command: (_action, requestId) => controller.ownReport({}, requestId, "a session is busy"),
    swapOnExit: () => false,
  });
  const result = await outcome(controller.command("install"));
  expect((result as RpcError).code).toBe("failed");
  expect((result as RpcError).message).toBe("a session is busy");
  expect(controller.swapOnExit()).toBe(false);
});

test("a shell report does not settle a command the host updater owns", async () => {
  const { controller } = setup();
  let requestId = "";
  controller.attachHostUpdater({
    command: (_action, id) => {
      requestId = id;
    },
    swapOnExit: () => false,
  });
  const pending = outcome(controller.command("check"));
  // A shell report naming the requestId must not settle it: only the host updater's own report may. The states
  // differ, so the resolved value says which report settled the command.
  controller.report("socket-1", { ...updatable, status: "ready", availableVersion: "1.1.0" }, requestId);
  controller.ownReport({ status: "idle", availableVersion: null }, requestId);
  const state = await pending;
  expect(state).toMatchObject({ status: "idle", availableVersion: null });
});
