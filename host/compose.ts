import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Effect, type Scope } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { MachineKind } from "@/protocol/MachineKind";

import { v7 } from "./base/uuid.ts";
import { Attachments } from "./core/attachments.ts";
import { EventBus } from "./core/events.ts";
import { Folders } from "./core/folders.ts";
import { Harnesses, type HarnessesNeeds } from "./core/harnesses.ts";
import { PlaceLocks, QueueHoldCounts, WatchedSends } from "./core/holds.ts";
import { LiveSessions } from "./core/live.ts";
import { Notifier } from "./core/notify.ts";
import { PeerBook } from "./core/peer-book.ts";
import { Presence } from "./core/presence.ts";
import { HOST_STOPPED, isBusy, isSubagent, newThread, Sessions } from "./core/sessions.ts";
import { SettingsService } from "./core/settings.ts";
import { Titles } from "./core/titles.ts";
import { UpdateController } from "./core/updates.ts";
import type { Adapter } from "./harness/adapter.ts";
import { createMaintenance } from "./harness/maintenance.ts";
import { Thread } from "./harness/thread/thread.ts";
import type { Host, Network, Peers, Subagents, Worktrees } from "./host.ts";
import { SubagentTools } from "./agents/subagents.ts";
import { Advice } from "./insight/advice.ts";
import { Observations } from "./insight/observations.ts";
import { applyLimitPolicy, resumes } from "./jobs.ts";
import { push } from "./push.ts";
import { Auth } from "./server/auth.ts";
import { markResumeOnStartup, requeueUnsent } from "./session/queue-state.ts";
import type { GithubSupport, LaunchSupport, SessionHost, SubagentSupport, WorkspaceSupport } from "./session/ports.ts";
import { startSession } from "./session/start.ts";
import { Db } from "./store/db.ts";
import { executablePath } from "./store/settings.ts";
import type { StoredWindow } from "./store/usage.ts";
import { startQueuedHandoff } from "./threads/move.ts";
import { Usage, type UsageNeeds } from "./usage/usage.ts";

/** What the host is told from outside: who it is, and the agents and the machine it works with. */
export interface Outside {
  readonly data: string;
  readonly hostName: string;
  readonly machine: () => MachineKind | null;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  readonly adapters: readonly Adapter[];
  readonly probe: HarnessesNeeds["probe"];
  /** The one maintenance this host shares: its sign-in readings fill `HarnessInfo.signedOut` and its cache they reuse. */
  readonly maintenance: ReturnType<typeof createMaintenance>;
  readonly alone: UsageNeeds["alone"];
  readonly complete: Host["complete"];
  /** A test host's agent stands in for every harness. */
  readonly fakeAgent: boolean;
  /** The settings were saved, and with them whether the computer may be kept awake. */
  readonly wakeLock: () => void;
  readonly network: Network;
  readonly terminalsOpen: () => boolean;
  readonly unresumableTerminalsOpen: () => boolean;
}

/** The parts that need the whole host, made once it stands. */
export interface Extensions {
  readonly worktrees: Worktrees;
  /** Stands in for m4code's own subagent tools, in a test. */
  readonly subagents?: (Subagents &
    SubagentSupport & {
      readonly targets: UsageNeeds["targets"];
      readonly hasPendingReport?: (parentId: string) => boolean;
    }) | undefined;
  readonly peers: Peers & { readonly recordChange: (path: string, value: unknown) => void };
  readonly github: GithubSupport;
  readonly launch: LaunchSupport;
  readonly workspace: Omit<WorkspaceSupport, "attachment">;
  readonly syncSkills: Host["syncSkills"];
  /** Push live MCP config (targets, off) to every running session's server. */
  readonly pushMcpConfig: () => void;
}

/** The extensions, with what `compose` supplies itself filled in. */
type Parts = Extensions & { readonly subagents: NonNullable<Extensions["subagents"]> };

export interface Composed {
  readonly host: Host;
  readonly usage: Usage;
  readonly advice: Advice;
  readonly observations: Observations;
}

/**
 * Open the data folder and put the host's parts together. Nothing runs yet: `extend` gets the finished host and answers
 * with the parts that need all of it.
 */
