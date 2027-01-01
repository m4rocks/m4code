/** The tools that change sessions: their model, a new one, a message to one, moving one to another device, closing. */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { Effect } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { timeLeft, word, MAX_PROMPT } from "../agents/args.ts";
import { effortRefusal, findModel } from "../agents/models.ts";
import { saidInLastTurn } from "../agents/reports.ts";
import type { SubagentTools } from "../agents/subagents.ts";
import { Failure, failure, messageOf } from "../base/errors.ts";
import { at, count, text } from "../base/json.ts";
import { charCount } from "../base/text.ts";
import { isBusy } from "../core/sessions.ts";
import { checkName } from "../git/worktree-names.ts";
import { crossingRefusal } from "../harness/capabilities.ts";
import type { Host } from "../host.ts";
import { seedImportedHistory } from "../peers/replication.ts";
import { resolveDevice } from "../peers/targets.ts";
import { decideSteer } from "../session/rules.ts";
import * as d from "../store/decode.ts";
import { enabledHarnessesList } from "../store/settings.ts";
import { entry, harness as harnessName, permission } from "../store/wire.ts";
import { createThread, newMessage, storeThread } from "../threads/create.ts";
import { deleteMoved, setClosed, turnEnds } from "../threads/end.ts";
import { handoff, setOptions } from "../threads/move.ts";
import type { Gate } from "./consent.ts";
import { type Forward, originOf, PEER_PATIENCE_MS, targetOf } from "./routing.ts";
import { pathLabel, statusLabel, UNKNOWN_ID } from "./sessions.ts";

/** How long work waits for a turn to end: one that never ends must not act hours later. */
const HANDOFF_PATIENCE_MS = 30 * 60 * 1000;
const HANDOFF_POLL_MS = 500;
const NO_MESSAGE_ID = "Pass the target session's `id`, from list_code_sessions or search_sessions.";
const NO_CLOSE_ID = "Pass the session's `id`, from list_code_sessions or search_sessions.";

/** A session as it travels to another device. */
interface Transfer {
  readonly title: string;
  readonly projectName: string | null;
  readonly harness: Harness;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permission: Permission | null;
  /** It may write only in its project, on the next device too. */
  readonly projectOnly?: boolean;
  readonly entries: readonly Entry[];
}

const transferOf: d.Decoder<Transfer> = (value) => {
  const fields = d.object(value, "struct SessionTransfer");
  return {
    title: d.required(fields, "title", d.string),
    projectName: d.maybe(fields, "projectName", d.string),
    harness: d.required(fields, "harness", harnessName),
    model: d.maybe(fields, "model", d.string),
    effort: d.maybe(fields, "effort", d.string),
    permission: d.maybe(fields, "permission", permission),
    ...(d.maybe(fields, "projectOnly", d.boolean) === true ? { projectOnly: true } : {}),
    entries: d.required(fields, "entries", d.array(entry)),
  };
};

const readTransfer = (value: unknown, label: string): Effect.Effect<Transfer, Failure> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(transferOf(value));
    } catch (error) {
      return Effect.fail(failure(`${label}: ${messageOf(error)}`));
    }
  });

const parsed = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const checkEffort = (effort: string | null): Effect.Effect<void, Failure> =>
  Effect.suspend(() => {
    const refused = effort === null ? null : effortRefusal(effort);
    return refused === null ? Effect.void : Effect.fail(refused);
  });

const startLocation = (folder: string, worktree: string | null) =>
  worktree === null ? folder : `${folder}, opening or creating worktree ${worktree}`;

/** The name a question gives a session on this desktop, and where it works. */
const named = (thread: ThreadSummary) => `the session “${thread.title}” (id ${thread.id}) in ${thread.cwd}`;

export interface ManagingNeeds {
  readonly forward: Forward;
  readonly peers: () => readonly PeerSummary[];
  readonly subagents: SubagentTools;
}

