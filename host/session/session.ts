import { isDeepStrictEqual } from "node:util";

import { Clock, Deferred, Effect, Fiber } from "effect";

import type { Checkpoint } from "@/protocol/Checkpoint";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { Permission } from "@/protocol/Permission";
import type { PermissionOption } from "@/protocol/PermissionOption";
import type { PlanItem } from "@/protocol/PlanItem";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { at, count, list, text } from "../base/json.ts";
import type { OneShot } from "../base/one-shot.ts";
import { firstChars } from "../base/text.ts";
import { v7 as uuidv7 } from "../base/uuid.ts";
import { HOST_STOPPED, isFromParent, isSubagent, resumesOnStartup } from "../core/sessions.ts";
import { type AgentEvent, sessionOf } from "../harness/acp/connection.ts";
import { cancel, decline, parseElicitation } from "../harness/acp/elicitation.ts";
import { authenticationRequired } from "../harness/acp/errors.ts";
import { permissionOutcome } from "../harness/acp/messages.ts";
import type { Adapter } from "../harness/adapter.ts";
import { allows } from "../harness/capabilities.ts";
import { cacheMinutes, callNews, type CompactionNews, compactionNews, MIN_IDLE_TOKENS } from "../harness/compaction.ts";
import { isFolder } from "../git/repository.ts";
import { worktreeDigest } from "../git/snapshot.ts";
import { usageLimitMessage } from "../harness/limits/message.ts";
import type { PaceNudge } from "../harness/limits/pace.ts";
import { RunwayTracker } from "../harness/limits/runway.ts";
import { transcriptOf } from "../harness/thread/entry.ts";
import { handoffPrompt, isHiddenPrompt } from "../harness/thread/prompt.ts";
import { Thread } from "../harness/thread/thread.ts";
import { cacheReads, parseTurnUsage } from "../harness/thread/usage.ts";
import { isOwnTool } from "../mcp/tool-names.ts";
import { harnessModels, hasCloseNudges } from "../store/settings.ts";
import { loopNudgePrompt, VERIFY_NUDGE_PROMPT } from "./loop-monitor.ts";
import { Agent, type AgentNews } from "./agent.ts";
import { LIVE_BRIEF } from "./brief.ts";
import { NativeChildren } from "./children.ts";
import type { Asker, SessionCommand, SessionMailbox } from "./handle.ts";
import { Owed } from "./owed.ts";
import { parseProfile, type SessionHost } from "./ports.ts";
import { type LoopNudge, Prompting, resetsContext } from "./prompting.ts";
import { Questions } from "./questions.ts";
import { clearResumeOnStartup, forgetOpening, isParked, markResumeOnStartup, queueStopped, rememberOpening, setQueueStopped } from "./queue-state.ts";
import { answerMessage, automaticOutcome, currentStepOf, decideSteer, isNativeWorktreeTool, isNewWork, isUnsettled, promptText } from "./rules.ts";

/** How long an agent gets to end a turn it was told to stop. */
const STOP_PATIENCE = 10_000;
/** How often a running turn looks at the stored usage windows. */
const LIMITS_TICK = 60_000;
/** How long entry changes gather before they go out. An agent streams a reply in tens of chunks a second; each entry
 * that changed is published once per interval, with its whole text, instead of once per chunk. */
const PUBLISH_INTERVAL = 40;
const SAVE_INTERVAL = 250;
/** How long an agent that resumed after its prompt answered must go quiet once it has closed its step before its turn
 * counts as over. */
const RESUMED_QUIET = 3_000;
/** A step that never sends its closing mark ends after this much silence with no tool running. */
const SILENCE_LIMIT = 60_000;
/** A lost tool completion must not keep a session working forever. Silence counts from the last update, so a long turn
 * that is still making progress stays open. */
const HOLD_LIMIT = 30 * 60_000;
/** How long before the prompt cache expires an idle session is compacted. */
const IDLE_MARGIN = 30_000;
/** From this many tokens, a cache that expired makes the next message expensive enough to suggest a fresh session. */
const COLD_PIVOT_TOKENS = 50_000;
/** What a request answers with once the agent's pipes are gone: the transport died, not the turn. */
const AGENT_GONE = "the agent stopped";
const BRIEF_CHARS = 24_000;
/** Enough of a compact command's reply to recognize a provider limit in it. */
const COMPACT_REPLY_CHARS = 4_096;
const NEW_SESSION = "New session";
const BUSY: readonly ThreadStatus[] = ["working", "starting", "needsYou"];
const isFollowUp = (message: QueuedMessage | undefined) => message?.origin?.kind === "steer" || message?.origin?.kind === "answer";
const samePlan = (a: readonly PlanItem[], b: readonly PlanItem[]) =>
  a.length === b.length && a.every((item, i) => item.text === b[i]?.text && item.status === b[i]?.status);

/**
 * A turn whose prompt answered while the agent still had work going, kept open until that work settles, so the session
 * is not shown, or announced, as finished while the agent goes on. agy ends its prompt when it moves a slow command to
 * the background and resumes once it is done; agy and Claude Code also start turns of their own, with no prompt asking.
 */
interface Hold {
  /** The prompt's answer, applied when the hold lets go. */
  readonly result: unknown;
  /** Tools from this entry on must have settled before the hold lets go. */
  readonly from: number;
  /** When the agent last sent anything. */
  heard: number;
  /** Whether the last thing the agent sent closes a step. */
  closed: boolean;
}

interface Turn {
  readonly run: number;
  generation: number;
  /** The first entry this turn added: its message, or the first thing the agent wrote unprompted. */
  readonly from: number;
  /** A regular prompt may be invisible in the transcript, as after a worktree switch. */
  prompted: boolean;
  /** Only a new context reading can trigger token compaction. A native compaction consumes it. */
  contextUpdated: boolean;
  hold: Hold | null;
  /** A command that leaves the context alone (`/context`) pauses the idle compaction timer instead of clearing it. */
  pausedIdle: number | null;
  /** A permission request m4code refused this turn, whose refusal may have ended it: the notice and the parent's
   * report name it, instead of a bare "Stopped.". */
  refused: string | null;
}

interface Compaction {
  readonly at: number;
  automatic: boolean;
  /** Why m4code started an automatic one. */
  reason: string | null;
  /** Started by the agent mid-turn rather than by a compact command, so it ends on the agent's own signal and the turn's
   * reply is not swallowed as a summary. */
  readonly native: boolean;
  reply: string;
  /** Why the agent said its compaction failed, when the turn around it still ends normally. */
  failure: string | null;
  /** The tool call an agent shows its compaction as, whose update ends it. */
  call: string | null;
}

type Outcome = { readonly value: unknown } | { readonly error: string; readonly limited: boolean };
type RestartOutcome = { readonly type: "done" } | { readonly type: "failed" };

/** A change waiting for a fresh agent: one that knows the model, or one started inside or outside the write block. */
interface PendingSwitch {
  model: string | null;
  effort: string | null;
  readonly previousModel: string | null;
  readonly previousEffort: string | null;
  /** The agent has to start again to be held to its project, or let out, in this permission. */
  readonly block?: { readonly permission: Permission | null };
}

/** One session: it owns the agent and the conversation, takes commands from the host, and tells clients what changed. */
export class Session {
  readonly #host: SessionHost;
  readonly #id: string;
  readonly #adapter: Adapter;
  readonly #mailbox: SessionMailbox;
  readonly #now: () => number;
  readonly #thread = new Thread();
  #agent: Agent;
  /** A model the running agent does not know, to apply by restarting it when it is free. */
  #pendingSwitch: PendingSwitch | null = null;
  readonly #children: NativeChildren;
  readonly #questions: Questions;
  readonly #prompting = new Prompting();
  readonly #runway = new RunwayTracker();
  readonly #owed: Owed;
  /** How the user messages that did not come from the composer arrived, by entry. */
  readonly #origins = new Map<number, EntryOrigin>();
  #folder: string;
  #queue: QueuedMessage[];
  #turn: Turn | null = null;
  #turnStartedAt: number | null = null;
  #compaction: Compaction | null = null;
  /** The compaction command in flight was started by m4code while idle, not by the user. */
  #automaticCompaction = false;
  /** What the user sees of each message steered into the running turn, by the text the agent got. */
  readonly #steeredWords = new Map<string, string>();
  /** Reports steered into the running turn that the agent has not been seen to take up: whether it did anything since. */
  #unread: { readonly message: QueuedMessage; heard: boolean }[] = [];
  #brief: { readonly reply: OneShot<string>; text: string } | null = null;
  #cacheDeadline: number | null = null;
  #reportedMinutes: number | null = null;
  /** Kept with the turns that add them and reread after a rewind, so comparing states costs no query. */
  #checkpoints: Checkpoint[];
  /** HEAD + worktree digest at the last checkpoint taken here, and the folder it was taken in: a turn that starts with
   * the same digest reuses that checkpoint's snapshot instead of taking another. */
  #checkpointDigest: { readonly folder: string; readonly digest: string } | null = null;
  #spans: TurnSpan[];
  #lastState: ThreadState | null = null;
  /** Something other than the conversation's text may have changed since the last published state. */
  #stateStale = true;
  /** The conversation changed since the row's last activity was written. */
  #active = false;
  /** Bumped for every turn, so a prompt's answer can be matched against the turn that is current now. */
  #generation = 0;
  /** A prompt answered on dead pipes: the exit that follows ends this session, and nothing can be sent until it has. */
  #gone = false;
  /** The agent is gone for good: the session ends, and the next send starts a fresh one. */
  #finished = false;
  /** The adapter started since the last turn: the next turn records it as its first tool call. */
  #startedAdapter = false;
  /** The running turn was cancelled by a steer, so its end sends the steered message at once. */
  #steerRestarting = false;
  /** The user stopped the running turn, however the agent reports its end. */
  #interrupted = false;
  /** A finished turn whose announcement waits for a queue hold: a switch or handoff may carry the session on instead. */
  #heldAnnounce: { readonly turn: Turn; readonly regular: boolean } | null = null;

  // When things are due, on the session's clock.
  #publishDue: number | null = null;
  #saveDue: number | null = null;
  #limitsDue: number | null = null;
  #idleDue: number | null = null;
  /** When the turn the user stopped has to be over. */
  #stopDue: { readonly at: number; readonly turn: Turn } | null = null;

