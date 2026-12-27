import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";

import { failure, type Failure } from "../base/errors.ts";
import { AUTH_UNKNOWN, type Adapter, type AuthReading, type HarnessCatalog, SIGNED_OUT, signedInAs } from "../harness/adapter.ts";
import { createMaintenance } from "../harness/maintenance.ts";
import { testAdapter } from "../session/bench.ts";
import { Db } from "../store/db.ts";
import { canRun, Harnesses } from "./harnesses.ts";
import { SettingsService } from "./settings.ts";

let folder: string;
let db: Db;

beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-harnesses-")));
  db = Db.open(join(folder, "state.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const settingsOn = (database: Db): SettingsService =>
  new SettingsService(database, {
    publish: () => undefined,
    wakeLock: () => undefined,
    recordChange: () => undefined,
    harnessesChanged: () => undefined,
    mcpConfigChanged: () => undefined,
  });

const onlyClaude = (settings: SettingsService): void => {
  expect(settings.set([["enabled_harnesses", ["claude"] satisfies Harness[]]], false)).toBe(null);
};

const flush = () =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 5; turn++) yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
  });

const waitFor = (ready: () => boolean, timeoutMs = 5_000): Effect.Effect<void> =>
  Effect.promise(
    () =>
      new Promise<void>((done, fail) => {
        const started = Date.now();
        const look = () => {
          if (ready()) return done();
          if (Date.now() - started > timeoutMs) return fail(new Error("timed out waiting"));
          setTimeout(look, 5);
        };
        look();
      }),
  );

const claudeInfo = (events: readonly Event[]): HarnessInfo | undefined => {
  let found: HarnessInfo | undefined;
  for (const event of events) {
    if (event.type !== "harnesses") continue;
    const info = event.harnesses.find((known) => known.harness === "claude");
    if (info !== undefined) found = info;
  }
  return found;
};

/** A stand-in for the maintenance's readings: what `read` answers is recorded as that agent's last one. */
function recorded(read: (adapter: Adapter) => Effect.Effect<AuthReading>, forget: (harness: Harness) => void = () => undefined) {
  const last = new Map<Harness, AuthReading>();
  return {
    reading: (adapter: Adapter) => Effect.tap(read(adapter), (reading) => Effect.sync(() => void last.set(adapter.harness, reading))),
    last: (harness: Harness) => last.get(harness) ?? AUTH_UNKNOWN,
    forget,
  };
}

