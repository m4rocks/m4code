import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Scope } from "effect";

import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { failure, type RpcError } from "./base/errors.ts";
import { compose, type Composed, type Extensions, type Outside } from "./compose.ts";
import { newThread } from "./core/sessions.ts";
import type { Adapter } from "./harness/adapter.ts";
import { createMaintenance } from "./harness/maintenance.ts";
import { HarnessUpdater } from "./harness/updates.ts";
import type { Host } from "./host.ts";
import { resumeAtReset } from "./jobs.ts";
import { deviceMethods, type HostMethodsNeeds, hostMethods, peerMethods, projectMethods, settingMethods } from "./rpc/host-methods.ts";
import { type Area, makeDispatch } from "./rpc/dispatch.ts";
import { talkMethods, threadMethods } from "./rpc/session-methods.ts";
import { createLocalExecutor, updateMethods } from "./rpc/update-methods.ts";
import type { Client } from "./server/client.ts";
import { PlayedAgent, testAdapter } from "./session/bench.ts";
import { HARNESSES } from "./store/wire.ts";

/** A whole host on a throwaway folder, whose agents the test plays. What it would ask of the machine is written down. */
export interface TestHost extends Composed {
  readonly folder: string;
  readonly events: Event[];
  /** What was asked of parts the test host only pretends to have. */
  readonly asked: string[];
  readonly agents: PlayedAgent[];
  /** The host's harness updater, so a test can await its background installers. */
  readonly harnessUpdater: HarnessUpdater;
  /** Changes how the next agents answer. */
  onConnect: (agent: PlayedAgent) => void;
  readonly add: (rest?: Partial<ThreadSummary>) => ThreadSummary;
  readonly client: (scopes?: readonly string[], device?: string | null) => Client & { gone: boolean };
  /** A call's result, or the refusal. */
  readonly call: (client: Client, method: string, params: unknown) => Promise<unknown>;
  readonly areas: Map<string, Area>;
  readonly close: () => Promise<void>;
}

export interface TestHostOptions {
  readonly adapters?: Partial<Record<Harness, Partial<Adapter>>>;
  readonly outside?: Partial<Outside>;
  readonly extensions?: Partial<Extensions>;
  readonly needs?: Partial<HostMethodsNeeds>;
  /** Another test host's data folder, to start on what it left. */
  readonly data?: string;
  /** A harness updater of the test's own, built on the finished host; the inert default finds and installs nothing. */
  readonly harnessUpdater?: (host: Host) => HarnessUpdater;
}

// No test reads the real Hex folders. One that wants Hex points this at a folder of its own.
process.env.HEX_APPLICATION_SUPPORT_DIR = join(tmpdir(), "m4code-test-no-hex");

const open = new Set<TestHost>();

/** Close every host a test made. */
export async function closeTestHosts(): Promise<void> {
  // Newest first: one started on another's data lets go of it before that one's folder is removed.
  for (const host of [...open].reverse()) await host.close();
}