export function managing(host: Host, needs: ManagingNeeds) {
  const availableModels = host.harnesses.models;
  /** How a model reads to the user, for one going to another desktop, which may offer models this one does not know. */
  const readable = (named: string) =>
    Effect.map(availableModels, (models) => {
      const found = findModel(models, named);
      return found instanceof Failure ? named : found.name;
    });
  const findNamed = (named: string) =>
    Effect.flatMap(availableModels, (models) => {
      const found = findModel(models, named);
      return found instanceof Failure ? Effect.fail(found) : Effect.succeed(found);
    });

  // ---- models ------------------------------------------------------------------------------------------------------

  const setModelLocal = (asking: string, args: unknown, gate: Gate): Effect.Effect<string, Failure> =>
    Effect.gen(function* () {
      const targetId = word(args, "id") ?? asking;
      const self = asking !== "" && targetId === asking;
      const wanted = word(args, "model");
      const effort = word(args, "effort");
      yield* checkEffort(effort);
      const thread = host.db.thread(targetId);
      if (thread === null) return yield* failure(self ? "m4code doesn't know this session." : `No session has id “${targetId}”.`);
      if (wanted === null) {
        if (effort === null) return yield* failure("Give a model (as list_models prints it), an effort, or both.");
        setOptions(host, targetId, null, effort);
        return self ? `Effort is now ${effort} from the next request.` : `Effort for “${thread.title}” is now ${effort}.`;
      }
      const model = yield* findNamed(wanted);
      if (model.harness === thread.harness) {
        setOptions(host, targetId, model.id, effort);
        return self
          ? `Switched to ${model.name} from the next request. The system prompt may still name the previous model; ignore that.`
          : `Switched “${thread.title}” (id ${thread.id}) to ${model.name}.`;
      }
      const agent = host.adapter(model.harness).name;
      // Moving another session to another agent runs it. Moving this one changes nothing about what it may do.
      if (!self) {
        yield* gate(() => {
          const now = host.db.thread(targetId) ?? thread;
          return {
            kind: "handoff",
            permission: now.permission,
            headline: "hand another session over to another agent",
            detail: `Hand ${named(now)} over from ${host.adapter(now.harness).name} to ${model.name} (${agent}).`,
            message: null,
          };
        });
      }
      // After the running turn when this session asks for itself or the other is busy, else at once, so the caller hears
      // whether it worked.
      const move = handoff(host, targetId, { harness: model.harness, model: model.id, effort });
      if (!self && !isBusy(host.db.thread(targetId)?.status ?? "stopped")) {
        yield* move.pipe(Effect.mapError((error) => failure(error.message)));
        return `Handed “${thread.title}” (id ${thread.id}) over to ${model.name} (${agent}).`;
      }
      host.fork(
        Effect.gen(function* () {
          if (!(yield* turnEnds(host, targetId, HANDOFF_PATIENCE_MS, HANDOFF_POLL_MS))) return;
          yield* move.pipe(
            Effect.catch((error) => Effect.logWarning("handoff failed", { thread: targetId, why: error.message })),
          );
        }),
      );
      return self
        ? `m4code hands this conversation to ${model.name} (${agent}) as soon as this turn ends, so end your turn now: reply in one line and make no more tool calls.`
        : `“${thread.title}” (id ${thread.id}) is busy; m4code will hand it over to ${model.name} (${agent}) as soon as its current turn ends.`;
    });

  const setModel = (asking: string, args: unknown, gate: Gate) =>
    Effect.gen(function* () {
      const targetId = word(args, "id") ?? asking;
      const peer = yield* targetOf(host, targetId, word(args, "device"));
      if (peer === null) return yield* setModelLocal(asking, args, gate);
      const model = word(args, "model");
      // A new model there may hand the session over to another agent, which only that desktop can tell.
      if (model !== null) {
        const name = yield* readable(model);
        yield* gate(() => ({
          kind: "handoff",
          permission: "unknown",
          headline: "switch the model of a session on another computer",
          detail: `Switch the session with id ${targetId} on ${peer.hostName} to ${name}.`,
          message: null,
        }));
      }
      const { device: _, ...rest } = (args ?? {}) as Record<string, unknown>;
      return yield* needs.forward(peer, "set_model", { ...rest, id: targetId }, asking);
    });

  // ---- starting ----------------------------------------------------------------------------------------------------

  /** A project by name, or a folder, relative to the asking session's. It has to be one m4code may use. */
  const resolveFolder = (asking: string, wanted: string): Effect.Effect<string, Failure> =>
    Effect.suspend(() => {
      const projects = host.db.projects();
      const lower = wanted.toLowerCase();
      let path = projects.find((project) => project.name.toLowerCase() === lower)?.path;
      if (path === undefined) {
        const thread = asking === "" ? null : host.db.thread(asking);
        path = !isAbsolute(wanted) && thread !== null ? join(thread.cwd, wanted) : wanted;
        try {
          path = realpathSync.native(path);
        } catch {
          // Said below.
        }
      }
      let folder = false;
      try {
        folder = statSync(path).isDirectory();
      } catch {
        folder = false;
      }
      if (!folder) {
        const names = projects.map((project) => project.name).join(", ");
        return Effect.fail(failure(`No project or folder “${wanted}”. Projects: ${names}.`));
      }
      if (!host.folders.allows(path)) return Effect.fail(failure("That folder is outside the folders m4code may use."));
      return Effect.succeed(path);
    });

  /** `from`: the agent that asked, which may not reach every other one. */
  const startLocal = (asking: string, origin: EntryOrigin | null, from: Harness | null, args: unknown, gate: Gate) =>
    Effect.gen(function* () {
      const settings = host.settings.current;
      const wanted = word(args, "folder");
      if (wanted === null) {
        const names = host.db
          .projects()
          .map((project) => project.name)
          .join(", ");
        return yield* failure(`Say which project or folder to open it in (the folder argument). Projects: ${names}.`);
      }
      const path = yield* resolveFolder(asking, wanted);
      const worktree = word(args, "worktree");
      if (at(args, "worktree") !== undefined) {
        const reason = checkName(worktree ?? "");
        if (reason !== null) return yield* failure(reason);
        if (worktree?.toLowerCase() === "main") return yield* failure("Omit worktree to start in the project folder.");
      }
      const available = yield* availableModels;
      const named = word(args, "model");
      const chosen = named === null ? null : yield* findNamed(named);
      const harness =
        chosen?.harness ??
        (available.find((model) => model.harness === settings.harness) ?? available[0])?.harness ??
        settings.harness;
      const refused = from === null ? null : crossingRefusal(settings, from, harness);
      if (refused !== null) return yield* failure(refused);
      const prompt = word(args, "prompt");
      if (prompt !== null && charCount(prompt) > MAX_PROMPT) {
        return yield* failure(
          `The first message is too long (${MAX_PROMPT} characters at most). Shorten it, or write the details to a file and point to it.`,
        );
      }
      const effort = word(args, "effort");
      yield* checkEffort(effort);
      yield* gate(() => ({
        kind: "start",
        permission: host.settings.current.new_session.permission_mode,
        headline: "start a new session",
        detail: `Start a ${host.adapter(harness).name} session in ${startLocation(path, worktree)}${chosen === null ? "" : ` with ${chosen.name}`}.`,
        message: prompt,
      }));
      const thread = yield* createThread(host, {
        cwd: path,
        ...(worktree === null ? {} : { worktreeName: worktree }),
        harness,
        model: chosen?.id ?? null,
        effort,
        ...(prompt === null ? {} : { prompt }),
        ...(origin === null ? {} : { origin }),
        anywhere: true,
      }).pipe(Effect.mapError((error) => failure(error.message)));
      if (asking !== "") host.live.link(asking, thread.id);
      return `Started “${thread.title}” (id ${thread.id}) in ${thread.cwd}.`;
    });

  const start = (asking: string, args: unknown, gate: Gate) =>
    Effect.gen(function* () {
      const peer = yield* resolveDevice(host, word(args, "device"));
      if (peer === null) {
        return yield* startLocal(asking, originOf(host, asking), host.db.thread(asking)?.harness ?? null, args, gate);
      }
      const model = word(args, "model");
      const modelName = model === null ? null : yield* readable(model);
      const worktree = word(args, "worktree");
      const location = startLocation(`“${word(args, "folder") ?? ""}”`, worktree);
      yield* gate(() => ({
        kind: "start",
        permission: "unknown",
        headline: "start a new session on another computer",
        detail: `Start a session on ${peer.hostName} in ${location}${modelName === null ? "" : ` with ${modelName}`}.`,
        message: word(args, "prompt"),
      }));
      // Older peers must reject the request instead of ignoring the worktree and running in the main checkout.
      const reply = yield* at(args, "worktree") === undefined
        ? needs.forward(peer, "start_code_session", args, asking)
        : needs.forward(peer, "start_worktree_session", args, asking, { patienceMs: 120_000 });
      return `${reply} (on device ${peer.hostName})`;
    });

  // ---- messages ----------------------------------------------------------------------------------------------------

  /** What the session said in the turn a watched message started, not in whichever turn ends next. Null when that turn
   * did not end in time. */
  const replyTo = (id: string, messageId: string, patienceMs: number): Effect.Effect<{ readonly said: string | null } | null> =>
    Effect.gen(function* () {
      for (let waited = 0; ; waited += HANDOFF_POLL_MS) {
        const sent = host.sends.sentAt(messageId);
        if (sent !== null) {
          const spans = host.db.turnSpans(id);
          const mine = spans.findLastIndex((span) => span.entryIndex === sent);
          const next = mine < 0 ? undefined : spans[mine + 1]?.entryIndex;
          const thread = host.db.thread(id);
          const ended = mine < 0 ? !isBusy(thread?.status ?? "stopped") : spans[mine]?.endedAt !== null || next !== undefined;
          if (ended || thread === null) {
            const entries = host.db.entries(id);
            const end = Math.min(next ?? entries.length, entries.length);
            return { said: saidInLastTurn(entries.slice(0, end), Math.min(sent, end)) };
          }
        }
        if (waited >= patienceMs) return null;
        yield* Effect.sleep(HANDOFF_POLL_MS);
      }
    });

  /** Seconds a reply may be waited for, as asked and as the tool's deadline allows. */
  const patienceMs = (args: unknown, leftSeconds: number): number => {
    const asked = Math.min(Math.max(count(at(args, "timeout_seconds")) ?? 120, 1), 240);
    return Math.max(Math.min(asked, leftSeconds), 1) * 1000;
  };

  const sendLocal = (
    asking: string,
    origin: EntryOrigin | null,
    from: Harness | null,
    args: unknown,
    deadline: number,
    gate: Gate,
  ) =>
    Effect.gen(function* () {
      const id = word(args, "id");
      if (id === null) return yield* failure(NO_MESSAGE_ID);
      if (asking !== "" && id === asking) return yield* failure("Cannot send a message to this session itself.");
      const words = word(args, "message");
      if (words === null) return yield* failure("Write the message to send in `message`.");
      if (charCount(words) > MAX_PROMPT) {
        return yield* failure(
          `The message is too long (${MAX_PROMPT} characters at most). Shorten it, or write the details to a file and point to it.`,
        );
      }
      const target = host.db.thread(id);
      if (target === null) return yield* failure(UNKNOWN_ID);
      if (target.native) return yield* failure("That session is managed natively by its harness and cannot receive messages.");
      const refused = from === null ? null : crossingRefusal(host.settings.current, from, target.harness);
      if (refused !== null) return yield* failure(refused);
      const steer = at(args, "steer") === true && !words.startsWith("/");
      const adapter = host.adapter(target.harness);
      if (isBusy(target.status) && steer && decideSteer(adapter, false) === "refuse") {
        return yield* failure(adapter.steeringReason ?? "This harness does not support steering a running turn.");
      }
      yield* gate(() => {
        const now = host.db.thread(id) ?? target;
        return {
          kind: "message",
          permission: now.permission,
          headline: "send a message to another session",
          detail: `Send a message to ${named(now)}${steer ? ", steering it into a running turn" : ""}.`,
          message: words,
        };
      });
      // Read after the question, which may have been open for a while.
      const busy = isBusy(host.db.thread(id)?.status ?? "stopped");
      const since = host.db.entryCount(id);
      const message = newMessage(words, origin === null ? {} : { origin });
      const wait = at(args, "wait") === true;
      // A message that waits in the queue gets the reply to its own turn, not whichever turn ends next.
      const watched = wait && !(busy && steer);
      if (watched) host.sends.watch(message.id);
      host.sessions.deliver(id, message, steer);
      const name = `“${target.title}” (id ${target.id})`;
      const status = () => {
        const now = host.db.thread(id);
        return now === null ? "unknown" : statusLabel(now.status);
      };
      if (!wait) {
        const outcome = busy && steer ? "steered" : busy ? "queued" : "sent";
        return `Message ${outcome} to ${name}. Use read_code_session to inspect its reply later.`;
      }
      const patience = patienceMs(args, Math.floor(timeLeft(deadline) / 1000));
      const answered = (said: string | null) =>
        said === null ? `${name} ended its turn without a text reply.` : `Reply from ${name}:\n\n${said}`;
      if (watched) {
        const reply = yield* replyTo(id, message.id, patience).pipe(
          Effect.ensuring(Effect.sync(() => host.sends.unwatch(message.id))),
        );
        return reply === null
          ? `Message sent to ${name}, which has not finished answering it (${status()}). Use read_code_session to check its reply later.`
          : answered(reply.said);
      }
      if (!(yield* needs.subagents.turnEnded(id, since, patience))) {
        return `Message sent to ${name}, which is still working (${status()}). Use read_code_session to check its reply later.`;
      }
      return answered(saidInLastTurn(host.db.entries(id), since));
    });

  const send = (asking: string, args: unknown, deadline: number, gate: Gate) =>
    Effect.gen(function* () {
      const id = word(args, "id");
      if (id === null) return yield* failure(NO_MESSAGE_ID);
      const peer = yield* targetOf(host, id, word(args, "device"));
      if (peer === null) {
        return yield* sendLocal(asking, originOf(host, asking), host.db.thread(asking)?.harness ?? null, args, deadline, gate);
      }
      const steered = at(args, "steer") === true ? ", steering it into a running turn" : "";
      yield* gate(() => ({
        kind: "message",
        permission: "unknown",
        headline: "send a message to a session on another computer",
        detail: `Send a message to the session with id ${id} on ${peer.hostName}${steered}.`,
        message: word(args, "message"),
      }));
      const left = Math.floor((deadline - Date.now()) / 1000) - 2;
      const patience = at(args, "wait") === true ? patienceMs(args, left < 0 ? 15 : left) + 5_000 : PEER_PATIENCE_MS;
      return yield* needs.forward(peer, "send_session_message", args, asking, {
        deadline: Math.floor(deadline / 1000),
        patienceMs: patience,
      });
    });

  // ---- closing -----------------------------------------------------------------------------------------------------

  /** Close a session that asked for it itself once its turn has ended, since closing stops its agent, or delete the one
   * that `moved` itself to another device. One with a message of the user's waiting stays open to answer it. */
  const endAfterTurn = (id: string, how: "close" | "moved"): void =>
    host.fork(
      Effect.gen(function* () {
        if (!(yield* turnEnds(host, id, HANDOFF_PATIENCE_MS, HANDOFF_POLL_MS))) return;
        if (host.db.queued(id).length > 0) return;
        // What it said after the move is only the end of the turn that asked for it.
        if (how === "moved" && (yield* deleteMoved(host, id, () => true))) return;
        setClosed(host, id, true);
      }).pipe(Effect.catch((error) => Effect.logWarning("deleting a moved session failed", { thread: id, why: error.message }))),
    );

  /**
   * Ends the copy of a session that moved to another device with `entries` entries: deleted, or only closed when more was
   * said here meanwhile. Answers which.
   */
  const leaveMoved = (id: string, entries: number): Effect.Effect<"deleted" | "closed", Failure> =>
    Effect.gen(function* () {
      const deleted = yield* deleteMoved(host, id, () => host.db.entries(id).length === entries);
      if (deleted) return "deleted" as const;
      const refused = setClosed(host, id, true);
      if (refused !== null) return yield* refused;
      return "closed" as const;
    }).pipe(Effect.mapError((error) => failure(error.message)));

  const closeLocal = (args: unknown, gate: Gate): Effect.Effect<string, Failure> =>
    Effect.gen(function* () {
      const id = word(args, "id");
      if (id === null) return yield* failure(NO_CLOSE_ID);
      const closed = at(args, "closed") !== false;
      const thread = host.db.thread(id);
      if (thread === null) return yield* failure("No session has that id.");
      if (!closed) {
        yield* gate(() => {
          const now = host.db.thread(id) ?? thread;
          return {
            kind: "reopen",
            permission: now.permission,
            headline: "reopen another session",
            detail: `Reopen ${named(now)}.`,
            message: null,
          };
        });
      }
      const refused = setClosed(host, id, closed);
      if (refused !== null) return yield* failure(refused.message);
      return `${closed ? "Closed" : "Reopened"} “${thread.title}” (id ${thread.id}).`;
    });

  const close = (asking: string, args: unknown, gate: Gate) =>
    Effect.gen(function* () {
      const id = word(args, "id");
      if (id === null) return yield* failure(NO_CLOSE_ID);
      const peer = yield* targetOf(host, id, word(args, "device"));
      if (peer !== null) {
        if (at(args, "closed") === false) {
          yield* gate(() => ({
            kind: "reopen",
            permission: "unknown",
            headline: "reopen a session on another computer",
            detail: `Reopen the session with id ${id} on ${peer.hostName}.`,
            message: null,
          }));
        }
        return yield* needs.forward(peer, "close_session", { id, closed: at(args, "closed") !== false }, asking);
      }
      if (id === asking && at(args, "closed") !== false) {
        endAfterTurn(id, "close");
        return "This session closes when your turn ends. End it now: reply in one line and make no more tool calls.";
      }
      return yield* closeLocal(args, gate);
    });

  // ---- moving between devices --------------------------------------------------------------------------------------

  const exportLocal = (args: unknown): Effect.Effect<string, Failure> =>
    Effect.suspend(() => {
      const id = word(args, "id");
      if (id === null) return Effect.fail(failure("Pass the session's `id`."));
      const thread = host.db.thread(id);
      if (thread === null) return Effect.fail(failure("No session has that id."));
      // The queue does not travel, and a message left in the old copy would be lost with it.
      const waiting = host.db.queued(id).length;
      if (waiting > 0) {
        const messages = waiting === 1 ? "a queued message" : `${waiting} queued messages`;
        return Effect.fail(failure(`“${thread.title}” has ${messages}. Move it once the user has sent or removed them.`));
      }
      const transfer: Transfer = {
        title: thread.title,
        // Null for a session with no project, which arrives as one.
        projectName:
          thread.projectId === null ? null : (host.db.projects().find((project) => project.id === thread.projectId)?.name ?? pathLabel(thread.cwd)),
        harness: thread.harness,
        model: thread.model,
        effort: thread.effort,
        permission: thread.permission,
        ...(thread.projectOnly === true ? { projectOnly: true } : {}),
        entries: host.db.entries(id),
      };
      return Effect.succeed(JSON.stringify(transfer));
    });

  const receiveLocal = (args: unknown, fromHost: string | null) =>
    Effect.gen(function* () {
      const transfer = yield* readTransfer(at(args, "transfer"), "Invalid session transfer payload");
      const wanted = word(args, "folder") ?? transfer.projectName;
      const path =
        wanted === null
          ? null
          : yield* resolveFolder("", wanted).pipe(
              Effect.mapError((error) =>
                failure(`On ${host.hostName}: ${error.message} Pass \`folder\` explicitly to choose a project or folder there.`),
              ),
            );
      const settings = host.settings.current;
      const named = word(args, "model");
      let harness = transfer.harness;
      let model = transfer.model;
      if (named !== null) ({ harness, id: model } = yield* findNamed(named));
      else if (!enabledHarnessesList(settings).includes(harness)) {
        harness = settings.harness;
        model = settings.new_session.model;
      }
      const effort = word(args, "effort");
      yield* checkEffort(effort);
      const prompt = word(args, "prompt");
      if (prompt !== null && charCount(prompt) > MAX_PROMPT) {
        return yield* failure(`The follow-up prompt is too long (${MAX_PROMPT} characters at most).`);
      }
      // Its history goes in before its agent starts: one already running would save its empty conversation over it.
      const created = yield* storeThread(host, {
        cwd: path,
        harness,
        model,
        effort: effort ?? transfer.effort,
        permission: transfer.permission,
        ...(transfer.projectOnly === true ? { projectOnly: true } : {}),
        anywhere: true,
      }).pipe(Effect.mapError((error) => failure(error.message)));
      const from = fromHost ?? "another device";
      const now = Date.now();
      yield* Effect.try({
        try: () =>
          host.db.transaction(() => {
            host.db.prepare("UPDATE threads SET title=?2 WHERE id=?1").run(created.id, transfer.title);
            const entries = transfer.entries.map((item) => [item, now, null] as const);
            seedImportedHistory(host.db, created.id, entries, from, `Moved from ${from}.`);
          }),
        catch: (error) => failure(messageOf(error)),
      });
      host.live.publishNew(host.db.thread(created.id) ?? created);
      host.sessions.start(created.id);
      if (prompt !== null) host.sessions.deliver(created.id, newMessage(prompt), false);
      return JSON.stringify({ id: created.id, title: transfer.title, folder: created.cwd });
    });

  const move = (asking: string, args: unknown, gate: Gate) =>
    Effect.gen(function* () {
      const destinationName = word(args, "device");
      if (destinationName === null) return yield* failure("Name the target device in `device` (from list_devices).");
      const targetId = word(args, "id") ?? asking;
      if (targetId === "") return yield* failure("Pass the session's `id` to move.");
      const source = yield* targetOf(host, targetId, word(args, "source_device"));
      const destination = yield* resolveDevice(host, destinationName);
      if (source?.hostId === destination?.hostId) {
        return `Session ${targetId} is already on ${destination?.hostName ?? host.hostName}.`;
      }
      // Another session's turn keeps writing to its history after the export: the move would lose its last words
      // with the old copy. Its own session may move, since it ends its turn right after.
      const movingSelf = source === null && asking !== "" && targetId === asking;
      const moving = () =>
        source === null ? host.db.thread(targetId) : host.peerBook.threadsOf(source.hostId).find((t) => t.id === targetId);
      const status = moving()?.status;
      if (!movingSelf && status !== undefined && isBusy(status)) {
        return yield* failure(
          `Session ${targetId} is busy (${statusLabel(status)}). Move it once its turn ends, so nothing it is still writing is left behind.`,
        );
      }
      yield* gate(() => {
        const thread = moving();
        const from = source?.hostName ?? host.hostName;
        const to = destination?.hostName ?? host.hostName;
        const title = thread === undefined || thread === null ? "the session" : `the session “${thread.title}”`;
        const chosen = (["folder", "model", "effort"] as const).flatMap((key) => {
          const value = word(args, key);
          return value === null ? [] : [`${key} ${value}`];
        });
        return {
          kind: "move",
          // It keeps the permission it has, and what another computer makes of that cannot be told from this one.
          permission: source === null && destination === null ? (thread?.permission ?? null) : "unknown",
          headline: "move a session to another computer",
          detail: `Move ${title} (id ${targetId}) from ${from} to ${to}${chosen.length === 0 ? "" : ` with ${chosen.join(", ")}`}.`,
          message: word(args, "prompt"),
        };
      });
      // Export without changing the source, import, and only then delete the old copy.
      const exported =
        source === null
          ? yield* exportLocal({ id: targetId })
          : yield* needs.forward(source, "export_session", { id: targetId }, asking);
      const fromName = source?.hostName ?? host.hostName;
      const transfer = yield* readTransfer(parsed(exported), "Invalid session transfer payload");
      const given = Object.fromEntries(
        ["folder", "model", "effort", "prompt"].flatMap((key) => {
          const value = word(args, key);
          return value === null ? [] : [[key, value]];
        }),
      );
      const receive = { transfer, ...given };
      const created = parsed(
        destination === null
          ? yield* receiveLocal(receive, fromName)
          : yield* needs.forward(destination, "receive_session", receive, asking, { fromHost: fromName }),
      );
      const label = destination?.hostName ?? host.hostName;
      const newId = text(at(created, "id")) ?? "";
      if (newId === "")
        return yield* failure("The destination did not confirm a new session ID. The original was left in place.");
      const title = text(at(created, "title")) ?? transfer.title;
      const folder = text(at(created, "folder")) ?? "";
      const partial = (why: string) => failure(`Created session ${newId} on ${label}, but could not delete ${targetId}: ${why}`);
      const entries = transfer.entries.length;
      let left = "deleted";
      if (movingSelf) endAfterTurn(targetId, "moved");
      else if (source === null) {
        left = yield* leaveMoved(targetId, entries).pipe(Effect.mapError((error) => partial(error.message)));
        if (left === "closed") host.sessions.addNotice(targetId, `Moved to ${label} (session ${newId}).`);
      } else {
        // A desktop from before `moved` only closes its copy.
        const reply = yield* needs
          .forward(source, "close_session", { id: targetId, closed: true, moved: entries }, asking)
          .pipe(Effect.mapError((error) => partial(error.message)));
        if (reply !== "deleted") left = "closed";
      }
      return movingSelf
        ? `Moved “${title}” to ${label} (new id ${newId} in ${folder}). End your turn now: reply in one line and make no more tool calls.`
        : `Moved “${title}” to ${label} (new id ${newId} in ${folder}) and ${left} the old copy.`;
    });

  return { setModel, setModelLocal, start, startLocal, send, sendLocal, close, closeLocal, leaveMoved, exportLocal, receiveLocal, move };
}