  /** The session as the store has it, with no agent yet. */
  constructor(host: SessionHost, summary: ThreadSummary, mailbox: SessionMailbox, clock: Clock.Clock) {
    const { id } = summary;
    this.#host = host;
    this.#id = id;
    this.#adapter = host.adapter(summary.harness);
    this.#mailbox = mailbox;
    this.#now = () => clock.currentTimeMillisUnsafe();
    this.#folder = summary.cwd;
    const stored = host.db.threadEntries(id);
    this.#thread.entries = stored.entries;
    const settled = this.#thread.settleNotices();
    this.#owed = new Owed(this.#thread.entries.length);
    for (const at of settled) this.#owed.changed(at);
    for (const [index, origin] of stored.origins.entries()) if (origin !== null) this.#origins.set(index, origin);
    this.#queue = host.db.queued(id);
    this.#checkpoints = host.db.checkpoints(id);
    this.#spans = host.db.turnSpans(id);
    this.#agent = this.#newAgent();
    this.#questions = new Questions((request, reply) => this.#agent.connection?.respond(request, reply));
    this.#children = new NativeChildren({
      host,
      id,
      adapter: this.#adapter,
      folder: () => this.#folder,
      thread: this.#thread,
      changed: (index) => this.#changed(index),
      schedule: () => this.#schedulePublish(),
    });
  }

  /** A fresh agent for this session, with no state carried over from one it replaces. */
  #newAgent(): Agent {
    const [host, id, adapter] = [this.#host, this.#id, this.#adapter];
    return new Agent({
      host,
      id,
      adapter,
      folder: () => this.#folder,
      thread: this.#thread,
      post: (news) => this.#mailbox.news(news),
      takeNews: () => this.#mailbox.takeNews(),
      handle: (event) => this.#onEvent(event),
      publishState: () => this.#publishState(),
    });
  }

  // ---- life ----------------------------------------------------------------------------------------------------------

  /** Runs until the session is told to stop or its agent is gone. */
  static readonly run = (host: SessionHost, id: string, mailbox: SessionMailbox, ended: Deferred.Deferred<void>, ahead: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const summary = host.db.thread(id);
      if (summary === null) {
        // A bogus or deleted thread leaves nothing to own, and a session kept for it would swallow every later send.
        host.sessions.retire(id, () => mailbox.close());
        yield* Deferred.succeed(ended, undefined);
        return;
      }
      host.launch.syncSkills(summary.harness);
      const session = new Session(host, summary, mailbox, yield* Clock.clockWith(Effect.succeed));
      yield* session.#live(summary, ended, ahead);
    });

  readonly #live = (summary: ThreadSummary, ended: Deferred.Deferred<void>, startedAhead: boolean) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      this.#settleRunningTools(true);
      if (!startedAhead) this.#setStatus("starting", null);
      const opened = yield* this.#open(summary, startedAhead);
      const { ahead } = opened;
      const failed = opened.outcome === "failed";
      // A session interrupted at its start may still be followed by one for what was sent since: the stopped queue, not
      // this, keeps the messages before it.
      let stopping = opened.outcome === "stopped";
      let stopReason = opened.stopReason;
      if (opened.outcome === "open") {
        this.#publishState();
        const end = yield* this.#loop();
        stopping = end.stopping;
        stopReason = end.reason;
      }
      yield* this.#shutdown(stopReason);
      this.#drainCommands();
      // A message handed over as the session stopped, or while its agent failed to start, waits in the store's queue:
      // show it there, beside any failure, where it can be edited or removed.
      this.#queue = host.db.queued(id);
      this.#stateStale = true;
      this.#publishState();
      // Whatever is sent up to here is kept, and whatever is sent after finds the session gone and starts another.
      const handed = host.sessions.retire(id, () => {
        this.#mailbox.close();
        return this.#drainCommands();
      });
      if (handed && (failed || stopping)) host.publishStoredState(id);
      yield* Deferred.succeed(ended, undefined);
      // Whoever watches the row learns that nothing is left to run what waited for this session.
      if (failed) host.publishRow(id);
      if (queueStopped(host.db, id)) return;
      const next = host.db.queued(id)[0];
      // An agent that cannot start does not keep a message meant for another one.
      if (failed && !ahead && next?.handoff !== undefined && next.handoff.harness !== summary.harness) host.sessions.startQueuedHandoff(id, next);
      // A message handed over as the agent died is in the store's queue: start the session that will send it. Not after a
      // stop (the user asked for quiet), nor for one that cannot start at all, unless nobody has been told so yet.
      if ((!failed || ahead) && !stopping && next !== undefined && host.db.thread(id) !== null) host.sessions.start(id);
    });

  /**
   * Open the agent. Commands that come in meanwhile wait for it, except a stop: starting an agent can take many seconds,
   * and a session being deleted, moved or closed must not finish that and then send its first message.
   */
  readonly #open = (summary: ThreadSummary, startedAhead: boolean) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      let ahead = startedAhead;
      const early: SessionCommand[] = [];
      let result: { readonly why: string | null } | null = null;
      const opening = yield* Effect.forkChild(
        this.#agent.open(summary).pipe(
          Effect.match({ onFailure: (error) => ({ why: error.message }), onSuccess: () => ({ why: null }) }),
          Effect.tap((outcome) =>
            Effect.sync(() => {
              result = outcome;
              this.#mailbox.wake();
            }),
          ),
        ),
      );
      const stopped = (reason: string | null) =>
        Effect.gen({ self: this }, function* () {
          yield* Fiber.interrupt(opening);
          for (const command of early) this.#keep(command, this.#closed());
          return { outcome: "stopped" as const, stopReason: reason, ahead };
        });
      for (;;) {
        const command = this.#mailbox.takeCommand();
        if (command === undefined) {
          if (result !== null) break;
          yield* this.#mailbox.waitForCommand(() => result !== null);
        } else if (command.type === "stop") {
          return yield* stopped(command.reason);
        } else if (command.type === "interrupt") {
          // Nobody waits for an agent started ahead. Otherwise the user stops what they just asked for: the agent never
          // hears of it, and the messages stay in the queue until they send again. What they send after this starts
          // the next session.
          if (ahead) continue;
          const last = yield* stopped(null);
          if (host.db.queued(id).length > 0) setQueueStopped(host.db, id, true);
          return { ...last, outcome: "interrupted" as const };
        } else if (command.type === "stopIfIdle") {
          // An agent started ahead of any message has nothing to lose, so an update may stop it.
          const idle = ahead && early.length === 0 && host.db.queued(id).length === 0;
          if (command.reply.send(idle) && idle) return yield* stopped(null);
        } else {
          if (ahead) {
            // Someone is waiting for the agent now, so its start shows, and so does its failure.
            ahead = false;
            host.db.setStatus(id, "starting", null, false);
            host.publishRow(id);
          }
          early.push(command);
        }
      }
      const { why } = yield* Fiber.join(opening);
      if (why !== null) {
        for (const command of early) this.#keep(command, this.#closed());
        if (ahead) yield* Effect.logInfo("could not start the agent ahead of a message", { thread: id, why });
        else this.#fail(why);
        // A failed session reads no commands, so nothing would ever lift a hold on its queue.
        host.queue.clear(id);
        return { outcome: "failed" as const, stopReason: null, ahead };
      }
      this.#startedAdapter = true;
      this.#setStatus("idle", null);
      yield* this.#sendEarly(early);
      return { outcome: "open" as const, stopReason: null, ahead };
    });

  /** The agent is up: send what waited, with the choices made about the queue while it started. */
  readonly #sendEarly = (early: readonly SessionCommand[]) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      // What waited when the user pressed Stop stays put until they send again.
      let sends = !queueStopped(host.db, id);
      const rest = early.filter((command) => {
        if (command.type !== "sendQueued" && command.type !== "removeQueued") return true;
        const message = this.#queue.find((waiting) => waiting.id === command.id);
        if (message === undefined) return true;
        this.#queue = this.#queue.filter((waiting) => waiting !== message);
        if (command.type === "sendQueued") {
          // It names what goes first, so it moves to the front before the queue's head is sent.
          host.db.promoteQueued(id, message.id);
          setQueueStopped(host.db, id, false);
          this.#queue.unshift(message);
          sends = true;
        } else {
          // Taken back while the agent was starting: gone before the queue's head is sent.
          host.db.setQueued(message.id, "cancelled", null);
        }
        return false;
      });
      const stopping = () => this.#mailbox.hasCommand((c) => c.type === "interrupt" || c.type === "stop");
      const before: SessionCommand[] = [];
      const after: SessionCommand[] = [];
      for (const command of rest) {
        if (command.type === "setPermission" || command.type === "setOption" || command.type === "setProjectOnly") before.push(command);
        else after.push(command);
      }
      for (const command of before) {
        if (stopping()) break;
        yield* this.#onCommand(command);
      }
      if (sends && !stopping()) yield* this.#sendNext();
      for (const command of after) yield* this.#onCommand(command);
    });

  readonly #loop = () =>
    Effect.gen({ self: this }, function* () {
      for (;;) {
        if (this.#pendingSwitch !== null && this.#canRestartNow) {
          const outcome = yield* this.#restartForModel();
          if (outcome !== null) return outcome;
          continue;
        }
        const next = this.#mailbox.take();
        if (next === undefined) {
          if (this.#stateStale) this.#publishState();
          const due = this.#nextDue();
          yield* this.#mailbox.wait(due === null ? null : due - this.#now());
        } else if ("command" in next) {
          const { command } = next;
          if (command.type === "stop") return { stopping: true, reason: command.reason };
          if (command.type === "stopIfIdle") {
            const idle = this.#turn === null && this.#queue.length === 0 && this.#questions.isEmpty;
            if (command.reply.send(idle) && idle) return { stopping: true, reason: null };
            continue;
          }
          this.#stateStale = true;
          yield* this.#onCommand(command);
        } else yield* this.#onNews(next.news);
        yield* this.#runDue();
        // The agent is gone for good: stop here, so the next send starts a fresh session that resumes the thread
        // instead of queueing into this one forever.
        if (this.#finished) return { stopping: false, reason: null };
      }
    });

  #nextDue(): number | null {
    const cache = this.#cacheDeadline !== null && this.#cacheDeadline > this.#now() ? this.#cacheDeadline : null;
    const due = [this.#stopDue?.at ?? null, this.#publishDue, this.#saveDue, this.#limitsDue, this.#idleDue, this.#holdDue()?.at ?? null, cache];
    return due.reduce((first, at) => (first === null || (at !== null && at < first) ? at : first), null);
  }

  readonly #runDue = () =>
    Effect.gen({ self: this }, function* () {
      const isDue = (when: number | null) => when !== null && this.#now() >= when;
      if (isDue(this.#publishDue)) this.#flushPublish();
      if (isDue(this.#saveDue)) this.#save();
      if (this.#stopDue !== null && this.#stopDue.turn !== this.#turn) this.#stopDue = null;
      if (this.#stopDue !== null && isDue(this.#stopDue.at)) return this.#endStuckTurn();
      const hold = this.#holdDue();
      if (hold !== null && isDue(hold.at)) yield* this.#letGo(hold.reason);
      if (isDue(this.#limitsDue)) {
        this.#limitsDue = this.#now() + LIMITS_TICK;
        yield* this.#nudgeUsage();
      }
      // Commands that wait go first, without using up the one-shot timer.
      if (isDue(this.#idleDue) && !this.#mailbox.hasCommands && this.#pendingSwitch === null) {
        this.#idleDue = null;
        yield* this.#checkIdle();
      }
      if (isDue(this.#cacheDeadline) && this.#lastState?.cacheExpired !== true) this.#stateStale = true;
    });

  readonly #shutdown = (reason: string | null): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      // What waits for the parent's answer depends on it; clear any finish it held before its children stop.
      host.clearHeld(id);
      this.#heldAnnounce = null;
      this.#endCompaction("the agent stopped.");
      this.#idleDue = null;
      this.#setCacheDeadline(null);
      this.#interrupt();
      this.#questions.clear();
      // The agents its own agent started go with it; nobody else would ever say they ended.
      this.#settleRunningTools(true);
      this.#settleSteered(null);
      this.#flushPublish();
      this.#save();
      const ending = this.#agent.end();
      this.#brief?.reply.drop();
      const row = host.db.thread(id);
      const turn = this.#turn;
      // The host's own end cut off a user's working turn: record it for auto-resume at the next start, not as a cancel.
      const resuming = host.sessions.closing && turn !== null && !this.#interrupted && row !== null && resumesOnStartup(row);
      this.#turn = null;
      if (turn !== null) {
        if (resuming) host.db.endRun(turn.run, "interrupted", null, ["host_stopped", "The host stopped during this turn."]);
        else host.db.endRun(turn.run, "cancelled", null, null);
      }
      if (resuming) markResumeOnStartup(host.db, id);
      this.#turnStartedAt = null;
      host.setCurrentStep(id, null);
      // A thread whose agent exited, or never started, keeps that status: closing it would hide why it stopped.
      const status = host.db.thread(id)?.status;
      if (status !== "failed" && status !== "limited") {
        if (resuming && turn !== null) this.#setStatus("stopped", HOST_STOPPED);
        else this.#setStatus("stopped", reason ?? (turn === null ? null : "Stopped"));
      }
      yield* ending;
    });

  /** Whether the thread has been closed. */
  #closed(): boolean {
    const row = this.#host.db.thread(this.#id);
    return row !== null && row.closedAt !== null;
  }

  /**
   * Keep what was still waiting when the session stopped. Whether a message was among it. A message sent after the stop
   * is the user's word to go on, so it lifts a stopped queue and the next session sends it.
   */
  #drainCommands(): boolean {
    let handed = false;
    for (let command = this.#mailbox.takeCommand(); command !== undefined; command = this.#mailbox.takeCommand()) handed = this.#keep(command, false) || handed;
    return handed;
  }

  /**
   * Keep what a command this session will not run asked of the queue: a message sent at the moment of a stop belongs in
   * the store's queue, where the next session picks it up. `stopped` keeps it waiting until the user sends again, for a
   * message that was already waiting when the session was closed. Whether it was a message.
   */
  #keep(command: SessionCommand, stopped: boolean): boolean {
    const [host, id] = [this.#host, this.#id];
    switch (command.type) {
      case "send":
        if (command.message.origin?.kind === "githubCleanup") return false;
        host.db.enqueue(id, command.message);
        // One nobody asked to send is no word from the user to go on.
        setQueueStopped(host.db, id, stopped || (command.unasked === true && queueStopped(host.db, id)));
        return true;
      case "reportLive":
        if (!host.subagents.notLive(command.message.id)) return false;
        host.db.enqueue(id, command.message);
        return true;
      case "release": {
        // Its sender counts on this session to lift the hold; kept, it would hold every later message too.
        host.queue.release(id);
        const { message } = command;
        if (message === null) return false;
        const parked = isParked(host.db, id, message);
        host.db.enqueue(id, message);
        if (parked) return false;
        host.db.promoteQueued(id, message.id);
        setQueueStopped(host.db, id, false);
        return true;
      }
      case "removeQueued":
        host.db.setQueued(command.id, "cancelled", null);
        return false;
      default:
        dropReply(command);
        return false;
    }
  }

  // ---- commands ------------------------------------------------------------------------------------------------------

  readonly #onCommand = (command: SessionCommand): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const host = this.#host;
      switch (command.type) {
        case "send":
          return yield* this.#onSend(command.message, command.steer, command.unasked);
        case "interrupt":
          return yield* this.#onInterrupt();
        case "approve": {
          const waiting = this.#questions.take(command.requestId);
          if (waiting === undefined) return;
          this.#questions.approve(waiting, command.optionId);
          return yield* this.#afterAnswer();
        }
        case "answer":
          return yield* this.#onAnswer(command.requestId, command.answers);
        case "setOption":
          yield* this.#unlessStopped(this.#onSetOption(command.category, command.value));
          return;
        case "setPermission":
          if (this.#agent.connection === null) return;
          if (this.#restartForBlock(command.permission)) return;
          yield* this.#unlessStopped(this.#agent.applyPermission(command.permission));
          return this.#syncRow();
        case "setProjectOnly":
          if (this.#agent.connection === null) return;
          {
            const waiting = this.#pendingSwitch?.block?.permission ?? null;
            if (this.#restartForBlock(waiting ?? this.#agent.permission()) || waiting === null) return;
            // No restart will bring the permission picked meanwhile any more, so this agent takes it.
            yield* this.#unlessStopped(this.#agent.applyPermission(waiting));
          }
          return this.#syncRow();
        case "compact":
          return yield* this.#compact();
        case "removeQueued":
          this.#queue = this.#queue.filter((message) => message.id !== command.id);
          return host.db.setQueued(command.id, "cancelled", null);
        case "sendQueued": {
          const message = this.#queue.find((waiting) => waiting.id === command.id);
          if (message === undefined) return;
          this.#queue = this.#queue.filter((waiting) => waiting !== message);
          return yield* this.#submit(message, true, true);
        }
        case "release":
          return yield* this.#onRelease(command.message);
        case "truncate":
          return yield* this.#onTruncate(command.length);
        case "ask":
          return this.#waitOn(command.shown, null, command.asker);
        case "defer": {
          const waiting = this.#questions.find(command.requestId);
          if (waiting !== undefined) waiting.asker = { kind: "message" };
          return;
        }
        case "progress":
          // A queued tool call must never overwrite the next turn's plan.
          if (command.reply.isClosed || this.#interrupted || this.#brief !== null || this.#turn === null || command.startedAt !== this.#turnStartedAt) {
            command.reply.send(false);
            return;
          }
          if (!samePlan(this.#thread.plan, command.plan)) this.#prompting.monitor.notePlanUpdated();
          this.#thread.plan = command.plan;
          this.#publishState();
          command.reply.send(true);
          return;
        case "snapshot":
          // What is owed goes out first, so the snapshot and the events after it agree on where the thread is.
          this.#publishState();
          this.#flushPublish();
          command.reply.send({
            entries: [...this.#thread.entries],
            origins: this.#thread.entries.map((_, index) => this.#origins.get(index) ?? null),
            state: this.#lastState ?? this.#state(),
            saved: this.#owed.isClean,
          });
          return;
        case "rename":
          return yield* this.#agent.rename(command.title, command.fromPrompt);
        case "notice":
          this.#notice(command.text);
          return this.#save();
        case "subagentNotice":
          this.#changed(this.#thread.subagentNotice(command.text, command.threadId));
          return this.#save();
        case "reportLive": {
          const { message, notice } = command;
          if (!host.subagents.beginLive(message.id)) return;
          // A report is worth waiting for as long as a steered message: an agent slow to answer still took the steer,
          // and giving up early queues it to go again as a turn of its own.
          if (yield* this.#deliverHidden(message.text, notice, true, "90 seconds")) {
            // Accepted is not read: it stays here until the agent's answer shows it was.
            this.#unread.push({ message, heard: false });
            return;
          }
          if (!host.subagents.notLive(message.id)) return;
          // A queue the user stopped is not sent for a report's sake.
          if (this.#turn === null && this.#queue.length > 0 && queueStopped(host.db, this.#id)) {
            this.#enqueue(message);
            return this.#stopQueue();
          }
          yield* this.#submit(message, false, false);
          return;
        }
        case "redirectChild":
          return yield* this.#onRedirect(command.requestId, command.message, command.accepted);
        case "brief":
          return yield* this.#onBrief(command.reply);
        case "stopBrief":
          if (this.#brief !== null) this.#interrupt();
          return;
        case "stop":
        case "stopIfIdle":
          // The loop takes these before they get here.
          return;
      }
    });

  /** The agent is there, and nothing is going on or waiting. */
  get #isAtRest(): boolean {
    return !this.#gone && this.#agent.live !== null && this.#turn === null && this.#queue.length === 0 && this.#questions.isEmpty;
  }

  readonly #onSend = (message: QueuedMessage, steer: boolean, unasked = false) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      if (message.origin?.kind === "githubCleanup") {
        // Cleanup is conditional on the current GitHub check. It is never kept in the user's queue.
        if (!this.#isAtRest || !host.settings().auto_close_github) return;
        if (host.github.isViewed(id)) host.github.defer(id);
        else if (host.db.advanceCleanup(id, "pending", "running")) {
          this.#queue.push(message);
          yield* this.#sendNext();
        }
        return;
      }
      if (message.handoff !== undefined) {
        // Stored before it was sent here, so a session that started for it has it already.
        const state = host.db.queuedState(message.id);
        if (state !== null && state !== "queued") return;
        this.#queue = this.#queue.filter((waiting) => waiting.id !== message.id);
      }
      // Sent now, it could dismiss a question, end a held turn, or start a queue the user stopped.
      const parked = this.#turn === null && this.#queue.length > 0 && queueStopped(host.db, id);
      if (unasked && (!this.#questions.isEmpty || this.#turn?.hold || parked)) return this.#enqueue(message);
      if ((message.origin === undefined || message.origin.kind === "steer") && this.#questions.dismissQuestions()) {
        this.#publishState();
        this.#syncRow();
      }
      yield* this.#submit(message, steer, false, unasked);
    });

  readonly #onInterrupt = () =>
    Effect.gen({ self: this }, function* () {
      this.#steerRestarting = false;
      this.#interrupted = this.#turn !== null;
      // Stopped while the session moves for a queued handoff: the message stays in the queue.
      if (this.#isMoving) setQueueStopped(this.#host.db, this.#id, true);
      this.#interrupt();
      if (this.#turn === null) return;
      const { hold } = this.#turn;
      if (hold === null) {
        this.#stopDue ??= { at: this.#now() + STOP_PATIENCE, turn: this.#turn };
        return;
      }
      // A held turn has no prompt left for the cancel to answer, so it ends here, as stopped.
      this.#turn.hold = { ...hold, result: { stopReason: "cancelled" } };
      yield* this.#letGo("cancelled");
    });

  /** The agent was told to stop and went on regardless. It is ended, and the next message starts it again where the
   * conversation left off. */
  #endStuckTurn(): void {
    this.#stopDue = null;
    this.#notice("The agent did not stop when asked, so m4code ended it. Your next message starts it again.");
    if (this.#queue.length > 0) setQueueStopped(this.#host.db, this.#id, true);
    this.#finished = true;
  }

  /** Give up on `asking` the agent once the user wants the turn to stop: the stop must not wait behind an agent that takes
   * its time to answer. Null when it was given up on. */
  readonly #unlessStopped = <A>(asking: Effect.Effect<A>): Effect.Effect<A | null> =>
    Effect.raceFirst(asking, Effect.as(this.#mailbox.waitFor((command) => command.type === "interrupt" || command.type === "stop"), null));

  readonly #onRedirect = (requestId: string, message: QueuedMessage, accepted: OneShot<boolean>) =>
    Effect.gen({ self: this }, function* () {
      const request = accepted.isClosed || this.#turn === null ? undefined : this.#questions.find(requestId);
      if (request === undefined) {
        accepted.send(false);
        return;
      }
      // Only ever decline. A one-time rejection when the agent offers one, so the turn carries on with the guidance;
      // otherwise "cancelled". Never an allow option, and never reject_always, which would change the user's saved choice.
      const { shown } = request;
      if (shown.kind === "permission") {
        const once = shown.options.find((option) => option.kind === "reject_once")?.id ?? null;
        yield* this.#onCommand({ type: "approve", requestId, optionId: once });
      } else yield* this.#onAnswer(requestId, null);
      // Steering can wait on an adapter. The caller only needs to know whether this session accepted the redirect before
      // a user answered.
      accepted.send(true);
      yield* this.#onSend(message, true);
    });

  readonly #onAnswer = (requestId: string, answers: Readonly<Record<string, unknown>> | null) =>
    Effect.gen({ self: this }, function* () {
      const waiting = this.#questions.take(requestId);
      if (waiting === undefined) return;
      const { asker, shown } = waiting;
      if (asker.kind === "agent") this.#questions.answer(waiting, answers);
      else if (asker.kind === "tool") {
        if (answers === null) asker.reply.drop();
        else asker.reply.send(answers);
      }
      yield* this.#afterAnswer();
      const reply = asker.kind === "message" && answers !== null ? answerMessage(shown, answers) : null;
      if (reply !== null) yield* this.#onSend(this.#message(reply, { kind: "answer" }), true);
    });

  readonly #onSetOption = (category: string, value: string) =>
    Effect.gen({ self: this }, function* () {
      const agent = this.#agent;
      if (agent.connection === null) return;
      if (this.#pendingSwitch !== null) {
        if (category === "thought_level") {
          this.#pendingSwitch = { ...this.#pendingSwitch, effort: value };
          return;
        }
        if (agent.needsRestartForModel(value) || this.#pendingSwitch.block !== undefined) {
          if (this.#pendingSwitch.model !== value) {
            this.#pendingSwitch = { ...this.#pendingSwitch, model: value };
            this.#announceSwitch();
          }
          return;
        }
        this.#pendingSwitch = null;
      }
      if (category === "model" && agent.needsRestartForModel(value)) {
        const previousModel = agent.choice("model");
        const previousEffort = agent.choice("thought_level");
        const effort = this.#host.db.thread(this.#id)?.effort ?? previousEffort;
        this.#pendingSwitch = { model: value, effort, previousModel, previousEffort };
        this.#announceSwitch();
        this.#syncRow();
        return;
      }
      if (category === "model" || category === "thought_level") {
        this.#idleDue = null;
        this.#setCacheDeadline(null);
        this.#reportedMinutes = null;
      }
      // A harness can reset the thinking level to the new model's own default; the user's level stays wherever the new
      // model offers it, as it does when a session starts.
      const effort = category === "model" ? agent.choice("thought_level") : null;
      const failure = yield* agent.applyOption(category, value);
      if (failure !== null) {
        this.#notice(failure, true);
        this.#syncRow();
        return;
      }
      const offered = this.#thread.option("thought_level")?.choices ?? [];
      if (effort !== null && offered.some(([choice]) => choice === effort)) {
        const effortFailure = yield* agent.applyOption("thought_level", effort);
        if (effortFailure !== null) this.#notice(effortFailure, true);
      }
      this.#syncRow();
    });

  get #canRestartNow(): boolean {
    return (
      this.#turn === null &&
      this.#questions.isEmpty &&
      this.#compaction === null &&
      this.#brief === null &&
      !this.#gone
    );
  }

  /** A model by its name in the agent's catalog; one it does not list goes by its id. */
  #modelName(id: string | null): string {
    if (id === null) return "the default model";
    return harnessModels(this.#host.settings(), this.#adapter.harness).find((model) => model.id === id)?.name ?? id;
  }

  /**
   * A process can't be held to its project, or let out, while it runs. Starts it again when it is free if the session now
   * asks for the other, and answers whether it will.
   */
  #restartForBlock(permission: Permission | null): boolean {
    const [agent, pending] = [this.#agent, this.#pendingSwitch];
    const row = this.#host.db.thread(this.#id);
    if (row === null) return false;
    if (agent.isBlockedAsAsked(row.projectOnly, permission)) {
      if (pending?.block === undefined) return false;
      // Changed back before the agent was free. A model it was given meanwhile still waits for the restart.
      const { block: _, ...rest } = pending;
      this.#pendingSwitch = rest.model === rest.previousModel && rest.effort === rest.previousEffort ? null : rest;
      return false;
    }
    const [model, effort] = [agent.choice("model") ?? row.model, agent.choice("thought_level") ?? row.effort];
    this.#pendingSwitch = { ...(pending ?? { model, effort, previousModel: model, previousEffort: effort }), block: { permission } };
    if (pending?.block === undefined) this.#announceSwitch();
    return true;
  }

  #announceSwitch(): void {
    const pending = this.#pendingSwitch;
    if (pending === null) return;
    if (pending.block !== undefined) {
      const held = this.#host.db.thread(this.#id)?.projectOnly === true;
      const change = held ? "Keeping its writes in this project" : "Letting it write outside this project";
      this.#notice(`${change} needs a fresh ${this.#adapter.name}; ${this.#canRestartNow ? "restarting now." : "it will restart when the current work ends."}`);
      return;
    }
    const when = this.#canRestartNow ? "restarting now." : "it will restart when the current work ends.";
    this.#notice(`Switching to ${this.#modelName(pending.model)} needs a fresh ${this.#adapter.name}; ${when}`);
  }

  /** Put the row back and forget a switch the user stopped before the replacement agent took over. */
  #cancelSwitch(): void {
    const pending = this.#pendingSwitch;
    if (pending === null) return;
    this.#pendingSwitch = null;
    // The row keeps what was asked, and the next agent starts that way.
    if (pending.block !== undefined) return;
    const [host, id] = [this.#host, this.#id];
    host.db.setOptionsExact(id, pending.previousModel, pending.previousEffort, null);
    host.publishRow(id);
    this.#notice(`Switching to ${this.#modelName(pending.model)} was stopped.`);
  }

  readonly #restartForModel = (): Effect.Effect<{ stopping: boolean; reason: string | null } | null> =>
    Effect.gen({ self: this }, function* () {
      const pending = this.#pendingSwitch;
      if (pending === null) return null;
      const [host, id, mailbox] = [this.#host, this.#id, this.#mailbox];
      let result: RestartOutcome | null = null;
      const operation = yield* Effect.forkChild(
        this.#performRestart(pending).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              result = outcome;
              mailbox.wake();
            }),
          ),
        ),
      );
      const early: SessionCommand[] = [];
      for (;;) {
        const command = mailbox.takeCommand();
        if (command === undefined) {
          if (result !== null) break;
          yield* mailbox.waitForCommand(() => result !== null);
          continue;
        }
        if (command.type === "stop") {
          yield* Fiber.interrupt(operation);
          yield* this.#agent.end();
          this.#cancelSwitch();
          for (const kept of early) this.#keep(kept, this.#closed());
          return { stopping: true, reason: command.reason };
        }
        if (command.type === "interrupt") {
          yield* Fiber.interrupt(operation);
          yield* this.#agent.end();
          this.#cancelSwitch();
          for (const kept of early) this.#keep(kept, this.#closed());
          if (host.db.queued(id).length > 0) setQueueStopped(host.db, id, true);
          return { stopping: false, reason: null };
        }
        if (command.type === "stopIfIdle") {
          command.reply.send(false);
          continue;
        }
        early.push(command);
      }
      const outcome = yield* Fiber.join(operation);
      if (outcome.type === "done") {
        this.#setStatus("idle", null);
        yield* this.#sendEarly(early);
        return null;
      }
      for (const kept of early) this.#keep(kept, false);
      if (host.db.queued(id).length > 0) setQueueStopped(host.db, id, true);
      return { stopping: true, reason: null };
    });

  readonly #performRestart = (pending: PendingSwitch): Effect.Effect<RestartOutcome> =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      this.#setStatus("starting", null);
      yield* this.#agent.end();
      const summary = host.db.thread(id);
      if (summary === null) {
        this.#pendingSwitch = null;
        return { type: "failed" };
      }
      const target: ThreadSummary = {
        ...summary,
        model: pending.model,
        effort: pending.effort,
        ...(pending.block === undefined ? {} : { permission: pending.block.permission ?? summary.permission }),
      };
      const next = this.#newAgent();
      this.#agent = next;
      const opened = yield* next.open(target, { requireResume: pending.block === undefined }).pipe(
        Effect.match({
          onFailure: (error) => ({ ok: false as const, why: error.message }),
          onSuccess: () => ({ ok: true as const, why: null }),
        }),
      );
      let why: string | null = opened.why;
      if (opened.ok && pending.block === undefined && next.choice("model") !== pending.model) {
        why = next.configErrors.at(-1) ?? `${this.#adapter.name} kept its own model`;
      }
      if (why === null) {
        this.#pendingSwitch = null;
        const model = next.choice("model");
        if (pending.block !== undefined && pending.model !== pending.previousModel && model !== pending.model) {
          // The agent stays, held as it was asked to be, with the model it has.
          host.db.setOptionsExact(id, model, next.choice("thought_level"), null);
          host.publishRow(id);
          this.#notice(next.configErrors.at(-1) ?? `Model could not be set to ${this.#modelName(pending.model)}: ${this.#adapter.name} kept its own model`, true);
        }
        return { type: "done" };
      }
      yield* next.end();
      if (pending.block !== undefined) {
        // There is no going back to an agent that could write where the user said it may not.
        this.#pendingSwitch = null;
        this.#fail(why);
        this.#finished = true;
        return { type: "failed" };
      }
      return yield* this.#rollbackSwitch(pending, why);
    });

  /** The replacement could not resume with the model: bring the old model back and say why. */
  readonly #rollbackSwitch = (pending: PendingSwitch, why: string): Effect.Effect<RestartOutcome> =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      this.#pendingSwitch = null;
      const fallback = this.#newAgent();
      this.#agent = fallback;
      const summary = host.db.thread(id);
      let failed: string | null = null;
      if (summary !== null) {
        const old: ThreadSummary = { ...summary, model: pending.previousModel, effort: pending.previousEffort };
        const restored = yield* fallback.open(old).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, why: error.message }),
            onSuccess: () => ({ ok: true as const, why: null }),
          }),
        );
        if (!restored.ok) failed = restored.why;
      }
      host.db.setOptionsExact(id, pending.previousModel, pending.previousEffort, fallback.permission());
      host.publishRow(id);
      const prefix = `Model could not be set to ${pending.model}: `;
      this.#notice(`Model could not be set to ${this.#modelName(pending.model)}: ${why.startsWith(prefix) ? why.slice(prefix.length) : why}`, true);
      if (summary === null) return { type: "failed" };
      if (failed !== null) {
        yield* fallback.end();
        this.#fail(failed);
        this.#finished = true;
        return { type: "failed" };
      }
      return { type: "done" };
    });

  readonly #onBrief = (reply: OneShot<string>) =>
    Effect.gen({ self: this }, function* () {
      const cold = this.#cacheDeadline !== null && this.#cacheDeadline <= this.#now();
      const free = this.#turn === null && !this.#gone && this.#questions.isEmpty && this.#agent.live !== null && (this.#queue.length === 0 || this.#isMoving);
      if (reply.isClosed || !free || this.#agent.seedHistory || cold) {
        reply.drop();
        return;
      }
      this.#brief = { reply, text: "" };
      this.#queue.unshift(this.#message(LIVE_BRIEF));
      yield* this.#sendNext();
    });

  readonly #onRelease = (released: QueuedMessage | null) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      // The hold lifts here, not where the deferred work ended: a session that restarted for it would otherwise send what
      // waits in its stored queue ahead of the message while it opens.
      host.queue.release(id);
      // One taken back while its session moved stays taken back.
      const message = released !== null && host.db.queuedState(released.id) !== "cancelled" ? released : null;
      if (message === null) {
        if (this.#turn?.hold) return yield* this.#letGo("queue released");
        yield* this.#sendNext();
        if (this.#turn === null && !host.queue.held(id)) yield* this.#announceHeld();
        return;
      }
      this.#heldAnnounce = null;
      if (isParked(host.db, id, message)) {
        // Stopped while the session moved for it: it waits here, for this agent.
        host.db.enqueue(id, message);
        this.#queue = this.#queue.map((waiting) => (waiting.id === message.id ? message : waiting));
        return;
      }
      this.#queue = this.#queue.filter((waiting) => waiting.id !== message.id);
      host.db.enqueue(id, message);
      host.db.promoteQueued(id, message.id);
      yield* this.#submit(message, false, true);
    });

  readonly #onTruncate = (length: number) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      // The parent is ending before its native children stop; do not let their end release a held finish for it.
      host.clearHeld(id);
      this.#heldAnnounce = null;
      this.#interrupt();
      // The agent's own subagents end with its session, and the next session does not know them.
      this.#settleRunningTools(true);
      // The prompt in flight is cancelled with the session that asked for it; end its run here, and forget the turn, so
      // the answer it eventually gets cannot mark the reopened thread failed.
      if (this.#turn !== null) host.db.endRun(this.#turn.run, "cancelled", null, null);
      this.#turn = null;
      this.#settleSteered(null);
      this.#limitsDue = null;
      this.#endCompaction("the conversation was rewound.");
      this.#brief?.reply.drop();
      this.#brief = null;
      host.insight.rewound(id, length);
      this.#idleDue = null;
      this.#setCacheDeadline(null);
      host.db.unplaceRunsFrom(id, length);
      this.#spans = host.db.turnSpans(id);
      this.#turnStartedAt = null;
      this.#generation++;
      // What the rows below the cut still owe goes out first, so the cut lands after it.
      this.#flushPublish();
      this.#thread.entries.length = Math.min(this.#thread.entries.length, length);
      this.#thread.plan = [];
      for (const index of this.#origins.keys()) if (index >= length) this.#origins.delete(index);
      this.#owed.unsavedFrom(length);
      this.#save();
      this.#children.clear();
      host.publishThread({ type: "truncate", threadId: id, len: length }, id);
      this.#owed.published = Math.min(this.#owed.published, length);
      // The rewind dropped the later checkpoints before it asked for this cut.
      this.#checkpoints = host.db.checkpoints(id);
      this.#checkpointDigest = null;
      host.db.setSessionId(id, null);
      // A fresh session forgets what was cut; the next prompt carries what is left.
      const agent = this.#agent;
      agent.terminate();
      agent.sessionId = null;
      agent.seedHistory = this.#thread.entries.length > 0;
      host.db.updateThreadMeta(id, (meta) => {
        meta["seedHistory"] = agent.seedHistory;
        delete meta["handoffBrief"];
      });
      this.#setStatus("starting", null);
      const summary = host.db.thread(id);
      const why = summary === null ? null : yield* Effect.match(agent.open(summary), { onFailure: (error) => error.message, onSuccess: () => null });
      if (why !== null) {
        this.#fail(why);
        // Nothing is left to send to: end the session so the thread reopens when it is used again.
        this.#finished = true;
        return;
      }
      this.#prompting.forgot();
      this.#startedAdapter = true;
      this.#setStatus("idle", null);
    });

  // ---- queue and steering --------------------------------------------------------------------------------------------

  #message(words: string, origin?: EntryOrigin): QueuedMessage {
    return { id: uuidv7(), text: words, attachments: [], createdAt: this.#now(), ...(origin === undefined ? {} : { origin }) };
  }

  /** `promoted` is a message taken from the queue, which goes back to its front when it cannot join the turn. */
  readonly #submit = (message: QueuedMessage, steers: boolean, promoted: boolean, unasked = false): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const { db } = this.#host;
      // Any message now means the user or the session carried on, so an older stop's mark is no longer owed.
      clearResumeOnStartup(db, this.#id);
      const held = Boolean(this.#turn?.hold);
      const wanted = steers && this.#turn !== null && this.#brief === null;
      // One for another agent cannot join this one's turn: sent now, it ends the turn and the session moves.
      const cutsIn = wanted && message.handoff !== undefined && this.#compaction === null && !held;
      const steer = wanted && message.handoff === undefined && !message.text.trimStart().startsWith("/");
      if (steer && this.#canSteer && this.#compaction === null && !held) {
        yield* this.#steer(message, unasked);
        if (promoted && !this.#queue.some((waiting) => waiting.id === message.id)) db.setQueued(message.id, "sent", null);
        return;
      }
      if (promoted) this.#queue.unshift(message);
      // The turn cannot take it (a held one has no prompt left, a compaction is not listening), so it goes next and still
      // reads as steered in, which is how it was sent.
      else if (steer && !unasked) this.#deferSteer(message);
      else this.#enqueue(message);
      if (cutsIn) {
        this.#steerRestarting = true;
        this.#interrupt();
        return;
      }
      // A held turn has no prompt left to steer. Release it to send the next prompt now.
      yield* this.#turn?.hold ? this.#letGo("next message") : this.#sendNext();
    });

  #enqueue(message: QueuedMessage): void {
    this.#host.db.enqueue(this.#id, message);
    this.#queue.push(message);
  }

  /** Stop the queue, and say so when a subagent's report is among what waits: nothing else would. */
  #stopQueue(): void {
    setQueueStopped(this.#host.db, this.#id, true);
    if (this.#queue.some((message) => this.#host.subagents.isReport(message))) this.#notice("A subagent's report is waiting in the stopped queue.");
    this.#save();
  }

  /** The agent can read no more of the turn: a report it did not take up goes to the queue. `unread` are those it says it
   * never read; null means the turn did not finish normally, so nothing steered into it counts as read. */
  #settleSteered(unread: readonly string[] | null): void {
    this.#host.setUnheard(this.#id, false);
    for (const { message, heard } of this.#unread.splice(0)) {
      if (unread !== null && heard && !unread.includes(message.text)) this.#host.subagents.readLive(message.id);
      else if (this.#host.subagents.notLive(message.id)) this.#enqueue(message);
    }
  }

  /** Whether there is a live agent to steer. */
  get #canSteer(): boolean {
    return this.#agent.connection !== null && !this.#gone;
  }

  readonly #steer = (message: QueuedMessage, unasked = false): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      // An unasked one waits as an ordinary message: a deferred steer is tried again later, and may restart the turn then.
      const later = () => (unasked ? this.#enqueue(message) : this.#deferSteer(message));
      const plan = decideSteer(this.#adapter, message.attachments.length > 0);
      if (plan === "refuse") return this.#enqueue(message);
      const how = plan === "active" ? this.#agent.liveSteering : plan;
      if (how === "followUp") return later();
      if (how === "interruptRestart") return unasked ? later() : this.#restartWith(message);
      if (this.#agent.live === null) return;
      if (how === "prompt") {
        // agy rejects concurrent prompts while waiting on a permission or question; defer until answered.
        if (!this.#questions.isEmpty || this.#turn === null) return later();
        const prepared = this.#prepare(message.text);
        this.#given(prepared);
        const prompt = yield* this.#withFiles(prepared.blocks, message, this.#adapter.steeringAcceptsAttachments);
        this.#turn.generation = ++this.#generation;
        this.#steered(message, prompt);
        return this.#agent.prompt(prompt, this.#generation);
      }
      const prepared = this.#prepare(message.text);
      const prompt = yield* this.#withFiles(prepared.blocks, message, this.#adapter.steeringAcceptsAttachments);
      // Whoever asks for the conversation reads the store while the agent answers.
      this.#save();
      const taken = yield* this.#unlessStopped(this.#agent.inject(prompt, "90 seconds"));
      if (taken === null) {
        if (prepared.loop !== null) this.#prompting.waiting = prepared.loop;
        return later();
      }
      if (taken) {
        this.#steered(message, prompt);
        this.#given(prepared);
        return;
      }
      if (prepared.loop !== null) this.#prompting.waiting = prepared.loop;
      if (this.#turn !== null) return unasked ? later() : this.#restartWith(message);
      later();
      yield* this.#sendNext();
    });

  readonly #withFiles = (blocks: readonly object[], message: QueuedMessage, takesFiles: boolean) =>
    Effect.map(
      Effect.forEach(takesFiles ? message.attachments : [], (attachment) => this.#host.workspace.attachment(attachment, this.#id)),
      (files): readonly object[] => [...blocks, ...files.filter((file) => file !== null)],
    );

  /** Show a message that joined the running turn. One from another session keeps saying so; otherwise it reads as steered
   * in. */
  #steered(message: QueuedMessage, prompt: readonly object[]): void {
    this.#host.setUnheard(this.#id, true);
    // The agent's side knows a steer by the first text it was given.
    this.#steeredWords.set(text(at(prompt.find((block) => at(block, "type") === "text"), "text")) ?? "", message.text);
    const origin = message.origin ?? { kind: "steer" };
    const index = this.#sent(message.text, origin, promptText(prompt));
    if (index !== null) this.#host.db.setEntryAttachments(this.#id, index, message.attachments);
  }

  /** Cancel the running turn and send the message as soon as it has ended. */
  #restartWith(message: QueuedMessage): void {
    this.#deferSteer(message);
    if (this.#turn === null || this.#steerRestarting) return;
    this.#steerRestarting = true;
    this.#interrupt();
  }

  /** Queue a message ahead of the ordinary ones, behind those steered before it. */
  #deferSteer(message: QueuedMessage): void {
    const steered: QueuedMessage = { ...message, origin: message.origin ?? { kind: "steer" } };
    this.#host.db.enqueue(this.#id, steered);
    const after = this.#queue.findIndex((waiting) => !isFollowUp(waiting));
    this.#queue.splice(after < 0 ? this.#queue.length : after, 0, steered);
    this.#publishState();
  }

  /** Whether the session is about to move to the harness its first queued message names. */
  get #isMoving(): boolean {
    return this.#queue[0]?.handoff !== undefined && this.#host.queue.held(this.#id);
  }

  /** Whether the next message is for an agent other than this one. */
  get #leavesNext(): boolean {
    const target = this.#queue[0]?.handoff;
    return target !== undefined && target.harness !== this.#adapter.harness;
  }

  #interrupt(): void {
    this.#host.workspace.cancelChecks(this.#id);
    const { live } = this.#agent;
    if (live !== null && this.#turn !== null) live.connection.notify("session/cancel", { sessionId: live.sessionId });
    this.#questions.dismiss();
  }

  readonly #afterAnswer = () =>
    Effect.gen({ self: this }, function* () {
      if (!this.#questions.isEmpty) return;
      if (this.#turn === null) {
        // The last open question outlived the turn that asked it. With it answered or dismissed, nothing is left to need
        // the user.
        if (this.#host.db.thread(this.#id)?.status === "needsYou") this.#setStatus("idle", null);
        return;
      }
      this.#setStatus("working", null);
      // A steer sent while the agent waited on a question went into the queue; give it now that the turn listens again.
      const steering = this.#agent.liveSteering;
      if (!this.#canSteer || this.#turn.hold !== null || this.#brief !== null || this.#compaction !== null) return;
      if (steering !== "prompt" && steering !== "sessionSteering") return;
      const deferred = this.#queue.filter((message) => message.origin?.kind === "steer");
      if (deferred.length === 0) return;
      this.#queue = this.#queue.filter((message) => message.origin?.kind !== "steer");
      this.#publishState();
      for (const message of deferred) {
        yield* this.#steer(message);
        if (!this.#queue.some((waiting) => waiting.id === message.id)) this.#host.db.setQueued(message.id, "sent", null);
      }
    });

  // ---- sending -------------------------------------------------------------------------------------------------------

  /** Start the next queued message when no turn is running. */
  readonly #sendNext = (): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const [host, id, agent] = [this.#host, this.#id, this.#agent];
      // A pending model switch restarts the agent first, so the next message meets the new model.
      if (this.#pendingSwitch !== null) return;
      // The hold keeps the user's messages for the next agent; the brief that agent waits for goes ahead of it. With no
      // live agent the message stays queued rather than being marked sent into nothing.
      if (this.#turn !== null || this.#gone || (this.#brief === null && host.queue.held(id)) || agent.live === null) return;
      const next = this.#queue[0];
      if (next === undefined) return;
      // An agent whose own tools moved the session stays in the folder it was started in, and its commands fail once that
      // one is removed: end it, and the next session sends the message from where the conversation is now.
      const home = agent.startedIn;
      if (this.#brief === null && home !== null && home !== this.#folder && !isFolder(home)) {
        this.#notice("The folder the agent was started in is gone, so m4code started it again here.");
        this.#finished = true;
        return;
      }
      setQueueStopped(host.db, id, false);
      if (this.#brief === null && next.handoff !== undefined) {
        // It stays in the queue until the session it moves to takes it.
        host.sessions.startQueuedHandoff(id, next);
        return;
      }
      this.#queue.shift();
      // A child's request may have been answered while its notice waited here. A turn spent on it could only end in "no
      // longer pending".
      if (host.subagents.isStaleNotice(next)) {
        host.db.setQueued(next.id, "cancelled", null);
        this.#publishState();
        return yield* this.#sendNext();
      }
      const gathered = host.subagents.gatherReports(next, this.#queue);
      this.#queue = [...gathered.queue];
      const { message } = gathered;
      const from = this.#thread.entries.length;
      const taken = [message.id, ...gathered.taken];
      const own = this.#brief === null;
      if (own) rememberOpening(host.db, id, from, taken);
      for (const sent of taken) host.db.setQueued(sent, "sent", null);
      host.queue.noteSend(message.id, from);
      host.db.setEntryAttachments(id, from, message.attachments);
      const slash = message.text.startsWith("/");
      const hidden = isHiddenPrompt(message.text);
      // Internal prompts, deferred answers and usage-limit retries continue the same task.
      const continuation = message.origin?.kind === "answer" || message.origin?.kind === "limitResume";
      if (!slash && own) {
        if (hidden || continuation) this.#prompting.monitor.resetTurn();
        else this.#prompting.monitor.resetTask();
      }
      const [command, ...args] = message.text.trim().split(/\s+/);
      const compacts = slash && command === "/compact" && allows(this.#adapter.capabilities, "compaction");
      if (this.#brief === null && (!compacts || args.length > 0)) this.#sent(message.text, message.origin ?? null, null);
      if (compacts) this.#beginCompaction(false);
      if (this.#startedAdapter) this.#changed(this.#thread.harnessStarted(this.#adapter.name));
      this.#startedAdapter = false;
      // Working from the moment the message is taken: the checkpoint below can take seconds in a large repository, and
      // the session must not read as idle, or finished, with its message already on screen.
      const keepsContext = slash && !compacts && !resetsContext(this.#adapter, message.text);
      const pausedIdle = keepsContext ? this.#idleDue : null;
      this.#idleDue = null;
      if (!keepsContext) this.#setCacheDeadline(null);
      this.#turnStartedAt = this.#now();
      this.#save();
      this.#heldAnnounce = null;
      if (!this.#automaticCompaction) host.clearHeld(id);
      this.#setStatus("working", null);
      if (own && !hidden && !compacts && !continuation) this.#thread.plan = [];
      this.#publishState();
      if (!slash && !hidden && this.#brief === null && !this.#isReadOnlyWorker) yield* this.#checkpoint(from, message.text);
      const turn = this.#beginTurn(from);
      turn.prompted = !slash && this.#brief === null;
      turn.pausedIdle = pausedIdle;
      forgetOpening(host.db, id);
      const prepared = this.#prepare(slash ? message.text : this.#withHistory(message.text, from));
      this.#given(prepared);
      this.#thread.expectEcho(promptText(prepared.blocks));
      const prompt = yield* this.#withFiles(prepared.blocks, message, true);
      agent.prompt(prompt, turn.generation);
      if (!slash && !hidden && own) host.maybeTitle(id, message.text);
    });

  /** Captured before the turn starts, never mid-turn. A start whose HEAD and working tree digest matches the last
   * checkpoint's reuses its snapshot for this turn's checkpoint, instead of taking the same snapshot again. */
  readonly #checkpoint = (from: number, words: string) =>
    Effect.gen({ self: this }, function* () {
      const last = this.#checkpoints.at(-1);
      const digest = yield* worktreeDigest(this.#folder);
      const record = (gitRef: string) => {
        const checkpoint: Checkpoint = {
          ordinal: (last?.ordinal ?? 0) + 1,
          gitRef,
          entryIndex: from,
          createdAt: this.#now(),
          prompt: firstChars(words, 200),
        };
        this.#host.db.addCheckpoint(this.#id, this.#folder, checkpoint);
        this.#checkpoints = [...this.#checkpoints, checkpoint];
      };
      if (
        digest !== null &&
        last !== undefined &&
        this.#checkpointDigest?.folder === this.#folder &&
        this.#checkpointDigest.digest === digest
      ) {
        record(last.gitRef);
        return;
      }
      const gitRef = yield* this.#host.workspace.checkpoint(this.#folder, this.#id);
      if (gitRef === null) return;
      record(gitRef);
      this.#checkpointDigest = digest === null ? null : { folder: this.#folder, digest };
    });

  /** The message, with the conversation before it when the agent has lost its own memory of it. */
  #withHistory(words: string, from: number): string {
    if (!this.#agent.seedHistory) return words;
    this.#agent.seedHistory = false;
    const [previous, brief, movedFrom] = this.#host.db.updateThreadMeta(this.#id, (meta) => {
      const seeds = [text(meta["seedFrom"]) ?? "previous", text(meta["handoffBrief"]), text(meta["movedFrom"])] as const;
      delete meta["movedFrom"];
      delete meta["seedFrom"];
      delete meta["handoffBrief"];
      meta["seedHistory"] = false;
      return seeds;
    });
    const history = brief ?? transcriptOf(this.#thread.entries.slice(0, from), 0, 400);
    return history.trim() === "" ? words : handoffPrompt(previous, history, words, movedFrom);
  }

  #prepare(words: string) {
    return this.#prompting.prepare(words, this.#adapter, this.#agent.guidance, this.#host.settings(), () => this.#evaluatePace());
  }

  /** The warnings in a prompt that goes out count as given. */
  #given({ loop, pace }: { readonly loop: LoopNudge | null; readonly pace: PaceNudge | null }): void {
    if (loop !== null) this.#notice(loop.notice);
    if (pace === null) return;
    this.#prompting.pace.commit(pace);
    this.#notice(pace.notice);
  }

  get #isReadOnlyWorker(): boolean {
    const profile = parseProfile(this.#host.db.threadMeta(this.#id)["mcpProfile"]);
    if (profile !== "readonly_worker") return false;
    const permission = this.#agent.permission() ?? this.#agent.chosenPermission ?? this.#host.db.thread(this.#id)?.permission ?? null;
    return permission === "read-only";
  }

  // ---- compaction ----------------------------------------------------------------------------------------------------

  readonly #compact = () =>
    Effect.suspend(() => {
      if (!allows(this.#adapter.capabilities, "compaction")) return Effect.void;
      this.#queue.unshift(this.#message("/compact"));
      return this.#sendNext();
    });

  #beginCompaction(native: boolean): Compaction {
    const index = this.#thread.entries.push({ Notice: { text: "Compacting context...", error: false, event: { kind: "Compaction", active: true } } }) - 1;
    this.#compaction = { at: index, automatic: false, reason: null, native, reply: "", failure: null, call: null };
    this.#changed(index);
    return this.#compaction;
  }

  /** `failure` says why, in a sentence, so an idle compaction that failed unattended still explains itself. */
  #endCompaction(failure: string | null): void {
    const compaction = this.#compaction;
    this.#compaction = null;
    const entry = compaction === null ? undefined : this.#thread.entries[compaction.at];
    if (compaction === null || entry === undefined || !("Notice" in entry) || !entry.Notice.event) return;
    if (failure === null) this.#prompting.forgot();
    const done = compaction.reason === null ? "Context compacted." : `Context compacted: ${compaction.reason}.`;
    const words = failure === null ? done : `Context compaction failed: ${failure.trim()}`;
    this.#thread.entries[compaction.at] = { Notice: { ...entry.Notice, text: words, error: failure !== null, event: { ...entry.Notice.event, active: false } } };
    this.#changed(compaction.at);
  }

  #onCompaction(news: CompactionNews): void {
    const compaction = this.#compaction ?? this.#beginCompaction(true);
    if (news.state === "started") {
      compaction.call = news.call;
      return;
    }
    const failure = news.error === "" ? "the agent gave no reason." : news.error;
    // A command's own turn ends it; keep the agent's reason for that.
    if (compaction.native) this.#endCompaction(failure);
    else compaction.failure = failure ?? compaction.failure;
  }

  /**
   * Start the cache's lifetime over after a turn. A turn that neither read nor wrote the cache forgets the lifetime
   * reported before it, but a compaction does not: Claude reports zeros for one, which says nothing about the cache.
   */
  #armCache(usage: unknown, compacted: boolean, schedule: boolean): void {
    const reported = cacheMinutes(this.#adapter.harness, usage);
    const reads = cacheReads(usage);
    if (reported !== null || (!compacted && (reads ?? 0) === 0)) this.#reportedMinutes = reported;
    const thread = reads === null ? null : this.#host.db.thread(this.#id);
    const minutes = this.#reportedMinutes ?? (thread === null ? null : this.#host.insight.measuredMinutes(thread));
    const deadline = minutes === null ? null : this.#now() + minutes * 60_000;
    this.#setCacheDeadline(deadline);
    this.#idleDue = deadline === null || !schedule ? null : deadline - IDLE_MARGIN;
  }

  readonly #checkIdle = () =>
    Effect.suspend(() => {
      const deadline = this.#cacheDeadline;
      const now = this.#now();
      if (deadline === null || now >= deadline || now < deadline - IDLE_MARGIN || !this.#host.settings().idle_compact) return Effect.void;
      if ((this.#thread.context?.[0] ?? 0) < MIN_IDLE_TOKENS) return Effect.void;
      return this.#compactAutomatically("the agent's prompt cache was about to expire (Compact when idle)");
    });

  /** `reason` says which setting asked for it, as a clause. The notice shows it, since the two that do are easily taken
   * for each other. */
  readonly #compactAutomatically = (reason: string) =>
    Effect.gen({ self: this }, function* () {
      const row = this.#isAtRest ? this.#host.db.thread(this.#id) : null;
      if (row === null || row.status !== "idle" || row.closedAt !== null || isSubagent(row)) return;
      this.#automaticCompaction = true;
      yield* Effect.ensuring(
        this.#compact(),
        Effect.sync(() => {
          this.#automaticCompaction = false;
        }),
      );
      const compaction = this.#compaction;
      const entry = compaction === null ? undefined : this.#thread.entries[compaction.at];
      if (compaction === null) return;
      compaction.automatic = true;
      compaction.reason = reason;
      if (entry !== undefined && "Notice" in entry) this.#thread.entries[compaction.at] = { Notice: { ...entry.Notice, text: `Compacting context: ${reason}.` } };
      this.#changed(compaction.at);
    });

  // ---- agent events --------------------------------------------------------------------------------------------------

  readonly #onNews = (news: AgentNews): Effect.Effect<void> =>
    "event" in news ? this.#onEvent(news.event) : Effect.sync(() => (this.#stateStale = true)).pipe(Effect.andThen(this.#turnEnded(news.generation, news.result)));

  readonly #onEvent = (event: AgentEvent): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const sender = sessionOf(event);
      const child = sender !== null && sender !== this.#agent.sessionId ? sender : null;
      if (child !== null) {
        const known = this.#children.has(child);
        if (event.type === "update") {
          if (known) this.#children.onSessionUpdate(child, event.update);
          return;
        }
        if (!known) {
          if (event.type === "permission") this.#agent.connection?.respond(event.id, permissionOutcome(null));
          else if (event.type === "elicitation") this.#agent.connection?.respond(event.id, cancel());
          return;
        }
      }
      if (event.type !== "update") this.#stateStale = true;
      switch (event.type) {
        case "update":
          return yield* this.#onUpdate(event.update);
        case "extension":
          return yield* this.#onExtension(event.method, event.params);
        case "permission":
          return this.#onPermission(event.id, event.params, child);
        case "elicitation":
          return this.#onElicitation(event.id, event.params);
        case "requestFailed":
          if (authenticationRequired(event.error)) {
            this.#host.recheckSignIn(this.#adapter.harness);
            this.#fail(this.#adapter.signIn.sessionHint);
          }
          return;
        case "authentication":
          return;
        case "processExited": {
          const how = event.code === null ? "killed by a signal" : `code ${event.code}`;
          return this.#ended(event.code === 0 ? null : `The agent exited (${how}). ${event.message}`);
        }
        case "exited":
          return this.#ended(event.reason === "" ? null : event.reason);
      }
    });

  readonly #onExtension = (method: string, params: unknown) =>
    Effect.gen({ self: this }, function* () {
      const kind = method === "_claude/rate_limit" ? text(at(params, "kind")) : null;
      const used = at(params, "utilization");
      // A refusal need not say how much is used: all of it is.
      const utilization = typeof used === "number" ? used : at(params, "status") === "rejected" ? 1 : null;
      if (kind !== null && utilization !== null) {
        this.#host.usage.recordRateLimit(this.#adapter.harness, kind, utilization, count(at(params, "resetsAt")));
        yield* this.#nudgeUsage();
      }
      // An adapter that speaks through its own notifications turns them into ordinary updates.
      for (const update of this.#adapter.protocol.extension(method, params)) yield* this.#onUpdate(update);
    });

  readonly #onUpdate = (given: unknown): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const { protocol } = this.#adapter;
      if (protocol.ignoreUpdate(given)) return;
      const update = protocol.rewriteUpdate(given);
      const kind = at(update, "sessionUpdate");
      if (kind === "_m4code/session_ended") return this.#ended(text(at(update, "error")));
      if (kind === "_m4code/steers_read") return this.#host.setUnheard(this.#id, false);
      const child = this.#children.sender(update);
      // Taking up work on its own, the agent is not done: it starts a turn of its own.
      this.#heard(update, child !== null);
      if (kind === "subagent_update") return this.#children.announce(update);
      if (kind === "session_message") return;
      if (child !== null) return this.#children.apply(child, update);
      // An agent that reports its compaction as a tool call finishes it with that call's update.
      const call = this.#compaction?.call ?? null;
      const news = call !== null && at(update, "toolCallId") === call ? callNews(update) : compactionNews(update);
      if (news !== null) return this.#onCompaction(news);
      if (this.#swallows(kind, update)) return;
      if (isNewWork(update)) {
        for (const report of this.#unread) report.heard = true;
        if (!this.#adapter.reportsSteersRead) this.#host.setUnheard(this.#id, false);
      }
      yield* this.#applyUpdate(kind, update);
    });

  /** Whether an update belongs to a hand-off summary or a compact command, whose words stay out of the conversation. */
  #swallows(kind: unknown, update: unknown): boolean {
    const chunk = kind === "agent_message_chunk" ? (text(at(update, "content", "text")) ?? "") : null;
    if (this.#brief !== null) {
      if (chunk !== null) {
        if (this.#brief.text.length < BRIEF_CHARS) this.#brief.text += chunk;
        return true;
      }
      // The brief is asked to use no tools; one that does anyway stays out of the visible transcript.
      if (kind === "agent_thought_chunk" || kind === "user_message_chunk" || kind === "tool_call" || kind === "tool_call_update" || kind === "plan") return true;
    }
    if (this.#compaction === null || this.#compaction.native) return false;
    if (chunk !== null) {
      if (this.#compaction.reply.length < COMPACT_REPLY_CHARS) this.#compaction.reply += chunk;
      return true;
    }
    return kind === "agent_thought_chunk" || kind === "user_message_chunk";
  }

  readonly #applyUpdate = (kind: unknown, update: unknown) =>
    Effect.gen({ self: this }, function* () {
      const [host, id, thread] = [this.#host, this.#id, this.#thread];
      const { title, context } = thread;
      const previousPlan = kind === "plan" ? thread.plan : null;
      if (kind === "usage_update" && this.#turn !== null && count(at(update, "used")) !== null && count(at(update, "size")) !== null) this.#turn.contextUpdated = true;
      const index = thread.apply(update);
      const entry = index === null ? undefined : thread.entryAt(index);
      if (index !== null && entry !== undefined) {
        this.#changed(index);
        if ("Tool" in entry) {
          const tool = entry.Tool;
          host.github.observe(id, this.#folder, entry, thread.toolFolder(tool.id));
          if (tool.subagent !== null) this.#children.sync(index, update);
          yield* this.#maybeNudgeAdvisor(index);
        }
      } else {
        this.#stateStale = true;
        // A hand-off echo that turned out to carry nothing was taken back after it went out.
        if (thread.entries.length < this.#owed.published) this.#schedulePublish();
      }
      this.#children.settleReported(update);
      // One column at a time: the row's title may have been renamed and its status is the turn's.
      if (thread.title !== title && thread.title !== null && host.db.setTitleIf(id, NEW_SESSION, thread.title)) host.publishRow(id);
      if (thread.context !== null && (thread.context[0] !== context?.[0] || thread.context[1] !== context[1])) {
        host.db.setContext(id, { used: thread.context[0], size: thread.context[1] });
        host.publishRow(id);
      }
      if (previousPlan !== null && !samePlan(previousPlan, thread.plan)) this.#prompting.monitor.notePlanUpdated();
      if (kind === "current_mode_update" || kind === "config_option_update") {
        this.#syncRow();
        // An agent that left read-only by itself has left the only thing that held it.
        if (this.#pendingSwitch === null) this.#restartForBlock(this.#agent.permission());
      }
      if (kind === "available_commands_update") this.#agent.recordCommands();
    });

  #onPermission(request: unknown, params: unknown, child: string | null): void {
    const respond = (outcome: object) => this.#agent.connection?.respond(request, { outcome });
    if (this.#brief !== null) {
      respond({ outcome: "cancelled" });
      return;
    }
    const call = at(params, "toolCall");
    const title = text(at(call, "title")) ?? "";
    const kind = text(at(call, "kind")) ?? "";
    // Full Access is the host's to grant on every adapter: the agent's own mode already skips its prompts, and the checks
    // that still reach the host (a path outside the working folder, an always-ask tool) are answered yes too. m4code's
    // own tools act only on what the user asked for, so their prompts are answered yes as well. A mode switch (a plan's
    // "ready to code?") is the user's to answer even under Full Access.
    const fullAccess = this.#agent.permission() === "full-access" && kind !== "switch_mode";
    if (fullAccess || (!["execute", "edit", "delete", "move"].includes(kind) && isOwnTool(title))) {
      respond(automaticOutcome(at(params, "options"), true));
      return;
    }
    if (this.#isReadOnlyWorker) {
      respond(automaticOutcome(at(params, "options"), false));
      // The refusal can end the turn (codex-acp's only refusal does); remember what was refused so the turn's notice
      // and the parent's report say why, instead of a bare "Stopped.".
      if (this.#turn !== null) this.#turn.refused = title;
      return;
    }
    const toolId = text(at(call, "toolCallId"));
    const tool = toolId === null ? null : ((child === null ? null : this.#children.tool(child, toolId)) ?? this.#thread.tool(toolId));
    const options = list(at(params, "options")).map((option): PermissionOption => ({
      id: text(at(option, "optionId")) ?? "",
      name: text(at(option, "name")) ?? "",
      kind: text(at(option, "kind")) ?? "",
    }));
    const shown = title === "" ? (tool?.title ?? "The agent asks for permission") : title;
    this.#waitOn({ kind: "permission", id: uuidv7(), title: shown, tool, options }, request, { kind: "agent" });
  }

  #onElicitation(request: unknown, params: unknown): void {
    if (this.#brief !== null || this.#isReadOnlyWorker) {
      this.#agent.connection?.respond(request, cancel());
      return;
    }
    const fields = parseElicitation(params, this.#adapter.protocol.elicitationNote);
    if (fields.length === 0) {
      this.#agent.connection?.respond(request, decline());
      return;
    }
    const title = text(at(params, "message")) ?? fields[0]?.title ?? "The agent has a question";
    this.#waitOn({ kind: "question", id: uuidv7(), title, fields }, request, { kind: "agent" });
  }

  #waitOn(shown: PendingRequest, acpId: unknown, asker: Asker): void {
    const [host, id] = [this.#host, this.#id];
    this.#questions.add({ shown, acpId, fields: shown.kind === "question" ? shown.fields : [], asker });
    this.#setStatus("needsYou", null);
    const row = host.db.thread(id);
    if (row !== null && isSubagent(row) && !row.native) host.subagents.notifyBlocked(row, shown);
    host.notify(id, row?.title ?? "", shown.title, "needsYou");
  }

  // ---- turns ---------------------------------------------------------------------------------------------------------

  readonly #turnEnded = (generation: number, result: { readonly value: unknown } | { readonly error: string }) =>
    Effect.suspend(() => {
      const turn = this.#turn;
      // An answer for a turn a rewind already dropped: what it says about the thread is no longer true.
      if (turn === null || turn.generation !== generation) return Effect.void;
      if ("error" in result) {
        // The agent's pipes are gone: the exit that follows ends this session and says why the turn failed, so keep the
        // turn for it and stop taking messages.
        if (result.error === AGENT_GONE) {
          this.#gone = true;
          return Effect.void;
        }
        this.#settleSteered(null);
        return this.#finishTurn(result);
      }
      this.#settleSteered(list(at(result.value, "_meta", "m4code", "unreadSteers")).flatMap((words) => text(words) ?? []));
      // Stop took these back from the agent. Only the user says whether they are still wanted.
      for (const dropped of list(at(result.value, "_meta", "m4code", "droppedSteers"))) {
        const words = this.#steeredWords.get(text(dropped) ?? "");
        if (words !== undefined) this.#notice(`Stopped before the agent read “${firstChars(words, 200)}”. Send it again if you still want it.`);
      }
      this.#steeredWords.clear();
      // The agent can answer a prompt while a background command or subagent still runs, then resume by itself: keep the
      // turn held (and the session working) until that settles. A steer waiting for this answer is sent now instead: the
      // hold could outlast the work.
      const done = (text(at(result.value, "stopReason")) ?? "end_turn") === "end_turn";
      // Nor is a subagent's report kept waiting for it.
      const waits = isFollowUp(this.#queue[0]) || this.#queue.some((message) => this.#host.subagents.isReport(message));
      if (done && !waits && this.#adapter.protocol.worksUnprompted && this.#toolRunningFrom(turn.from)) {
        turn.hold = { result: result.value, from: turn.from, heard: this.#now(), closed: false };
        return Effect.void;
      }
      return this.#finishTurn(result);
    });

  /** A tool call at or after `from` has not settled. Background tools outlive the turn that started them and wake the
   * session when they report back. */
  #toolRunningFrom(from: number): boolean {
    return this.#thread.entries.slice(from).some((entry) => "Tool" in entry && !entry.Tool.background && isUnsettled(entry.Tool));
  }

  /** When and why the held turn ends if nothing more arrives. */
  #holdDue(): { readonly at: number; readonly reason: string } | null {
    const hold = this.#turn?.hold;
    if (!hold) return null;
    if (this.#toolRunningFrom(hold.from)) return { at: hold.heard + HOLD_LIMIT, reason: "tool inactivity timeout" };
    if (hold.closed) return { at: hold.heard + RESUMED_QUIET, reason: "step closed" };
    return { at: hold.heard + SILENCE_LIMIT, reason: "silent without a running tool" };
  }

  /** End the held turn with the answer its prompt gave. */
  readonly #letGo = (reason: string): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const hold = this.#turn?.hold;
      if (!hold || this.#turn === null) return;
      this.#turn.hold = null;
      this.#stateStale = true;
      yield* Effect.logInfo("held turn ended", { thread: this.#id, reason, silentSecs: Math.floor((this.#now() - hold.heard) / 1000) });
      yield* this.#finishTurn({ value: hold.result });
    });

  /**
   * The agent sent something: a held turn hears it, and with no turn at all, from an agent that works unprompted, new
   * words, thoughts or tool calls are work it took up on its own, which runs as a turn of its own until its step closes,
   * so the session reads as working while it does. A child's update keeps a held turn alive, but is never the parent's
   * own work.
   */
  #heard(update: unknown, fromChild: boolean): boolean {
    const { protocol } = this.#adapter;
    const hold = this.#turn?.hold;
    if (hold) {
      hold.heard = this.#now();
      hold.closed = protocol.closesStep(update);
      return false;
    }
    if (this.#turn !== null || fromChild || !isNewWork(update) || !protocol.worksUnprompted || !this.#canSteer) return false;
    this.#host.clearHeld(this.#id);
    const from = this.#thread.entries.length;
    // Work the agent took up itself starts without the last turn's plan.
    this.#thread.plan = [];
    this.#beginTurn(from).hold = { result: { stopReason: "end_turn" }, from, heard: this.#now(), closed: false };
    this.#idleDue = null;
    this.#setCacheDeadline(null);
    this.#turnStartedAt = this.#now();
    this.#setStatus("working", null);
    return true;
  }

  /** Record a run that starts at entry `from`, and make it the current turn. */
  #beginTurn(from: number): Turn {
    const { db } = this.#host;
    clearResumeOnStartup(db, this.#id);
    const run = db.startRun(this.#id, this.#adapter.harness, this.#agent.choice("model"), this.#thread.mode, this.#agent.choice("thought_level"), from);
    this.#spans = db.turnSpans(this.#id);
    this.#interrupted = false;
    this.#stateStale = true;
    this.#limitsDue = this.#now() + LIMITS_TICK;
    this.#turn = { run, generation: ++this.#generation, from, hold: null, prompted: false, contextUpdated: false, pausedIdle: null, refused: null };
    return this.#turn;
  }

  #endRun(turn: Turn, status: string, usage: unknown, error: readonly [kind: string, message: string] | null): void {
    // Whoever waits for this run to end reads the reply from the store next.
    this.#save();
    this.#host.db.endRun(turn.run, status, usage, error);
    // This turn's span is the last still open at its first entry; close it here instead of rereading every span.
    const at = this.#spans.findLastIndex((span) => span.entryIndex === turn.from && span.endedAt === null);
    if (at < 0) this.#spans = this.#host.db.turnSpans(this.#id);
    else this.#spans[at] = { ...this.#spans[at]!, endedAt: Date.now() };
  }

  /** The status between turns. A question answered by a later message is still open once the turn that asked it ends. */
  #rest(): void {
    this.#setStatus(this.#questions.isEmpty ? "idle" : "needsYou", null);
  }

  /** What the turn came to: a usage limit counts as a failure, also when the agent gave it as its answer. */
  #outcomeOf(result: { readonly value: unknown } | { readonly error: string }, compactReply: string | null): Outcome {
    const thread = this.#thread;
    if ("value" in result) {
      if (at(result.value, "stopReason") === "cancelled") return result;
      const limit = compactReply ?? thread.takeLimitReply();
      return limit === null ? result : { error: limit, limited: true };
    }
    // Codex streams the limit as the agent's reply before failing the turn with a generic error, and the error itself may
    // carry the limit's words: check both and take the reply back either way.
    const why = compactReply ?? result.error;
    const reply = thread.takeLimitReply();
    const limit = usageLimitMessage(why) ?? reply;
    return limit === null ? { error: why, limited: false } : { error: limit, limited: true };
  }

  readonly #finishTurn = (result: { readonly value: unknown } | { readonly error: string }): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const turn = this.#turn;
      if (turn === null) return;
      const [host, id, thread] = [this.#host, this.#id, this.#thread];
      this.#turn = null;
      this.#limitsDue = null;
      const startedAt = this.#turnStartedAt;
      this.#turnStartedAt = null;
      const brief = this.#brief;
      this.#brief = null;
      const kind = brief !== null ? "handoff" : this.#compaction !== null ? "compact" : "turn";
      // The agent's own compaction ends on its signal; one still open when the turn ends never confirmed success, and the
      // turn is not the compaction's to report.
      if (this.#compaction?.native) this.#endCompaction("the turn ended before it finished.");
      const compaction: Compaction | null = this.#compaction;
      // The brief for a queued handoff leaves the queue to whoever moves the session.
      const moving = brief !== null && this.#isMoving;
      const added = thread.entries.slice(turn.from);
      const nativeCompacted = added.some((entry) => "Notice" in entry && entry.Notice.event?.kind === "Compaction");
      const automatic = brief !== null || compaction?.automatic === true;
      // A streamed #123 must never attach #1 or #12, so mentions are read once the turn is over.
      for (const entry of added) if ("Agent" in entry) host.github.mentions(id, this.#folder, entry.Agent);
      thread.turnOver();
      this.#settleRunningTools(false);
      this.#questions.dismiss();
      const outcome = this.#outcomeOf(result, compaction === null ? null : usageLimitMessage(compaction.reply));
      const stop = "value" in outcome ? text(at(outcome.value, "stopReason")) : null;
      const completed = stop === "end_turn";
      const cancelled = stop === "cancelled";
      // Recorded once the outcome is final, so a usage limit the agent replied with counts as a failure.
      if (startedAt !== null) host.insight.record({ threadId: id, from: turn.from, startedAt, result: "value" in outcome ? outcome.value : null, kind });
      if (brief !== null) {
        const said = brief.text.trim();
        const summary = said.startsWith("HANDOFF:") ? said.slice("HANDOFF:".length).trim() : "";
        const usable = completed && summary !== "" && brief.text.length < BRIEF_CHARS && (this.#queue.length === 0 || host.queue.held(id));
        if (usable) brief.reply.send(summary);
        else brief.reply.drop();
      }
      const refused = compaction !== null && this.#adapter.protocol.compactRefusals.includes(compaction.reply.trim()) ? compaction.reply.trim() : null;
      const failure =
        compaction?.failure ??
        refused ??
        ("error" in outcome ? outcome.error : cancelled ? "it was stopped." : completed ? null : `the agent stopped early (${stop ?? "no reason"}).`);
      this.#endCompaction(failure);
      if (compaction === null && this.#idleDue === null && turn.pausedIdle !== null && this.#cacheDeadline !== null) this.#idleDue = Math.max(turn.pausedIdle, this.#now());
      if ("error" in outcome) return yield* this.#turnFailed(turn, outcome, { automatic, moving, compacted: compaction !== null });
      yield* this.#turnDone(turn, outcome.value, { automatic, moving, compacted: compaction !== null, nativeCompacted, completed, cancelled });
    });

  readonly #turnDone = (
    turn: Turn,
    value: unknown,
    was: { automatic: boolean; moving: boolean; compacted: boolean; nativeCompacted: boolean; completed: boolean; cancelled: boolean },
  ) =>
    Effect.gen({ self: this }, function* () {
      const [host, id, thread] = [this.#host, this.#id, this.#thread];
      const { harness } = this.#adapter;
      const usage = at(value, "usage");
      const opener = thread.entries[turn.from];
      // A slash command that reached the model (a skill, say) refreshed the cache like a message.
      const prompted = turn.prompted || (opener !== undefined && "User" in opener && (parseTurnUsage(usage)?.input_tokens ?? 0) > 0);
      const regular = was.completed && prompted && !was.compacted && !was.nativeCompacted && !was.automatic;
      if (was.completed && (was.compacted || prompted)) this.#armCache(usage, was.compacted, regular);
      const spent = usage === undefined ? null : thread.recordUsage(usage);
      if (spent !== null) {
        const given = at(usage, "costUsd") ?? at(usage, "cost", "amount");
        const cost = typeof given === "number" ? given : null;
        const tokens = { input: spent.input_tokens, output: spent.output_tokens, cached: spent.cached_read_tokens };
        host.db.addUsageSample(id, harness, this.#agent.choice("model"), tokens, cost);
        // Added to the row's totals rather than read and written back, so a turn never undoes them.
        host.db.addUsage(id, spent.input_tokens + spent.output_tokens, cost);
        host.publishRow(id);
      }
      const steered = this.#steerRestarting;
      this.#steerRestarting = false;
      this.#endRun(turn, was.cancelled ? "cancelled" : "completed", usage ?? null, null);
      // A brief m4code asked for and then stopped is not the user's turn to report, and a cancel for a steer goes straight
      // on with the steered message.
      if (was.cancelled && !steered && !was.compacted && !was.automatic) {
        // A Stop from outside is what ended it, whatever was refused before.
        const refused = this.#interrupted ? "" : (turn.refused?.trim() ?? "");
        this.#notice(refused === "" ? "Stopped." : `Stopped: read-only mode refused ${firstChars(refused, 200)}.`, refused !== "");
      }
      yield* this.#followWorktree(turn.from);
      host.usage.refreshAfterTurn(harness);
      this.#save();
      const stopped = was.cancelled || this.#interrupted;
      this.#interrupted = false;
      // Stop leaves unsent messages editable in the queue, including deferred steers.
      if (stopped && !steered && !was.moving && this.#queue.length > 0) this.#stopQueue();
      // A queued message starts before the status is touched, so the session goes from one turn straight to the next
      // instead of reading idle, or finished, in between.
      if (!stopped || steered) yield* this.#sendNext();
      if (this.#turn !== null) return;
      if (
        was.completed &&
        !was.automatic &&
        !stopped &&
        this.#queue.length === 0 &&
        this.#questions.isEmpty &&
        this.#isCloseNudge() &&
        this.#prompting.monitor.needsVerification()
      ) {
        this.#prompting.monitor.noteVerifyNudged();
        this.#notice("Asked the agent to verify its edits.");
        yield* this.#onSend(this.#message(VERIFY_NUDGE_PROMPT), false);
        if (this.#turn !== null) return;
      }
      this.#rest();
      if (was.automatic || stopped || this.#queue.length > 0 || !this.#questions.isEmpty) return;
      yield* this.#announce(turn, was.completed, regular);
    });

  /** The session is done with what it was asked: say so, and tidy up. */
  readonly #announce = (turn: Turn, completed: boolean, regular: boolean) =>
    Effect.suspend(() => {
      const [host, id] = [this.#host, this.#id];
      this.#afterCleanup(turn, completed);
      // A hold means a switch or handoff may continue the session, so only say it is done if that does not happen.
      if (host.queue.held(id)) {
        this.#heldAnnounce = { turn, regular };
        return Effect.void;
      }
      this.#heldAnnounce = null;
      return this.#announceFinished(turn, regular);
    });

  readonly #announceFinished = (turn: Turn, regular: boolean) =>
    Effect.suspend(() => {
      const [host, id] = [this.#host, this.#id];
      host.notify(id, host.db.thread(id)?.title ?? "", "Finished.", "finished");
      return regular && turn.contextUpdated ? this.#compactOverLimit() : Effect.void;
    });

  /** The queue hold lifted with no turn to carry on to: say the held turn is finished after all. */
  readonly #announceHeld = () =>
    Effect.suspend(() => {
      const pending = this.#heldAnnounce;
      if (pending === null) return Effect.void;
      const [host, id] = [this.#host, this.#id];
      if (this.#turn !== null || host.queue.held(id)) return Effect.void;
      this.#heldAnnounce = null;
      if (this.#queue.length > 0 || !this.#questions.isEmpty) return Effect.void;
      const thread = host.db.thread(id);
      if (this.#gone || this.#finished || thread === null || thread.closedAt !== null) return Effect.void;
      return this.#announceFinished(pending.turn, pending.regular);
    });

  /** The turn that tidied up after a finished pull request is over: the session can be closed. */
  #afterCleanup(turn: Turn, completed: boolean): void {
    const [host, id] = [this.#host, this.#id];
    if (!completed || this.#origins.get(turn.from)?.kind !== "githubCleanup" || !host.settings().auto_close_github) return;
    if (this.#thread.entries.slice(turn.from + 1).some((entry) => "User" in entry)) return;
    if (!host.db.advanceCleanup(id, "running", "ready")) return;
    if (host.github.isViewed(id)) host.github.defer(id);
    else host.github.refresh();
  }

  readonly #compactOverLimit = () =>
    Effect.suspend(() => {
      const settings = this.#host.settings();
      const limit = Math.min(Math.max(settings.auto_compact_k, 1), 10_000);
      const used = this.#thread.context?.[0] ?? 0;
      if (!settings.auto_compact || this.#thread.context === null || used < limit * 1_000) return Effect.void;
      return this.#compactAutomatically(`it reached ${Math.floor(used / 1_000)}k tokens, past the Auto-compact limit of ${limit}k`);
    });

  readonly #turnFailed = (turn: Turn, { error: why, limited }: { error: string; limited: boolean }, was: { automatic: boolean; moving: boolean; compacted: boolean }) =>
    Effect.gen({ self: this }, function* () {
      const [host, id] = [this.#host, this.#id];
      const steered = this.#steerRestarting;
      this.#steerRestarting = false;
      if (steered && !limited) {
        this.#endRun(turn, "cancelled", null, null);
        yield* this.#sendNext();
        if (this.#turn === null) this.#rest();
        return;
      }
      // An agent can answer a stop with an error too.
      const stopped = this.#interrupted && !was.moving;
      if (stopped && this.#queue.length > 0) this.#stopQueue();
      this.#endRun(turn, "failed", null, [limited ? "usage_limit" : "error", why]);
      if (was.automatic) {
        if (!stopped) yield* this.#sendNext();
        if (this.#turn === null) this.#setStatus("idle", null);
        return;
      }
      const title = host.db.thread(id)?.title ?? "";
      // What is next in the queue may be for another agent, which has no such trouble, or be a parent's follow-up, which
      // nobody else would ever send.
      const moves = !stopped && this.#leavesNext;
      const row = host.db.thread(id);
      const next = this.#queue[0];
      const followsUp = !stopped && row !== null && next !== undefined && (isFromParent(row, next) || host.subagents.isReport(next));
      if (!limited) {
        // The compaction notice already gives the reason.
        if (!was.compacted) this.#changed(this.#thread.notice(why, true));
        this.#setStatus("failed", why);
        host.notify(id, title, why, "failed");
        if (moves || followsUp) yield* this.#sendNext();
        return;
      }
      // The strip above the composer shows the limit; the transcript only loses the agent's words for it.
      this.#changed(this.#thread.entries.length);
      this.#setStatus("limited", why);
      const resumes = !moves && host.settings().limit_policy.kind === "autoResume" && row !== null && !isSubagent(row);
      host.notify(id, title, resumes ? `${why.trim()} The turn carries on by itself once the usage window resets.` : why, "limited");
      if (moves) yield* this.#sendNext();
      else host.usage.applyLimitPolicy(id);
      host.usage.refreshAfterTurn(this.#adapter.harness);
    });

  /**
   * Claude Code moves itself into a worktree with its own tools, and back. After a turn that did, the session's folder
   * follows without restarting the agent; a boundary keeps the earlier entries' relative paths on the folder they were
   * written in.
   */
  readonly #followWorktree = (from: number) =>
    Effect.gen({ self: this }, function* () {
      const { followed } = this.#adapter.worktree;
      const { sessionId } = this.#agent;
      const moved = this.#thread.entries.slice(from).some((entry) => "Tool" in entry && entry.Tool.status === "Done" && isNativeWorktreeTool(entry.Tool.title));
      if (followed === null || sessionId === null || !moved) return;
      const { workspace, db, publishRow } = this.#host;
      const main = yield* workspace.mainCheckout(this.#folder);
      const folder = main === null ? null : yield* followed(sessionId, main);
      if (main === null || folder === null || workspace.isSameFolder(folder, this.#folder)) return;
      const old = this.#folder;
      this.#folder = folder;
      const isMain = workspace.isSameFolder(folder, main);
      db.setFolder(this.#id, folder, isMain ? null : folder);
      this.#changed(this.#thread.entries.push({ WorkspaceBoundary: old }) - 1);
      const name = folder.split(/[/\\]/).findLast((part) => part !== "") ?? folder;
      this.#notice(isMain ? "Followed the agent back to the main checkout." : `Followed the agent into worktree ${name}.`);
      publishRow(this.#id);
    });

  // ---- usage and advice ----------------------------------------------------------------------------------------------

  /** While a turn runs, warn the model near its usage limit, or earlier when it spends faster than the clock. */
  readonly #nudgeUsage = () =>
    Effect.gen({ self: this }, function* () {
      if (this.#turn === null || this.#turn.hold !== null || !this.#canSteer) return;
      const [host, { harness }] = [this.#host, this.#adapter];
      const settings = host.settings();
      if (!settings.notify_model_on_limit) return;
      const { input_tokens, output_tokens } = this.#thread.cacheUsage;
      const usage = host.usage.limits(harness, this.#agent.choice("model"));
      const nudge = this.#runway.observe(usage, input_tokens + output_tokens, settings.limit_policy.kind === "handoff", this.#now());
      if (nudge !== null) {
        this.#notice(`Approaching the ${nudge.windowLabel} usage limit (${nudge.percentUsed}%) — told the agent.`);
        // Don't cancel a running turn just for this.
        yield* this.#onSend(this.#message(nudge.message), this.#agent.liveSteering !== "interruptRestart");
        return;
      }
      const pace = this.#evaluatePace();
      if (pace !== null && (yield* this.#deliverHidden(pace.message, pace.notice))) this.#prompting.pace.commit(pace);
    });

  #evaluatePace(): PaceNudge | null {
    if (this.#brief !== null || this.#compaction !== null) return null;
    const [host, { harness, name, mcpOff }] = [this.#host, this.#adapter];
    const settings = host.settings();
    const thread = settings.notify_model_on_limit ? host.db.thread(this.#id) : null;
    if (thread === null || isSubagent(thread)) return null;
    const windows = host.usage.paceWindows(harness, this.#agent.choice("model") ?? thread.model);
    if (windows.length === 0) return null;
    const delegates = !settings.m4code_tools_off.includes("sessions") && !mcpOff.includes("delegate");
    const now = this.#now();
    return this.#prompting.pace.evaluate(name, windows, delegates ? host.usage.peers(harness, now) : [], now);
  }

  #isCloseNudge(): boolean {
    const model = this.#agent.choice("model") ?? this.#host.db.thread(this.#id)?.model ?? null;
    return hasCloseNudges(this.#host.settings(), this.#adapter.harness, model);
  }

  #hasRunningTool(): boolean {
    return this.#thread.entries.some((entry) => "Tool" in entry && entry.Tool.status === "Running");
  }

  readonly #maybeNudgeAdvisor = (index: number) =>
    Effect.gen({ self: this }, function* () {
      if (this.#interrupted || this.#turn === null || this.#turn.hold !== null || this.#brief !== null || this.#compaction !== null) return;
      const entry = this.#thread.entries[index];
      const close = this.#isCloseNudge();
      const outcome = entry !== undefined && "Tool" in entry ? this.#prompting.monitor.observe(entry.Tool, { close }) : null;
      const thread = this.#host.db.thread(this.#id);
      if (outcome === null) {
        if (thread !== null && !isSubagent(thread)) yield* this.#maybeNudgeProgress();
        return;
      }
      if (outcome === "delegated") {
        this.#prompting.waiting = null;
        return;
      }
      if (thread === null) return;
      const isEditNudge = outcome.nudge !== "loop" && "editFailures" in outcome.nudge;
      if (isSubagent(thread) && !isEditNudge) return;
      const why =
        outcome.nudge === "loop"
          ? "repeating tool calls"
          : "editFailures" in outcome.nudge
            ? `${outcome.nudge.editFailures} failed edits${outcome.nudge.file ? ` on ${outcome.nudge.file}` : ""}`
            : `${outcome.nudge.failures} consecutive tool failures`;
      const nudge = { prompt: loopNudgePrompt(outcome.nudge), notice: `Nudged the agent to reassess (${why}).` };
      if (yield* this.#deliverHidden(nudge.prompt, nudge.notice)) {
        this.#prompting.monitor.noteNudged();
        return;
      }
      if (
        close &&
        this.#agent.liveSteering === "interruptRestart" &&
        this.#prompting.monitor.canRestart() &&
        !this.#hasRunningTool() &&
        this.#questions.isEmpty &&
        this.#queue.length === 0
      ) {
        this.#prompting.monitor.noteRestarted();
        this.#notice(`Restarted the turn to reassess (${why}).`);
        this.#restartWith(this.#message(loopNudgePrompt(outcome.nudge, true)));
        return;
      }
      this.#prompting.monitor.noteNudged();
      this.#prompting.waiting = nudge;
    });

  readonly #maybeNudgeProgress = () =>
    Effect.gen({ self: this }, function* () {
      const reminder = this.#prompting.monitor.stalePlanPrompt(this.#thread.plan);
      if (reminder === null) return;
      if (yield* this.#deliverHidden(reminder, null)) {
        this.#prompting.monitor.notePlanNudged();
        return;
      }
      if (
        this.#agent.liveSteering === "interruptRestart" &&
        !this.#hasRunningTool() &&
        this.#questions.isEmpty &&
        this.#queue.length === 0
      ) {
        this.#prompting.monitor.notePlanNudged();
        this.#restartWith(this.#message(reminder));
      }
    });

  /**
   * Try to tell the agent something mid-turn that the user sees only as `notice`. False when the agent has no way to take
   * it without disturbing the turn, and the caller keeps it for the next prompt. `patience` is how long the agent gets to
   * answer before the words are given up on: a report the user will read waits as long as a steered message does, while a
   * nudge must not hold the session hostage.
   */
  readonly #deliverHidden = (words: string, notice: string | null, recall = false, patience: "90 seconds" | "5 seconds" = "5 seconds") =>
    Effect.gen({ self: this }, function* () {
      // A turn held open, or compacting, or writing a hand-off has no one who would read it.
      const turn = this.#turn;
      if (!this.#canSteer || this.#agent.liveSteering !== "sessionSteering" || turn === null) return false;
      if (turn.hold !== null || this.#compaction !== null || this.#brief !== null) return false;
      // As with a steered message, a stop or interrupt arriving while the agent answers takes the words back.
      const taken = yield* this.#unlessStopped(this.#agent.inject([{ type: "text", text: words }], patience, recall));
      if (taken !== true) return false;
      this.#host.setUnheard(this.#id, true);
      this.#thread.expectEcho(words);
      if (notice !== null) this.#notice(notice);
      return true;
    });

  // ---- the end of the agent ------------------------------------------------------------------------------------------

  #ended(why: string | null): void {
    const [host, id] = [this.#host, this.#id];
    // The parent is gone before its native children stop; their end must not release a held finish for it.
    host.clearHeld(id);
    this.#heldAnnounce = null;
    this.#agent.terminate();
    this.#stateStale = true;
    this.#endCompaction("the agent stopped.");
    this.#idleDue = null;
    this.#setCacheDeadline(null);
    // The next send starts a fresh session that reopens the stored one.
    this.#finished = true;
    const turn = this.#turn;
    this.#turn = null;
    if (turn !== null) this.#endRun(turn, "failed", null, ["exited", why ?? AGENT_GONE]);
    this.#turnStartedAt = null;
    this.#questions.clear();
    this.#settleRunningTools(true);
    // Some adapters exit right after reporting a limit. Keep the pending resume and its deadline.
    if (host.db.thread(id)?.status !== "limited") {
      if (why === null) this.#setStatus("stopped", turn === null ? null : "Stopped");
      else {
        this.#changed(this.#thread.notice(why, true));
        this.#fail(why);
      }
    }
    this.#save();
  }

  #fail(why: string): void {
    const title = this.#host.db.thread(this.#id)?.title ?? "";
    this.#host.clearHeld(this.#id);
    this.#heldAnnounce = null;
    this.#host.fork(Effect.logWarning("session failed", { thread: this.#id, harness: this.#adapter.harness, why }));
    this.#setStatus("failed", why);
    this.#host.notify(this.#id, title, why, "failed");
  }

  // ---- publishing ----------------------------------------------------------------------------------------------------

  /** Add a line to the conversation. */
  #notice(words: string, error = false): void {
    this.#changed(this.#thread.notice(words, error));
  }

  #settleRunningTools(all: boolean): void {
    if (this.#owed.settleTools(this.#thread.entries, all)) this.#schedulePublish();
    this.#children.end(all);
  }

  /** Entry `index` changed: mark it for the next publish and the next save. */
  #changed(index: number): void {
    this.#owed.changed(index);
    this.#active = true;
    this.#schedulePublish();
  }

  #schedulePublish(): void {
    this.#publishDue ??= this.#now() + PUBLISH_INTERVAL;
    this.#saveDue ??= this.#now() + SAVE_INTERVAL;
  }

  /** Send what changed since the last publish. Everything that tells clients about the thread itself calls this first, so
   * they never hear that a turn ended before they have its last words. */
  #flushPublish(): void {
    this.#publishDue = null;
    this.#owed.publish(this.#host, this.#id, this.#thread.entries, this.#origins);
    // The request it waits on, else its running step.
    const step = this.#questions.shown[0]?.title ?? currentStepOf(this.#thread.entries, this.#folder, this.#turn !== null);
    this.#host.setCurrentStep(this.#id, step);
    this.#children.publish();
  }

  /** A user message joins the conversation, saying how it arrived when that was not the composer's usual send. */
  #sent(words: string, origin: EntryOrigin | null, expectedEcho: string | null): number | null {
    const index = this.#thread.sent(words);
    if (index === null) return null;
    if (expectedEcho !== null) this.#thread.expectEcho(expectedEcho);
    if (origin === null) this.#origins.delete(index);
    else this.#origins.set(index, origin);
    this.#changed(index);
    return index;
  }

  #save(): void {
    this.#saveDue = null;
    this.#touchActivity();
    this.#owed.save(this.#host, this.#id, this.#thread.entries, this.#origins);
    this.#children.save(this.#now());
  }

  /** The row's last activity, written at most once a save rather than once a chunk. */
  #touchActivity(): void {
    if (this.#active) this.#host.db.touchActivity(this.#id, this.#now());
    this.#active = false;
  }

  /** Mirror the live agent onto the row, keeping a pending model and effort chosen for the replacement. */
  #syncRow(): void {
    const agent = this.#agent;
    if (this.#pendingSwitch === null) {
      agent.syncRow();
      return;
    }
    const [host, id] = [this.#host, this.#id];
    // A permission that waits for the restart is the row's already.
    if (this.#pendingSwitch.block === undefined) host.db.setOptions(id, null, null, agent.permission());
    host.publishRow(id);
  }

  #state(): ThreadState {
    const { db } = this.#host;
    const { plan, commands, config, modes, mode, cacheUsage, context } = this.#thread;
    const expired = this.#cacheDeadline !== null && this.#now() >= this.#cacheDeadline;
    return {
      plan,
      commands,
      config,
      modes,
      mode,
      cacheUsage,
      pending: this.#questions.shown,
      queued: [...this.#queue],
      turnStartedAt: this.#turnStartedAt,
      ...(expired ? { cacheExpired: true } : {}),
      ...(expired && (context?.[0] ?? 0) >= COLD_PIVOT_TOKENS ? { coldPivot: true } : {}),
      checkpoints: this.#checkpoints,
      turns: this.#spans,
      configErrors: [...this.#agent.configErrors],
      attachedGithub: db.attachedGithub(this.#id),
      linkedSessions: db.linkedSessions(this.#id),
    };
  }

  #publishState(): void {
    this.#stateStale = false;
    const state = this.#state();
    if (this.#lastState !== null && isDeepStrictEqual(this.#lastState, state)) return;
    this.#flushPublish();
    this.#host.setLiveState(this.#id, state);
    this.#host.publishThread({ type: "state", threadId: this.#id, state }, this.#id);
    this.#lastState = state;
  }

  #setStatus(status: ThreadStatus, reason: string | null): void {
    const [host, id] = [this.#host, this.#id];
    // The entries first, so a turn is never shown as over ahead of its last words, and the row second, with its activity
    // current.
    this.#flushPublish();
    this.#stateStale = true;
    const row = host.db.thread(id);
    if (row === null || (row.status === status && row.statusReason === reason)) return;
    this.#touchActivity();
    // Status and why only: the row's other columns belong to whoever else writes them.
    host.db.setStatus(id, status, reason, status === "working" && this.#compaction === null);
    if (!BUSY.includes(status)) host.setCurrentStep(id, null);
    host.publishRow(id);
  }

  #setCacheDeadline(deadline: number | null): void {
    this.#cacheDeadline = deadline;
    this.#host.setCacheDeadline(this.#id, deadline);
  }
}

/** Nobody will answer this command any more: tell whoever waits. */
function dropReply(command: SessionCommand): void {
  if ("reply" in command) command.reply.drop();
  if (command.type === "redirectChild") command.accepted.drop();
  if (command.type === "ask" && command.asker.kind === "tool") command.asker.reply.drop();
}