export async function testHost(options: TestHostOptions = {}): Promise<TestHost> {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-host-")));
  const scope = Effect.runSync(Scope.make());
  const asked: string[] = [];
  const note = (words: string) => void asked.push(words);
  const agents: PlayedAgent[] = [];
  // Inert: no real CLI is ever found or asked about in a test host unless a test says so.
  const maintenance = createMaintenance({ fakeAgent: true, find: () => Effect.succeed(null) });
  const outside: Outside = {
    data: options.data ?? join(folder, "data"),
    hostName: "test host",
    machine: () => "desktop",
    fork: (effect) => void Effect.runFork(Effect.catchCause(effect, (cause) => Effect.logError("a background job broke", cause))),
    adapters: HARNESSES.map((harness) => testAdapter(harness, options.adapters?.[harness])),
    maintenance,
    probe: () => Effect.fail(failure("not asked in tests")),
    alone: (_harness, read) => read,
    complete: () => Effect.fail(failure("no model in tests")),
    fakeAgent: true,
    wakeLock: () => undefined,
    network: { address: () => null, port: () => null },
    terminalsOpen: () => false,
    unresumableTerminalsOpen: () => false,
    ...options.outside,
  };
  const made: { onConnect: (agent: PlayedAgent) => void } = { onConnect: () => undefined };
  const extend = (): Extensions => ({
    worktrees: {
      startIn: (at, name, base) => Effect.sync(() => (note(`worktree ${name} from ${base}`), join(at, name))),
      create: (at) => Effect.sync(() => (note("new worktree"), join(at, "new"))),
      removeIfMerged: (id) => Effect.sync(() => note(`remove if merged ${id}`)),
    },
    subagents: {
      silence: (ids) => note(`silence ${ids.join(" ")}`),
      targets: () => [],
      notifyBlocked: () => undefined,
      isStaleNotice: () => false,
      gatherReports: (message, queue) => ({ message, queue, taken: [] }),
      beginLive: () => true,
      notLive: () => true,
      readLive: () => undefined,
      isReport: () => false,
    },
    peers: { schedulePush: () => note("tell linked desktops"), recordChange: (path) => note(`changed ${path}`) },
    github: { observe: () => undefined, mentions: () => undefined, isViewed: () => false, defer: () => undefined, refresh: () => undefined },
    launch: {
      connect: (_how, emit) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const agent = new PlayedAgent(emit);
            made.onConnect(agent);
            agents.push(agent);
            return agent.connection;
          }),
          (connection) => connection.terminate,
        ),
      overrideServer: () => null,
      environment: () => Effect.succeed({}),
      block: () => Effect.succeed({ scratch: "/scratch", env: {}, wrap: (how) => Effect.succeed({ ...how, program: "block", args: [how.program, ...how.args] }) }),
      syncSkills: () => undefined,
      toolsOff: () => Effect.succeed([]),
      tools: () => Effect.succeed({ server: { command: "m4code", args: [], env: [], revision: "1" }, instructions: "" }),
      promptGuidance: () => "",
      subagentTargets: () => [],
    },
    workspace: {
      checkpoint: () => Effect.succeed(null),
      mainCheckout: () => Effect.succeed(null),
      isSameFolder: (a, b) => a === b,
      cancelChecks: () => undefined,
    },
    syncSkills: () => note("sync skills"),
    pushMcpConfig: () => undefined,
    ...options.extensions,
  });
  const composed = await Effect.runPromise(Scope.provide(compose(outside, extend), scope));
  const { host, usage, advice } = composed;
  // An inert harness updater by default: no CLI is ever found or installed in a test host unless a test says so.
  const harnessUpdater =
    options.harnessUpdater?.(host) ??
    new HarnessUpdater({
      maintenance: outside.maintenance,
      adapters: () => outside.adapters,
      configured: () => null,
      busyCount: () => 0,
      onChange: (entry) => host.updates.setHarness(entry),
      onRemoved: (harness) => host.updates.removeHarness(harness),
      getState: (harness) => host.updates.harnessState(harness),
      refreshHarnesses: () => undefined,
      fork: outside.fork,
      runInstaller: () => Effect.succeed({ ok: true, output: "" }),
    });
  const execute = createLocalExecutor(host, harnessUpdater);
  const needs: HostMethodsNeeds = {
    autostart: (on) => Effect.sync(() => note(`autostart ${on}`)),
    peers: {
      list: () => [],
      access: () => "full",
      link: (address, code, access) => Effect.sync(() => note(`link ${address} ${code} ${access}`)).pipe(Effect.flatMap(() => Effect.die("not in tests"))),
      unlink: (id) => Effect.sync(() => note(`unlink ${id}`)),
      setAccess: (id, access) => Effect.sync(() => note(`set access ${access} on ${id}`)),
      clientJoined: (clientId, name) => note(`client joined ${clientId} ${name}`),
      clientRemoved: () => false,
      removeClient: (clientId, name) => note(`remove client ${clientId} ${name}`),
      sync: Effect.sync(() => note("sync")),
      invite: () => Effect.die("not in tests"),
      shares: (path) => path === "scale",
      updatePeer: (id, action, options) =>
        Effect.sync(() =>
          note(`update ${action} on ${id}${options?.harness !== undefined ? ` ${options.harness}` : ""}${options?.target !== undefined ? ` ${options.target}` : ""}`),
        ).pipe(Effect.flatMap(() => Effect.die("not in tests"))),
    },
    ...options.needs,
  };
  const talk = talkMethods(host);
  const areas = new Map<string, Area>([
    ["threads", threadMethods(host, { resumeAtReset: (id, on) => resumeAtReset(host, id, on) })],
    ["message", talk],
    ["queue", talk],
    ["approval", talk],
    ["question", talk],
    ["host", hostMethods(host, needs)],
    ["projects", projectMethods(host)],
    ["settings", settingMethods(host, needs)],
    ["devices", deviceMethods(host, needs)],
    ["push", deviceMethods(host, needs)],
    ["peers", peerMethods(needs)],
    ["update", updateMethods(host, { peers: needs.peers, execute })],
    ["usage", usage.methods],
    ["intelligence", advice.methods],
  ]);
  const dispatch = makeDispatch(host.db, areas);
  const events: Event[] = [];
  host.events.subscribe(({ event }) => void events.push(structuredClone(event)));
  let clients = 0;
  const result: TestHost = Object.assign(made, {
    ...composed,
    folder,
    events,
    asked,
    agents,
    harnessUpdater,
    areas,
    add: (rest: Partial<ThreadSummary> = {}) => {
      const thread = { ...newThread(folder, null, "claude"), ...rest };
      host.db.insertThread(thread);
      return thread;
    },
    client: (scopes: readonly string[] = ["read", "write", "orchestrate"], device: string | null = null) => {
      const client = {
        connection: `socket-${++clients}`,
        identity: { device, scopes },
        subscriptions: new Set<string>(),
        appends: false,
        lazyImages: false,
        gone: false,
        isGone: (): boolean => client.gone,
      };
      return client;
    },
    call: (client: Client, method: string, params: unknown) =>
      Effect.runPromise(
        Effect.match(dispatch(client, method, params), { onFailure: (error: RpcError): unknown => error, onSuccess: (value) => value ?? null }),
      ),
    close: async () => {
      open.delete(result);
      await Effect.runPromise(host.sessions.stopAll(5_000));
      await Effect.runPromise(Scope.close(scope, Exit.void));
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  });
  open.add(result);
  return result;
}
