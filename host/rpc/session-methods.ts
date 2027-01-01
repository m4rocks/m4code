import { Effect } from "effect";

import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { GithubState } from "@/protocol/GithubState";
import type { WorktreeBase } from "@/protocol/WorktreeBase";

import { refuse, type RpcError } from "../base/errors.ts";
import { isBusy } from "../core/sessions.ts";
import { handoffRefusal } from "../harness/capabilities.ts";
import type { Host } from "../host.ts";
import { canBlockWrites, CANNOT_BLOCK } from "../platform/write-block.ts";
import { allowsScope } from "../server/auth.ts";
import { decideSteer } from "../session/rules.ts";
import * as d from "../store/decode.ts";
import type { Stamp } from "../store/threads.ts";
import { entryOrigin, githubState, handoffTarget, harness, permission } from "../store/wire.ts";
import { createThread, newMessage } from "../threads/create.ts";
import { deleteOldThreads, deleteThread, setClosed } from "../threads/end.ts";
import { continueFresh } from "../threads/fresh.ts";
import { detailOf, entriesNow, fork, rewind, threadOf } from "../threads/history.ts";
import { changeOptions, handoff, moveToProject } from "../threads/move.ts";
import { heldByParent, setProjectOnly } from "../threads/project-only.ts";
import type { Area } from "./dispatch.ts";
import { notFound, read, readId } from "./params.ts";

const strings = d.array(d.string);
const worktreeBase = d.variant<WorktreeBase>(["main", "current"]);

const notRunning = (): RpcError => refuse("conflict", "That session is no longer running.");

/** What limited sessions do at their reset, which the usage jobs know. */
export interface SessionMethodsNeeds {
  readonly resumeAtReset: (threadId: string, on: boolean) => Effect.Effect<void, RpcError>;
}