export const compose = (outside: Outside, extend: (composed: Composed) => Extensions): Effect.Effect<Composed, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { data, fork } = outside;
    mkdirSync(join(data, "blobs"), { recursive: true });
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => Db.open(Db.path(data))),
      (opened) => Effect.sync(() => opened.close()),
    );
    db.releaseAllCommands();
    recover(db);

    const adapters = new Map(outside.adapters.map((adapter) => [adapter.harness, adapter]));
    const adapter: Host["adapter"] = (harness) => {
      const found = adapters.get(harness);
      if (found === undefined) throw new Error(`There is no adapter for ${harness}.`);
      return found;
    };
    // The parts made last are looked up when they are used, never while the host is put together.
    let made: Parts | null = null;
    const later = (): Parts => {
      if (made === null) throw new Error("The host is still being put together.");
      return made;
    };

    const events = new EventBus();
    const settings: SettingsService = new SettingsService(db, {
      publish: (event) => events.publish(event),
      wakeLock: outside.wakeLock,
      recordChange: (path, value) => later().peers.recordChange(path, value),
      harnessesChanged: () => harnesses.refresh(),
      mcpConfigChanged: () => later().pushMcpConfig(),
    });
    const presence: Presence = new Presence(() => later().github.refresh());
    const live: LiveSessions = new LiveSessions(db, events, (thread) => resumes({ db, settings }, thread));
    const harnesses: Harnesses = new Harnesses({
      adapters: outside.adapters,
      settings,
      publish: (event) => events.publish(event),
      fork,
      probe: outside.probe,
      signIn: {
        reading: (adapter) => outside.maintenance.authReading(adapter, executablePath(settings.current, adapter.harness)),
        last: (harness) => outside.maintenance.lastReading(harness),
        forget: (harness) => outside.maintenance.invalidate(harness),
      },
      fakeAgent: outside.fakeAgent,
    });
    const sessions: Sessions = new Sessions({
      db,
      live,
      fork,
      terminalsOpen: outside.terminalsOpen,
      unresumableTerminalsOpen: outside.unresumableTerminalsOpen,
      autoResumeOnStartup: () => settings.current.auto_resume_on_startup,
      spawn: (threadId, ahead) => startSession(sessionHost, threadId, ahead),
    });
    const observations = new Observations(db);
    const advice = new Advice({ db, settings, live, observations, agents: () => harnesses.atOnce, nameOf: (harness) => adapter(harness).name });
    const observed = (harness: Adapter["harness"], before: readonly StoredWindow[]) => observations.attribute(harness, before);
    const usage = new Usage({
      db,
      settings,
      harnesses,
      adapter,
      publish: (event) => events.publish(event),
      fork,
      alone: outside.alone,
      observed,
      targets: (harness) => later().subagents.targets(harness),
      fakeAgent: outside.fakeAgent,
    });
    const environmentId = environmentIdOf(db);
    const titles = new Titles({
      db,
      settings: () => settings.current,
      fork,
      publishRow: (id) => live.publishRow(id),
      titlePending: (id, pending) => live.setTitlePending(id, pending),
      rename: (id, title, fromPrompt) => sessions.tellRunning(id, { type: "rename", title, fromPrompt }),
      complete: (model, system, prompt) => outside.complete(model, system, prompt, 45_000),
    });
    const notifier = new Notifier({
      db,
      events,
      presence,
      settings: () => settings.current,
      push: (news) => {
        if (db.pushSubscriptions().length === 0) return false;
        fork(push(db, environmentId, news));
        return true;
      },
      fork,
      hasPendingReport: (parentId) => made?.subagents?.hasPendingReport?.(parentId) ?? false,
    });

    const host: Host = {
      data,
      environmentId,
      hostName: outside.hostName,
      get machine() {
        return outside.machine();
      },
      fork,
      db,
      events,
      settings,
      live,
      sessions,
      presence,
      folders: new Folders(db, data),
      attachments: new Attachments(db, data),
      titles,
      harnesses,
      notifier,
      holds: new QueueHoldCounts(),
      sends: new WatchedSends(),
      places: new PlaceLocks(),
      peerBook: new PeerBook((id) => db.peer(id) !== null),
      auth: new Auth(db),
      updates: new UpdateController({ events, onChanged: () => later().peers.schedulePush() }),
      adapter,
      complete: outside.complete,
      network: outside.network,
      insight: {
        fitEffort: (harness, model, effort) => advice.fitEffort(harness, model, effort),
        bust: (id, reason) => advice.bust(id, reason),
        suggests: () => advice.suggests,
      },
      get worktrees() {
        return later().worktrees;
      },
      get subagents() {
        return later().subagents;
      },
      get peers() {
        return later().peers;
      },
      syncSkills: (extra) => later().syncSkills(extra),
      usageWindows: () => usage.windows(),
    };
    const sessionHost: SessionHost = {
      fork,
      db,
      settings: () => settings.current,
      editSettings: (change) => settings.edit(change),
      adapter,
      /** A request was turned away for authentication: drop the cached sign-in reading, read it again and republish. */
      recheckSignIn: (harness) => harnesses.recheckSignIn(harness),
      publishThread: (event, id) => events.publishThread(event, id),
      publishRow: (id) => void live.publishRow(id),
      publishNew: (thread) => live.publishNew(thread),
      publishStoredState: (id) => live.publishState(id),
      notify: (threadId, title, body, kind) => notifier.notify({ threadId, title, body, kind }),
      clearHeld: (threadId) => notifier.clearHeld(threadId),
      setCurrentStep: (id, step) => live.setStep(id, step),
      setUnheard: (id, unheard) => live.setUnheard(id, unheard),
      setLiveState: (id, state) => live.setState(id, state),
      setCacheDeadline: (id, deadline) => live.setCacheDeadline(id, deadline),
      maybeTitle: (id, prompt) => titles.fromPrompt(id, prompt),
      newThread: (folder, projectId, harness) => newThread(folder, projectId, harness),
      sessions: {
        get closing() {
          return sessions.closing;
        },
        start: (id) => sessions.start(id),
        retire: (id, last) => sessions.retire(id, last),
        startQueuedHandoff: (id, message) => startQueuedHandoff(host, id, message),
      },
      queue: {
        held: (id) => host.holds.held(id),
        release: (id) => host.holds.release(id),
        clear: (id) => host.holds.clear(id),
        noteSend: (messageId, index) => host.sends.note(messageId, index),
      },
      get launch() {
        return later().launch;
      },
      get github() {
        return later().github;
      },
      get subagents() {
        return later().subagents;
      },
      usage: {
        recordRateLimit: (harness, kind, utilization, resetsAt) => usage.recordRateLimit(harness, kind, utilization, resetsAt),
        limits: (harness, model) => usage.limits(harness, model),
        paceWindows: (harness, model) => usage.paceWindows(harness, model),
        peers: (harness, now) => usage.peers(harness, now),
        refreshAfterTurn: (harness) => usage.refreshAfterTurn(harness),
        applyLimitPolicy: (id) => applyLimitPolicy(host, id),
      },
      insight: {
        record: (turn) => {
          const thread = db.thread(turn.threadId);
          if (thread !== null && advice.suggests) observations.record(thread, turn);
        },
        rewound: (id, length) => observations.rewound(id, length),
        measuredMinutes: (thread) => observations.measuredMinutes(thread),
      },
      get workspace() {
        return { ...later().workspace, attachment: (id: string, threadId: string) => host.attachments.block(id, threadId) };
      },
    };
    const composed: Composed = { host, usage, advice, observations };
    const parts = extend(composed);
    made = { ...parts, subagents: parts.subagents ?? new SubagentTools(host) };
    return composed;
  });

