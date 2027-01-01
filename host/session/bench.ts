import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Duration, Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";

import type { Entry } from "@/protocol/Entry";
import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { NotifyKind } from "@/protocol/NotifyKind";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { at, text } from "../base/json.ts";
import { v7 as uuidv7 } from "../base/uuid.ts";
import type { AgentEvent, Connection, Launch } from "../harness/acp/connection.ts";
import { RequestError } from "../harness/acp/errors.ts";
import { type Adapter, DEFAULT_PROTOCOL, EMPTY_PLAN, type ProtocolHooks } from "../harness/adapter.ts";
import { sharedCapabilities } from "../harness/capabilities.ts";
import { NO_FILES } from "../platform/write-block.ts";
import { Db } from "../store/db.ts";
import { defaultSettings, type Settings } from "../store/settings.ts";
import { type SessionHandle } from "./handle.ts";
import type { SessionHost } from "./ports.ts";
import { startSession } from "./start.ts";

/** A place to run sessions in tests: a real database, a host that writes down what it is told, and an agent the test
 * plays. Time stands still until the test moves it. */

const TERMS = { url: "https://example.test", sentence: "For tests." };

export function testAdapter(harness: Harness, rest: Partial<Adapter> = {}, protocol: Partial<ProtocolHooks> = {}): Adapter {
  return {
    harness,
    name: { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity", vibe: "Vibe" }[harness],
    installer: "claude",
    serverName: "test-acp",
    server: Effect.succeed({ program: "agent", args: [] }),
    reopen: "load",
    probeEachModel: false,
    deleteModelSession: false,
    prepare: () => Effect.succeed(EMPTY_PLAN),
    files: () => NO_FILES,
    ownSandbox: null,
    configureMcp: (_tools, plan) => Effect.succeed(plan),
    launchArgs: () => [],
    modes: { "read-only": { native: "plan" }, auto: { native: "auto" }, "full-access": { native: "bypassPermissions" }, aliases: {} },
    discover: () => Effect.succeed(null),
    customPath: false,
    probeEnv: () => Effect.succeed([]),
    configRoot: (home) => home,
    globalSkills: (home) => home,
    projectSkills: "",
    resetCommands: ["clear"],
    worktree: { canResume: () => Effect.succeed(true), followed: null },
    protocol: { ...DEFAULT_PROTOCOL, liveSteering: () => "sessionSteering", ...protocol },
    signIn: { program: "agent", locate: () => Effect.succeed(null), args: [], status: null, logoutArgs: [], sessionHint: "Sign in, then retry the session.", runHint: "Sign in first." },
    usage: null,
    textGeneration: () => Effect.succeed({ env: [], args: [], meta: null }),
    probeSessionMeta: null,
    copiesSkills: false,
    capabilities: sharedCapabilities(TERMS),
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: false,
    steeringReason: null,
    mcpOff: [],
    provider: null,
    ...rest,
  };
}

interface Asked {
  readonly method: string;
  readonly params: unknown;
  readonly answer: (result: unknown) => void;
  readonly refuse: (message: string) => void;
}

/** The agent's side of one connection. Requests other than prompts and steers answer themselves. */
export class PlayedAgent {
  readonly prompts: Asked[] = [];
  readonly steers: Asked[] = [];
  readonly others: Asked[] = [];
  readonly notified: { method: string; params: unknown }[] = [];
  readonly answered: { id: unknown; result: unknown }[] = [];
  readonly emit: (event: AgentEvent) => void;
  terminated = false;
  /** What a request answers with, or an error to refuse it with. */
  replies: Record<string, unknown> = {
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    "session/new": { sessionId: "s1" },
    "session/load": {},
  };

  constructor(emit: (event: AgentEvent) => void) {
    this.emit = emit;
  }

  readonly connection: Connection = {
    request: (method, params) =>
      Effect.callback<unknown, RequestError>((resume) => {
        const asked: Asked = {
          method,
          params,
          answer: (result) => resume(Effect.succeed(result)),
          refuse: (message) => resume(Effect.fail(new RequestError({ message }))),
        };
        if (method === "session/prompt") this.prompts.push(asked);
        else if (method === "_session/steering") this.steers.push(asked);
        else {
          this.others.push(asked);
          const reply = this.replies[method] ?? {};
          if (reply instanceof Error) asked.refuse(reply.message);
          else if (reply !== HANGS) asked.answer(reply);
        }
      }),
    notify: (method, params) => void this.notified.push({ method, params }),
    respond: (id, result) => void this.answered.push({ id, result }),
    terminate: Effect.sync(() => {
      this.terminated = true;
    }),
  };

  update(update: object, sessionId = "s1"): void {
    this.emit({ type: "update", sessionId, update });
  }

  says(words: string): void {
    this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } });
  }

  /** The text of the prompt with this number, all its blocks. */
  promptText(index: number): string {
    const blocks = at(this.prompts[index]?.params, "prompt");
    return Array.isArray(blocks) ? blocks.map((block) => text(at(block, "text")) ?? "").join("") : "";
  }

  get cancels(): number {
    return this.notified.filter((note) => note.method === "session/cancel").length;
  }
}