/** `threads.*`: the list of sessions, and what is done to one. */
export const threadMethods =
  (host: Host, needs: SessionMethodsNeeds): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
      const { db, live, presence, sessions } = host;
      switch (method) {
        case "threads.get": {
          const { id, ifContent } = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            ifContent: d.maybe(p, "ifContent", d.u64),
          }));
          // One column: reading a session must not write back a status that a running turn has since replaced.
          if (!db.setStamp(id, "visited", Date.now())) return yield* notFound("thread");
          // Subscribed before the read: what is published in between follows the answer, and as whole entries that is
          // harmless.
          client.subscriptions.add(id);
          if (!client.isGone()) presence.setViewing(client.connection, id, true);
          return yield* detailOf(host, yield* threadOf(host, id), client.lazyImages, ifContent);
        }
        case "threads.unsubscribe": {
          const id = yield* readId(params);
          client.subscriptions.delete(id);
          presence.setViewing(client.connection, id, false);
          return null;
        }
        // The files a user message went out with: the entry itself holds only its words.
        case "threads.entryAttachments": {
          const { id, index } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), index: d.required(p, "entryIndex", d.u64) }));
          return db.entryAttachments(id, index);
        }
        case "threads.toolImage": {
          const { id, tool, part } = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            tool: d.required(p, "toolId", d.string),
            part: d.required(p, "part", d.u64),
          }));
          const call = (yield* entriesNow(host, id)).findLast((entry) => "Tool" in entry && entry.Tool.id === tool);
          const content = call !== undefined && "Tool" in call ? call.Tool.content[part] : undefined;
          return content !== undefined && "Image" in content ? content.Image.data : yield* notFound("picture");
        }
        case "threads.warm":
          return sessions.warm(yield* threadOf(host, yield* readId(params)));
        case "threads.create": {
          const wanted = yield* read(params, (p) => {
            const [name, base] = [d.maybe(p, "worktreeName", d.string), d.maybe(p, "worktreeBase", worktreeBase)];
            const projectOnly = d.maybe(p, "projectOnly", d.boolean);
            return {
              cwd: d.required(p, "cwd", d.nullable(d.string)),
              harness: d.maybe(p, "harness", harness),
              model: d.maybe(p, "model", d.string),
              effort: d.maybe(p, "effort", d.string),
              permission: d.maybe(p, "permission", permission),
              prompt: d.maybe(p, "prompt", d.string),
              attachments: d.required(p, "attachments", strings),
              parentId: d.maybe(p, "parentId", d.string),
              side: d.required(p, "side", d.boolean),
              worktree: d.required(p, "worktree", d.boolean),
              ...(name === null ? {} : { worktreeName: name }),
              ...(base === null ? {} : { worktreeBase: base }),
              ...(projectOnly === null ? {} : { projectOnly }),
            };
          });
          return yield* createThread(host, { ...wanted, anywhere: allowsScope(client.identity, "orchestrate") });
        }
        case "threads.rename": {
          const { id, title } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), title: d.required(p, "title", d.string).trim() }));
          if (!db.setTitle(id, title)) return yield* notFound("thread");
          // A hand-typed title settles the name: a model title still in flight loses to it anyway.
          live.setTitlePending(id, false);
          live.publishRow(id);
          sessions.tellRunning(id, { type: "rename", title, fromPrompt: false });
          return null;
        }
        case "threads.regenerateTitle":
          return yield* host.titles.regenerate(yield* readId(params));
        case "threads.delete":
          return yield* deleteThread(host, yield* readId(params));
        case "threads.deleteOld": {
          const { olderThanDays, dryRun } = yield* read(params, (p) => ({
            olderThanDays: d.maybe(p, "olderThanDays", d.u32) ?? 30,
            dryRun: d.maybe(p, "dryRun", d.boolean) ?? false,
          }));
          if (olderThanDays < 1) return yield* refuse("bad_request", "`olderThanDays` must be a positive integer.");
          return yield* deleteOldThreads(host, olderThanDays, dryRun);
        }
        case "threads.setOption": {
          const { id, category, value } = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            category: d.required(p, "category", d.string),
            value: d.required(p, "value", d.string),
          }));
          yield* threadOf(host, id);
          if (category === "model") return changeOptions(host, id, value, null);
          if (category === "thought_level") return changeOptions(host, id, null, value);
          live.publishRow(id);
          sessions.tellRunning(id, { type: "setOption", category, value });
          return null;
        }
        case "threads.setProject": {
          const { id, projectId } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), projectId: d.required(p, "projectId", d.string) }));
          return yield* moveToProject(host, id, projectId);
        }
        case "threads.setPermission": {
          const chosen = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), permission: d.required(p, "permission", permission) }));
          yield* threadOf(host, chosen.id);
          db.setOptions(chosen.id, null, null, chosen.permission);
          live.publishRow(chosen.id);
          sessions.tellRunning(chosen.id, { type: "setPermission", permission: chosen.permission });
          return null;
        }
        case "threads.setProjectOnly": {
          const { id, on } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), on: d.required(p, "on", d.boolean) }));
          const thread = yield* threadOf(host, id);
          if (on && !canBlockWrites()) return yield* refuse("bad_request", CANNOT_BLOCK);
          if (!on && heldByParent(host, thread)) return yield* refuse("conflict", "It works for a session that may write only in its project. Turn it off there.");
          setProjectOnly(host, id, on);
          return null;
        }
        case "threads.setHarness": {
          const { id, target } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), target: handoffTarget(p) }));
          // A harness known signed out takes no session until its sign-in is read again; refused here, where the error
          // reaches the user, not in the move itself (a queued handoff must not silently fall back to the current agent).
          yield* host.harnesses.refuseSignedOut(target.harness);
          return yield* handoff(host, id, target);
        }
        case "threads.resumeAtReset": {
          const { id, on } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), on: d.required(p, "on", d.boolean) }));
          return yield* needs.resumeAtReset(id, on);
        }
        case "threads.triage":
          return yield* triage(host, params);
        case "threads.interrupt":
          sessions.tellRunning(yield* readId(params), { type: "interrupt" });
          return null;
        case "threads.compact": {
          const { id } = yield* threadOf(host, yield* readId(params));
          sessions.tell(id, { type: "compact" });
          return null;
        }
        case "threads.attachGithub": {
          const { id, item } = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            item: { ...itemOf(p), title: d.maybe(p, "title", d.string), state: d.maybe(p, "state", githubState) },
          }));
          yield* threadOf(host, id);
          live.attachGithub(id, withoutNothing(item));
          return null;
        }
        case "threads.detachGithub": {
          const { id, item } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), item: itemOf(p) }));
          yield* threadOf(host, id);
          live.detachGithub(id, item.repo, item.pull, item.number);
          return null;
        }
        case "threads.linkSession":
        case "threads.unlinkSession": {
          const { id, target } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), target: d.required(p, "targetId", d.string) }));
          yield* threadOf(host, id);
          if (method === "threads.unlinkSession") {
            live.unlink(id, target);
            return null;
          }
          yield* threadOf(host, target);
          if (id === target) return yield* refuse("bad_request", "Cannot link a session to itself.");
          live.link(id, target);
          return null;
        }
        case "threads.rewind": {
          const { id, ordinal, files } = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            ordinal: d.required(p, "ordinal", d.u32),
            files: d.required(p, "files", d.boolean),
          }));
          return yield* rewind(host, id, ordinal, files);
        }
        case "threads.fork": {
          const { id, index } = yield* read(params, (p) => ({ id: d.required(p, "id", d.string), index: d.required(p, "entryIndex", d.u64) }));
          return yield* fork(host, id, index);
        }
        case "threads.continueFresh":
          return yield* continueFresh(host, yield* readId(params));
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });

