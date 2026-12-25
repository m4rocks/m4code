import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";

import { failure, type Failure } from "../base/errors.ts";
import type { Adapter, HarnessCatalog } from "../harness/adapter.ts";
import { testAdapter } from "../session/bench.ts";
import { Db } from "../store/db.ts";
import { Harnesses } from "./harnesses.ts";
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

/** Runs a Harnesses whose one enabled agent is Claude, driven by `probe`, with Effect's TestClock for its timers. */
async function withAgents<T>(
  probe: (adapter: Adapter) => Effect.Effect<HarnessCatalog, Failure>,
  use: (
    agents: Harnesses,
    state: { readonly events: Event[]; readonly probes: () => number; readonly most: () => number; readonly settings: SettingsService },
  ) => Effect.Effect<T>,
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