/** A request that never gets its answer. */
export const HANGS = Symbol("hangs");

export interface Bench {
  readonly db: Db;
  readonly host: SessionHost;
  readonly published: Event[];
  readonly notified: { threadId: string; title: string; body: string; kind: NotifyKind }[];
  /** Threads with a steered message their agent has taken no step since. */
  readonly unheard: Set<string>;
  readonly calls: string[];
  readonly agents: PlayedAgent[];
  /** How each agent was started. */
  readonly launched: Launch[];
  settings: Settings;
  /** Changes how the next agents answer. */
  onConnect: (agent: PlayedAgent) => void;
  readonly add: (rest?: Partial<ThreadSummary>) => ThreadSummary;
  readonly session: (threadId: string) => SessionHandle;
  readonly send: (threadId: string, text: string, rest?: Partial<QueuedMessage> & { steer?: boolean }) => QueuedMessage;
  /** The agent running now. */
  readonly agent: PlayedAgent;
  readonly status: (threadId: string) => ThreadStatus | undefined;
  readonly entries: (threadId: string) => Entry[];
  readonly statuses: (threadId: string) => string[];
  /** Let everything that can happen now happen. */
  readonly settle: () => Promise<void>;
  /** Move the clock, and let what was due happen. */
  readonly pass: (time: Duration.Input) => Promise<void>;
}

const message = (words: string, rest: Partial<QueuedMessage> = {}): QueuedMessage => ({ id: uuidv7(), text: words, attachments: [], createdAt: 0, ...rest });