const itemOf = (p: d.Fields) => ({
  repo: d.maybe(p, "repo", d.string)?.trim() || null,
  pull: d.required(p, "pull", d.boolean),
  number: d.required(p, "number", d.u32),
});

/** The wire leaves out what nobody knows yet, and the repository when it is the session's own. */
function withoutNothing({ repo, pull, number, title, state }: ReturnType<typeof itemOf> & { title: string | null; state: GithubState | null }): AttachedGithub {
  return { ...(repo === null ? {} : { repo }), pull, number, ...(title === null ? {} : { title }), ...(state === null ? {} : { state }) };
}

const triage = (host: Host, params: unknown): Effect.Effect<null, RpcError> =>
  Effect.gen(function* () {
    const { db, live } = host;
    const { id, action, until, position } = yield* read(params, (p) => ({
      id: d.required(p, "id", d.string),
      action: d.required(p, "action", d.string),
      until: d.maybe(p, "until", d.i64),
      position: d.maybe(p, "position", d.i64),
    }));
    if (action === "close" || action === "reopen") {
      const refused = setClosed(host, id, action === "close");
      return refused === null ? null : yield* refused;
    }
    yield* threadOf(host, id);
    const now = Date.now();
    if (action === "snooze" && until === null) return yield* refuse("bad_request", "Snooze needs `until`.");
    if (action === "move" && position === null) return yield* refuse("bad_request", "Move needs `position`.");
    const stamps: Readonly<Record<string, readonly [Stamp, number | null]>> = {
      pin: ["pinned", now],
      unpin: ["pinned", null],
      snooze: ["snoozed", until],
      unsnooze: ["snoozed", null],
      move: ["position", position],
      read: ["visited", now],
      unread: ["visited", 0],
    };
    const stamp = Object.hasOwn(stamps, action) ? stamps[action] : undefined;
    if (stamp === undefined) return yield* refuse("bad_request", `Unknown triage action ${action}.`);
    db.setStamp(id, ...stamp);
    // Closed and snoozed are two ways of being tucked away, and a session is in one at most.
    if (action === "snooze") db.setStamp(id, "closed", null);
    // A pin moves the session between the pinned and the rest, so a place dragged to in the other group goes.
    if (action === "pin" || action === "unpin") db.setStamp(id, "position", null);
    live.publishRow(id);
    return null;
  });

