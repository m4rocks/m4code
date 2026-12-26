import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { UpdateState } from "@/protocol/UpdateState";

import type { RpcError } from "../base/errors.ts";
import { EventBus, type Published } from "./events.ts";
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
  expect(controller.state).toEqual({ ...idle, version: "1.2.3" });
});

test("report records the shell socket and publishes on change", () => {
  const { controller, published, changed } = setup();
  controller.report("socket-1", updatable);
  expect(controller.state).toEqual(updatable);
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
  expect(changed()).toBe(1);
  // The same state again changes nothing.
  controller.report("socket-1", updatable);
  expect(published.filter((p) => p.event.type === "update")).toHaveLength(1);
  expect(changed()).toBe(1);
});

test("command refuses when no shell has reported", async () => {
  const { controller } = setup();
  const result = await outcome(controller.command("check"));
  expect((result as RpcError).code).toBe("unsupported");
  expect((result as RpcError).message).toBe("Updates require an installed m4code desktop app on this machine.");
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
    expect(state).toEqual(ready);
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