export function makeBench(adapter: Adapter, override: Partial<SessionHost> = {}): Bench & { readonly close: () => Promise<void> } {
  const folder = mkdtempSync(join(tmpdir(), "m4code-session-"));
  const db = Db.open(join(folder, "state.sqlite"));
  const runtime = ManagedRuntime.make(TestClock.layer());
  const sessions = new Map<string, SessionHandle>();
  const held = new Map<string, number>();
  const calls: string[] = [];
  const note = (name: string) => (threadId: string) => void calls.push(`${name} ${threadId}`);
  const bench = {
    db,
    published: [] as Event[],
    notified: [] as Bench["notified"],
    unheard: new Set<string>(),
    calls,
    agents: [] as PlayedAgent[],
    launched: [] as Launch[],
    settings: defaultSettings(),
    onConnect: (_agent: PlayedAgent) => undefined as void,
    get agent(): PlayedAgent {
      const agent = this.agents.at(-1);
      if (agent === undefined) throw new Error("No agent was started.");
      return agent;
    },
  };
  const publish = (event: Event) => void bench.published.push(structuredClone(event));
  const row = (threadId: string) => {
    const thread = db.thread(threadId);
    if (thread !== null) publish({ type: "thread", seq: 0, thread });
  };
  const host: SessionHost = {
    fork: (effect) => void runtime.runFork(effect),
    db,
    settings: () => bench.settings,
    editSettings: (change) => {
      change(bench.settings);
      return null;
    },
    adapter: (harness) => (harness === adapter.harness ? adapter : testAdapter(harness)),
    recheckSignIn: note("recheckSignIn"),
    publishThread: publish,
    publishRow: row,
    publishNew: (thread) => publish({ type: "thread", seq: 0, thread }),
    publishStoredState: note("publishStoredState"),
    notify: (threadId, title, body, kind) => void bench.notified.push({ threadId, title, body, kind }),
    clearHeld: (threadId) => void calls.push(`clearHeld ${threadId}`),
    setCurrentStep: () => undefined,
    setLiveState: () => undefined,
    setUnheard: (threadId, unheard) => {
      if (unheard) bench.unheard.add(threadId);
      else bench.unheard.delete(threadId);
    },
    setCacheDeadline: () => undefined,
    maybeTitle: note("maybeTitle"),
    newThread: (cwd, projectId, harness) => newRow({ cwd, projectId, harness }),
    sessions: {
      closing: false,
      start: (threadId) => {
        const running = sessions.get(threadId) ?? startSession(host, threadId, false);
        sessions.set(threadId, running);
        return running;
      },
      retire: (threadId, last) => {
        const result = last();
        sessions.delete(threadId);
        return result;
      },
      startQueuedHandoff: (threadId, queued) => void calls.push(`handoff ${threadId} ${queued.id}`),
    },
    queue: {
      held: (threadId) => (held.get(threadId) ?? 0) > 0,
      release: (threadId) => void held.set(threadId, Math.max((held.get(threadId) ?? 0) - 1, 0)),
      clear: (threadId) => void held.delete(threadId),
      noteSend: () => undefined,
    },
    launch: {
      connect: (how, emit) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            bench.launched.push(how);
            const agent = new PlayedAgent(emit);
            bench.onConnect(agent);
            bench.agents.push(agent);
            return agent.connection;
          }),
          (connection) => connection.terminate,
        ),
      block: () => Effect.succeed({ scratch: "/scratch", env: {}, wrap: (how) => Effect.succeed({ ...how, program: "block", args: [how.program, ...how.args] }) }),
      overrideServer: () => null,
      environment: () => Effect.succeed({}),
      syncSkills: () => undefined,
      toolsOff: () => Effect.succeed([]),
      tools: () => Effect.succeed({ server: { command: "m4code", args: [], env: [], revision: "1" }, instructions: "Use the tools." }),
      promptGuidance: () => "guidance",
      subagentTargets: () => [],
    },
    github: { observe: () => undefined, mentions: () => undefined, isViewed: () => false, defer: note("defer"), refresh: () => void calls.push("refresh") },
    subagents: {
      notifyBlocked: (child) => void calls.push(`blocked ${child.id}`),
      isStaleNotice: () => false,
      gatherReports: (first, queue) => ({ message: first, queue, taken: [] }),
      beginLive: () => true,
      notLive: () => true,
      readLive: () => undefined,
      isReport: () => false,
    },
    usage: {
      recordRateLimit: (harness, kind, utilization, resetsAt) => void calls.push(`rate ${harness} ${kind} ${utilization} ${resetsAt}`),
      limits: () => ({ five_hour: null, seven_day: null }),
      paceWindows: () => [],
      peers: () => [],
      refreshAfterTurn: () => undefined,
      applyLimitPolicy: note("limitPolicy"),
    },
    insight: { record: () => undefined, rewound: () => undefined, measuredMinutes: () => null },
    workspace: {
      checkpoint: () => Effect.succeed("refs/test"),
      mainCheckout: (cwd) => Effect.succeed(cwd),
      isSameFolder: (a, b) => a === b,
      attachment: (id) => Effect.succeed({ type: "resource_link", name: id }),
      cancelChecks: note("cancelChecks"),
    },
    ...override,
  };
  const newRow = (rest: Partial<ThreadSummary>): ThreadSummary => ({
    id: uuidv7(),
    projectId: null,
    cwd: "/repo",
    title: "New session",
    harness: adapter.harness,
    model: null,
    effort: null,
    permission: null,
    status: "stopped",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
    lastVisitedAt: 0,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    position: null,
    native: false,
    ...rest,
  });
  const result = Object.assign(bench, {
    host,
    add: (rest: Partial<ThreadSummary> = {}) => {
      const thread = newRow(rest);
      db.insertThread(thread);
      return thread;
    },
    session: (threadId: string) => host.sessions.start(threadId),
    send: (threadId: string, words: string, { steer = false, ...rest }: Partial<QueuedMessage> & { steer?: boolean } = {}) => {
      const sent = message(words, rest);
      host.sessions.start(threadId).send({ type: "send", message: sent, steer });
      return sent;
    },
    status: (threadId: string) => db.thread(threadId)?.status,
    entries: (threadId: string) => db.entries(threadId),
    statuses: (threadId: string) => {
      const seen = bench.published.flatMap((event) => (event.type === "thread" && event.thread.id === threadId ? [event.thread.status] : []));
      return seen.filter((status, index) => status !== seen[index - 1]);
    },
    settle: async () => {
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    },
    pass: async (time: Duration.Input) => {
      await runtime.runPromise(TestClock.adjust(time));
      await result.settle();
    },
    close: async () => {
      await Promise.all([...sessions.values()].map((session) => runtime.runPromise(session.stop())));
      await runtime.dispose();
      db.close();
      rmSync(folder, { recursive: true, force: true });
    },
  });
  return result;
}

/** Run one session to its agent, for `beforeAll`: a process's first takes longer to start than `settle` waits. */
export async function warmBench(): Promise<void> {
  const bench = makeBench(testAdapter("claude"));
  bench.send(bench.add().id, "warm up");
  while (bench.agents.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await bench.close();
}

/** A file's first session loads the session module and starts its agent; on a busy machine that can pass the default
 * hook timeout. Pass this as `beforeAll(warmBench, WARM_BENCH_TIMEOUT)`. */
export const WARM_BENCH_TIMEOUT = 60_000;