function environmentIdOf(db: Db): string {
  const known = db.setting("host", "environmentId");
  if (typeof known === "string") return known;
  const id = v7();
  db.setSetting("host", "environmentId", id);
  return id;
}

function settleNotices(db: Db, threadId: string): void {
  const thread = new Thread();
  thread.entries = db.entries(threadId);
  const changed = thread.settleNotices().map((at): [number, Entry] => [at, thread.entries[at] as Entry]);
  if (changed.length > 0) db.saveEntries(threadId, changed, thread.entries.length);
}

/**
 * What the last host left unfinished: turns that ran end as interrupted, and their sessions say so. Nothing is sent again,
 * since the agent had the prompt. A message still being got ready for its agent had not, and goes back to the queue.
 */
export function recover(db: Db): void {
  for (const id of db.threadsWithOpeningTurn()) requeueUnsent(db, id);
  // Operations run beside turns, so no run of their own says they were cut off: their notices do.
  const active = db.busyOrIdleThreads();
  for (const thread of active) if (isBusy(thread.status)) settleNotices(db, thread.id);
  const interrupted = new Set<string>();
  for (const [run, threadId] of db.interruptedRuns()) {
    const thread = db.thread(threadId);
    db.endRun(run, "interrupted", null, ["host_stopped", "The host stopped during this turn."]);
    db.setStatus(threadId, "stopped", HOST_STOPPED, false);
    interrupted.add(threadId);
    if (thread !== null && thread.closedAt === null && !isSubagent(thread)) markResumeOnStartup(db, threadId);
  }
  for (const thread of active) {
    if (!interrupted.has(thread.id)) db.setStatus(thread.id, "stopped", null, false);
  }
}