/** Runs a Harnesses whose one enabled agent is Claude, driven by `probe`, with Effect's TestClock for its timers. */
async function withAgents<T>(
  probe: (adapter: Adapter) => Effect.Effect<HarnessCatalog, Failure>,
  use: (
    agents: Harnesses,
    state: { readonly events: Event[]; readonly probes: () => number; readonly most: () => number; readonly settings: SettingsService },
  ) => Effect.Effect<T>,
  signIn: { readonly reading?: (adapter: Adapter) => Effect.Effect<AuthReading>; readonly forget?: (harness: Harness) => void } = {},
): Promise<T> {
  const events: Event[] = [];
  let probes = 0;
  let running = 0;
  let most = 0;
  const settings = settingsOn(db);
  onlyClaude(settings);
  const adapters = [testAdapter("claude"), testAdapter("codex")];
  return Effect.runPromise(
    Effect.gen(function* () {
      const services = yield* Effect.context<never>();
      const agents = new Harnesses({
        adapters,
        settings,
        publish: (event) => void events.push(event),
        fork: (effect) => void Effect.runForkWith(services)(effect),
        fakeAgent: false,
        signIn: recorded(signIn.reading ?? (() => Effect.succeed(AUTH_UNKNOWN)), signIn.forget),
        probe: (adapter) =>
          adapter.harness !== "claude"
            ? Effect.fail(failure("only Claude is enabled"))
            : Effect.suspend(() => {
                probes++;
                running++;
                if (running > most) most = running;
                return probe(adapter);
              }).pipe(Effect.ensuring(Effect.sync(() => running--))),
      });
      return yield* use(agents, { events, probes: () => probes, most: () => most, settings });
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

const catalog = (...ids: string[]): HarnessCatalog => ({
  models: ids.map((id) => ({ efforts: null, id, name: id.charAt(0).toUpperCase() + id.slice(1) })),
  modes: [],
});

describe("the agents' model checks", () => {
  it("keep the known models while a slow check runs, then keep them with the reason", async () => {
    const gate = Deferred.makeUnsafe<HarnessCatalog, Failure>();
    let calls = 0;
    await withAgents(
      () => Effect.suspend(() => (++calls === 1 ? Effect.succeed(catalog("opus")) : Deferred.await(gate))),
      (agents, { events, probes, settings }) =>
        Effect.gen(function* () {
          agents.refreshModelsOf("claude");
          yield* waitFor(() => settings.current.claude_models.length === 1);
          yield* waitFor(() => !claudeInfo(events)?.checking);
          expect((yield* agents.list).find((info) => info.harness === "claude")).toMatchObject({
            models: [{ id: "opus", name: "Opus" }],
            checking: false,
            modelsError: null,
            problem: null,
          });

          yield* agents.refreshModelsIfStale("claude");
          yield* waitFor(() => probes() === 2);
          expect((yield* agents.list).find((info) => info.harness === "claude")).toMatchObject({
            models: [{ id: "opus", name: "Opus" }],
            checking: true,
            modelsError: null,
            problem: null,
          });
          expect(yield* agents.models).toEqual([{ harness: "claude", id: "opus", name: "Opus", efforts: null }]);

          yield* Deferred.fail(gate, failure("claude didn't answer within 60 seconds"));
          yield* waitFor(() => claudeInfo(events)?.modelsError === "claude didn't answer within 60 seconds");
          expect((yield* agents.list).find((info) => info.harness === "claude")).toMatchObject({
            models: [{ id: "opus", name: "Opus" }],
            checking: false,
            modelsError: "claude didn't answer within 60 seconds",
            problem: null,
          });
          expect(settings.current.claude_models).toHaveLength(1);
          expect(yield* agents.models).toEqual([{ harness: "claude", id: "opus", name: "Opus", efforts: null }]);
        }),
    );
  });

  it("share one running check per agent between several askers", async () => {
    const gate = Deferred.makeUnsafe<HarnessCatalog, Failure>();
    await withAgents(
      () => Deferred.await(gate),
      (agents, { events, probes, most, settings }) =>
        Effect.gen(function* () {
          yield* agents.list;
          yield* Effect.all(
            [
              agents.refreshModelsIfStale("claude"),
              agents.refreshModelsIfStale("claude"),
              agents.refreshModelsIfStale("claude"),
              Effect.sync(() => agents.refreshModelsOf("claude")),
              Effect.sync(() => agents.refreshModels()),
            ],
            { concurrency: "unbounded" },
          );
          yield* flush();
          expect([probes(), most()]).toEqual([1, 1]);
          yield* Deferred.succeed(gate, catalog("opus"));
          yield* waitFor(() => settings.current.claude_models.length === 1);
          yield* waitFor(() => !claudeInfo(events)?.checking);
          expect(probes()).toBe(1);
        }),
    );
  });

  it("keep the models saved before a restart while the agent is silent", async () => {
    await withAgents(
      () => Effect.succeed(catalog("opus")),
      (agents, { settings }) =>
        Effect.gen(function* () {
          agents.refreshModelsOf("claude");
          yield* waitFor(() => settings.current.claude_models.length === 1);
        }),
    );
    const restarted = settingsOn(db);
    onlyClaude(restarted);
    expect(restarted.current.claude_models.map((model) => model.id)).toEqual(["opus"]);

    const silent = Deferred.makeUnsafe<HarnessCatalog, Failure>();
    let asked = false;
    const events: Event[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const agents = new Harnesses({
          adapters: [testAdapter("claude"), testAdapter("codex")],
          settings: restarted,
          publish: (event) => void events.push(event),
          fork: (effect) => void Effect.runForkWith(services)(effect),
          fakeAgent: false,
          signIn: recorded(() => Effect.succeed(AUTH_UNKNOWN)),
          probe: () =>
            Effect.suspend(() => {
              asked = true;
              return Deferred.await(silent);
            }),
        });
        agents.refreshModelsOf("claude");
        yield* waitFor(() => asked);
        expect((yield* agents.list).find((info) => info.harness === "claude")).toMatchObject({
          models: [{ id: "opus", name: "Opus" }],
          checking: true,
          modelsError: null,
          problem: null,
        });
        expect(yield* agents.models).toEqual([{ harness: "claude", id: "opus", name: "Opus", efforts: null }]);
        yield* Deferred.fail(silent, failure("still silent"));
        yield* flush();
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("wait longer after each failure, keep retrying beyond the old limit, and recover when the agent answers", async () => {
    let healthy = false;
    await withAgents(
      () => (healthy ? Effect.succeed(catalog("opus")) : Effect.fail(failure("busy"))),
      (agents, { events, probes, settings }) =>
        Effect.gen(function* () {
          const errors = () => {
            let count = 0;
            for (const event of events) {
              if (event.type === "harnesses" && event.harnesses.some((info) => info.harness === "claude" && info.modelsError === "busy")) count++;
            }
            return count;
          };
          const nextFailure = (asked: number) => waitFor(() => probes() === asked && errors() >= asked);

          yield* agents.refreshModelsIfStale("claude");
          yield* nextFailure(1);
          yield* TestClock.adjust("14 seconds");
          yield* flush();
          expect(probes()).toBe(1);
          yield* TestClock.adjust("1 second");
          yield* nextFailure(2);
          yield* TestClock.adjust("29 seconds");
          yield* flush();
          expect(probes()).toBe(2);
          yield* TestClock.adjust("1 second");
          yield* nextFailure(3);
          // A page view after its minute does not start another check or reset the longer pause.
          yield* TestClock.adjust("20 seconds");
          yield* agents.refreshModelsIfStale("claude");
          yield* flush();
          expect(probes()).toBe(3);
          yield* TestClock.adjust("39 seconds");
          yield* flush();
          expect(probes()).toBe(3);
          yield* TestClock.adjust("1 second");
          yield* nextFailure(4);
          yield* TestClock.adjust("119 seconds");
          yield* flush();
          expect(probes()).toBe(4);
          yield* TestClock.adjust("1 second");
          yield* nextFailure(5);
          yield* TestClock.adjust("119 seconds");
          yield* flush();
          expect(probes()).toBe(5);
          yield* TestClock.adjust("1 second");
          yield* nextFailure(6);
          // The old code gave up after five attempts total; this one waits a capped two minutes and tries again.
          healthy = true;
          yield* TestClock.adjust("119 seconds");
          yield* flush();
          expect(probes()).toBe(6);
          yield* TestClock.adjust("1 second");
          yield* waitFor(() => settings.current.claude_models.length === 1);
          yield* waitFor(() => claudeInfo(events)?.modelsError === null);
          expect(probes()).toBe(7);
          expect((yield* agents.list).find((info) => info.harness === "claude")).toMatchObject({
            models: [{ id: "opus", name: "Opus" }],
            checking: false,
            modelsError: null,
            problem: null,
          });
        }),
    );
  });

  it("do not loop retries when the agent is not installed or needs sign-in", async () => {
    const signInAdapter = testAdapter("claude");
    await withAgents(
      () => Effect.fail(failure(signInAdapter.signIn.runHint)),
      (agents, { probes }) =>
        Effect.gen(function* () {
          agents.refreshModelsOf("claude");
          yield* waitFor(() => probes() === 1);
          yield* TestClock.adjust("5 minutes");
          yield* flush();
          expect(probes()).toBe(1);
        }),
    );

    const events: Event[] = [];
    let probes = 0;
    const settings = settingsOn(db);
    onlyClaude(settings);
    const missingAdapter: Adapter = { ...testAdapter("claude"), server: Effect.fail(failure("not installed")) };
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const agents = new Harnesses({
          adapters: [missingAdapter],
          settings,
          publish: (event) => void events.push(event),
          fork: (effect) => void Effect.runForkWith(services)(effect),
          fakeAgent: false,
          signIn: recorded(() => Effect.succeed(AUTH_UNKNOWN)),
          probe: () =>
            Effect.suspend(() => {
              probes++;
              return Effect.fail(failure("not installed"));
            }),
        });
        agents.refreshModelsOf("claude");
        yield* waitFor(() => probes === 1);
        yield* TestClock.adjust("5 minutes");
        yield* flush();
        expect(probes).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});

describe("the agents' sign-in", () => {
  it("fills signedOut from the sign-in reading, and clears it when a fresh reading says otherwise", async () => {
    let reading: AuthReading = SIGNED_OUT;
    await withAgents(
      () => Effect.succeed(catalog("opus")),
      (agents, { settings }) =>
        Effect.gen(function* () {
          agents.refreshModelsOf("claude");
          yield* waitFor(() => settings.current.claude_models.length === 1);
          const claude = () => Effect.map(agents.list, (known) => known.find((info) => info.harness === "claude")!);
          const before = yield* claude();
          expect(before.signedOut).toBe(true);
          expect(canRun(before)).toBe(false);
          expect(yield* agents.models).toEqual([]);

          reading = signedInAs("dev@example.com");
          const after = (yield* agents.refreshed).find((info) => info.harness === "claude")!;
          expect(after.signedOut).toBeUndefined();
          expect(canRun(after)).toBe(true);
          expect(yield* agents.models).toEqual([{ harness: "claude", id: "opus", name: "Opus", efforts: null }]);

          // A completed read that says nothing clears signedOut too.
          reading = AUTH_UNKNOWN;
          expect((yield* agents.refreshed).find((info) => info.harness === "claude")!.signedOut).toBeUndefined();
        }),
      { reading: () => Effect.succeed(reading) },
    );
  });

  it("reads sign-in status only for enabled harnesses", async () => {
    const read: Harness[] = [];
    await withAgents(
      () => Effect.succeed(catalog("opus")),
      (agents) =>
        Effect.gen(function* () {
          yield* agents.refreshed;
          expect(read).toEqual(["claude"]);
        }),
      {
        reading: (adapter) =>
          Effect.sync(() => {
            read.push(adapter.harness);
            return AUTH_UNKNOWN;
          }),
      },
    );
  });

  it("rechecks the sign-in when turned away, and republishes what the CLI says", async () => {
    let reading: AuthReading = signedInAs("dev@example.com");
    await withAgents(
      () => Effect.succeed(catalog("opus")),
      (agents, { events }) =>
        Effect.gen(function* () {
          yield* agents.list;
          expect(agents.isSignedOut("claude")).toBe(false);
          reading = SIGNED_OUT;
          agents.recheckSignIn("claude");
          yield* waitFor(() => agents.isSignedOut("claude"));
          expect(
            events.some(
              (event) => event.type === "harnesses" && event.harnesses.some((info) => info.harness === "claude" && info.signedOut === true),
            ),
          ).toBe(true);

          // Turned away while the CLI reports signed in: no signedOut, and nothing blocks.
          reading = signedInAs("dev@example.com");
          agents.recheckSignIn("claude");
          yield* waitFor(() => !agents.isSignedOut("claude"));
          expect((yield* agents.list).find((info) => info.harness === "claude")!.signedOut).toBeUndefined();
        }),
      { reading: () => Effect.succeed(reading) },
    );
  });

  it("sets signedOut when a lookup is turned away and the CLI says signed out", async () => {
    const adapter = testAdapter("claude");
    await withAgents(
      () => Effect.fail(failure(adapter.signIn.runHint)),
      (agents) =>
        Effect.gen(function* () {
          agents.refreshModelsOf("claude");
          yield* waitFor(() => agents.isSignedOut("claude"));
          const info = (yield* agents.list).find((known) => known.harness === "claude")!;
          expect(info.signedOut).toBe(true);
          expect(info.modelsError).toBe(adapter.signIn.runHint);
        }),
      { reading: () => Effect.succeed(SIGNED_OUT) },
    );
  });

  it("does not set signedOut when a lookup is turned away but the CLI reports signed in", async () => {
    const adapter = testAdapter("claude");
    let reads = 0;
    await withAgents(
      () => Effect.fail(failure(adapter.signIn.runHint)),
      (agents) =>
        Effect.gen(function* () {
          agents.refreshModelsOf("claude");
          yield* waitFor(() => reads > 0);
          expect(agents.isSignedOut("claude")).toBe(false);
          expect((yield* agents.list).find((known) => known.harness === "claude")!.signedOut).toBeUndefined();
        }),
      {
        reading: () =>
          Effect.sync(() => {
            reads++;
            return signedInAs("dev@example.com");
          }),
      },
    );
  });

  it("refuses new work only when a fresh reading says signed out", async () => {
    let reading: AuthReading = SIGNED_OUT;
    const forgotten: Harness[] = [];
    await withAgents(
      () => Effect.succeed(catalog("opus")),
      (agents) =>
        Effect.gen(function* () {
          const attempt = (harness: Harness) => Effect.result(agents.refuseSignedOut(harness));
          // Nothing read yet: nothing known, nothing refused, nothing re-read.
          expect((yield* attempt("claude"))._tag).toBe("Success");
          expect(forgotten).toEqual([]);

          yield* agents.refreshed;
          expect(agents.isSignedOut("claude")).toBe(true);
          const refused = yield* attempt("claude");
          expect(refused._tag).toBe("Failure");
          if (refused._tag === "Failure") {
            expect(refused.failure).toMatchObject({ code: "unauthorized", message: "Sign in, then retry the session." });
          }
          expect(forgotten).toEqual(["claude"]);

          // Signed in since: the re-read lets the work through and clears signedOut.
          reading = signedInAs("dev@example.com");
          expect((yield* attempt("claude"))._tag).toBe("Success");
          expect(agents.isSignedOut("claude")).toBe(false);

          // A reading that says nothing never blocks, and clears signedOut.
          reading = SIGNED_OUT;
          yield* agents.refreshed;
          reading = AUTH_UNKNOWN;
          expect((yield* attempt("claude"))._tag).toBe("Success");
          expect(agents.isSignedOut("claude")).toBe(false);
          expect(forgotten).toEqual(["claude", "claude", "claude"]);
        }),
      {
        reading: () => Effect.succeed(reading),
        forget: (harness) => void forgotten.push(harness),
      },
    );
  });

  it("still reads a switched-off agent that is signed out, so its open sessions can be unblocked", async () => {
    let reading: AuthReading = SIGNED_OUT;
    await withAgents(
      () => Effect.succeed(catalog("opus")),
      (agents, { settings }) =>
        Effect.gen(function* () {
          yield* agents.refreshed;
          expect(agents.isSignedOut("claude")).toBe(true);
          expect(settings.set([["enabled_harnesses", ["codex"] satisfies Harness[]]], false)).toBe(null);
          reading = signedInAs(null);
          yield* agents.refreshed;
          expect(agents.isSignedOut("claude")).toBe(false);
        }),
      { reading: () => Effect.succeed(reading) },
    );
  });

  it("never shows or blocks a harness that runs without a sign-in", async () => {
    const settings = settingsOn(db);
    expect(settings.set([["enabled_harnesses", ["opencode"] satisfies Harness[]]], false)).toBe(null);
    const opencode = testAdapter("opencode");
    const optional: Adapter = { ...opencode, signIn: { ...opencode.signIn, optional: true } };
    const forgotten: Harness[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const agents = new Harnesses({
          adapters: [optional],
          settings,
          publish: () => undefined,
          fork: (effect) => void Effect.runForkWith(services)(effect),
          fakeAgent: false,
          signIn: recorded(() => Effect.succeed(SIGNED_OUT), (harness) => void forgotten.push(harness)),
          probe: () => Effect.fail(failure("not asked")),
        });
        // The reading says signed out, but the agent runs without one.
        const info = (yield* agents.refreshed).find((known) => known.harness === "opencode")!;
        expect(info.signedOut).toBeUndefined();
        expect(agents.isSignedOut("opencode")).toBe(false);
        expect((yield* Effect.result(agents.refuseSignedOut("opencode")))._tag).toBe("Success");
        expect(forgotten).toEqual([]);
      }),
    );
  });

  it("answers the last reading when the probe lock is busy, so concurrent gates both refuse", async () => {
    const maintenance = createMaintenance({ fakeAgent: false });
    const gate = Deferred.makeUnsafe<void>();
    let asks = 0;
    let hang = false;
    const base = testAdapter("claude");
    const adapter: Adapter = {
      ...base,
      signIn: {
        ...base.signIn,
        status: {
          ask: () =>
            Effect.gen(function* () {
              asks++;
              if (hang) yield* Deferred.await(gate);
              return SIGNED_OUT;
            }),
        },
      },
    };
    const settings = settingsOn(db);
    onlyClaude(settings);
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const agents = new Harnesses({
          adapters: [adapter],
          settings,
          publish: () => undefined,
          fork: (effect) => void Effect.runForkWith(services)(effect),
          fakeAgent: false,
          signIn: {
            reading: (known) => maintenance.authReading(known, null),
            last: (harness) => maintenance.lastReading(harness),
            forget: (harness) => maintenance.invalidate(harness),
          },
          probe: () => Effect.fail(failure("not asked")),
        });
        // A first look reads signed out and remembers it.
        yield* agents.refreshed;
        expect(agents.isSignedOut("claude")).toBe(true);
        expect(asks).toBe(1);

        // The next read hangs while holding the probe lock.
        hang = true;
        const first = yield* Effect.forkChild(Effect.result(agents.refuseSignedOut("claude")));
        yield* waitFor(() => asks === 2);

        // A second gate and a look both find the lock busy: they answer the last reading, signed out.
        expect((yield* Effect.result(agents.refuseSignedOut("claude")))._tag).toBe("Failure");
        yield* agents.refreshed;
        expect(agents.isSignedOut("claude")).toBe(true);

        // The hung read finishes, still signed out: the first gate refuses too.
        yield* Deferred.succeed(gate, undefined);
        expect((yield* Fiber.join(first))._tag).toBe("Failure");
      }),
    );
  });
});