/** `message.send`, `queue.*`, `approval.respond` and `question.respond`: talking to a session. */
export const talkMethods =
  (host: Host): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      const { db, sessions } = host;
      switch (method) {
        case "message.send":
          return yield* send(host, params);
        case "queue.sendNow":
        case "queue.remove": {
          const { threadId, id } = yield* read(params, (p) => ({ threadId: d.required(p, "threadId", d.string), id: d.required(p, "id", d.string) }));
          if (method === "queue.remove") {
            if (!sessions.tellRunning(threadId, { type: "removeQueued", id })) db.setQueued(id, "cancelled", null);
            return null;
          }
          if (!db.queued(threadId).some((message) => message.id === id)) return null;
          // A session that starts for this sends the head of its stored queue as soon as it opens, before it reads this
          // command: put the chosen message there first.
          if (sessions.running(threadId) === null) db.promoteQueued(threadId, id);
          sessions.tell(threadId, { type: "sendQueued", id });
          return null;
        }
        case "approval.respond": {
          const { threadId, requestId, optionId } = yield* read(params, (p) => ({
            threadId: d.required(p, "threadId", d.string),
            requestId: d.required(p, "requestId", d.string),
            optionId: d.maybe(p, "optionId", d.string),
          }));
          return sessions.tellRunning(threadId, { type: "approve", requestId, optionId }) ? null : yield* notRunning();
        }
        case "question.respond": {
          const { threadId, requestId, answers } = yield* read(params, (p) => ({
            threadId: d.required(p, "threadId", d.string),
            requestId: d.required(p, "requestId", d.string),
            answers: d.maybe(p, "answers", d.object),
          }));
          return sessions.tellRunning(threadId, { type: "answer", requestId, answers }) ? null : yield* notRunning();
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });

type SendOutcome = "sent" | "queued" | "steered" | "restarted";

const send = (host: Host, params: unknown): Effect.Effect<{ readonly queued: boolean; readonly outcome: SendOutcome }, RpcError> =>
  Effect.gen(function* () {
    const { db, holds, sessions } = host;
    const { threadId, words, attachments, target, ...asked } = yield* read(params, (p) => ({
      threadId: d.required(p, "threadId", d.string),
      words: d.required(p, "text", d.string),
      attachments: d.required(p, "attachments", strings),
      steer: d.required(p, "steer", d.boolean),
      target: d.maybe(p, "handoff", handoffTarget),
      origin: d.maybe(p, "origin", entryOrigin),
    }));
    const thread = yield* threadOf(host, threadId);
    if (words.trim() === "" && attachments.length === 0) return yield* refuse("bad_request", "Nothing to send.");
    const missing = host.attachments.check(attachments);
    if (missing !== null) return yield* missing;
    // A harness known signed out takes no new message until its sign-in is read again: not queued, not steered, not
    // handed off to. The harness this message would run on is the handoff target's, when one is named.
    yield* host.harnesses.refuseSignedOut(target?.harness ?? thread.harness);
    const answer = (outcome: SendOutcome) => ({ queued: outcome === "queued", outcome });
    const busy = isBusy(thread.status);
    // A slash command never joins a running turn: it queues behind it for every agent.
    const steer = asked.steer && !words.trimStart().startsWith("/");
    // The other origins name sessions or things m4code did, which only the host may say.
    const message = newMessage(words, { attachments, ...(asked.origin?.kind === "retry" ? { origin: asked.origin } : {}) });
    if (target !== null) {
      const elsewhere = target.harness !== thread.harness;
      // A message that waits to move the session comes first, so this one has to name its agent too.
      const moving = holds.held(threadId) || db.queued(threadId).some((waiting) => waiting.handoff !== undefined);
      if (elsewhere || moving) {
        const refused = elsewhere ? handoffRefusal(host.adapter(thread.harness), host.adapter(target.harness)) : null;
        if (refused !== null) return yield* refuse("unsupported", refused);
        if (moving || (busy && !steer)) {
          // The session moves over when the message's turn comes. Stored first, so the next send sees it, and a host that
          // stops now still has it.
          const waiting = { ...message, handoff: target };
          db.enqueue(threadId, waiting);
          sessions.deliver(threadId, waiting, false);
          return answer("queued");
        }
        yield* handoff(host, threadId, target);
        sessions.deliver(threadId, message, false);
        return answer(busy ? "restarted" : "sent");
      }
      changeOptions(host, threadId, target.model, target.effort);
    }
    const adapter = host.adapter(thread.harness);
    if (busy && steer && decideSteer(adapter, attachments.length > 0) === "refuse") {
      return yield* refuse("unsupported", adapter.steeringReason ?? "This harness does not support steering a running turn.");
    }
    sessions.deliver(threadId, message, steer);
    return answer(!busy ? "sent" : steer ? "steered" : "queued");
  });
