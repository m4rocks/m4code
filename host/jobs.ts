import { readdir, stat } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { refuse, type RpcError } from "./base/errors.ts";
import { isSubagent } from "./core/sessions.ts";
import type { Host } from "./host.ts";
import { modelWindows } from "./usage/windows.ts";
import { newMessage } from "./threads/create.ts";
import { handoff } from "./threads/move.ts";

/** The host's periodic work: waking snoozed sessions, carrying limited ones on, and sweeping files and records nobody needs. */

const TICK = "30 seconds";
const SWEEP = "1 hour";
/** A file nothing refers to goes after a day, so an attachment still being written keeps it. */
const BLOB_RETENTION_MS = 24 * 60 * 60 * 1000;
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** What a session that carries on after a limit is sent. */
const CONTINUE = "Continue where you left off.";
const RESUME_AT = "resumeAtReset";

/**
 * When a limited session's usage window resets, remembered from the first reading that says it, so a refresh before the
 * next look cannot erase it. A weekly allowance with room left must not hold up a shorter window, and a reset from before
 * this failure never counts.
 */
export function resetDeadline(host: Host, thread: ThreadSummary): number | null {
  const { db } = host;
  const known = db.limitReset(thread.id);
  if (known !== null) return known;
  const windows = modelWindows(db.usageWindows(), thread.harness, thread.model);
  const spent = windows.flatMap(({ usedPct, resetsAt }) => (usedPct !== null && usedPct >= 100 && resetsAt !== null && resetsAt > thread.lastActivity ? [resetsAt] : []));
  // A newly read window may already have rolled over while the host was asleep.
  const rolled = windows.flatMap(({ usedPct, resetsAt, durationMins, checkedAt }) => {
    if (usedPct === null || usedPct >= 100 || resetsAt === null || durationMins === null) return [];
    const start = resetsAt - durationMins * 60_000;
    return start > thread.lastActivity && start <= checkedAt ? [start] : [];
  });
  const times = spent.length > 0 ? spent : rolled;
  if (times.length === 0) return null;
  const at = Math.max(...times);
  db.rememberLimitReset(thread.id, at);
  return at;
}

/** A hidden side session m4code runs for one bounded task: nobody carries it on. */
const isWorker = (db: Host["db"], id: string): boolean => db.threadMeta(id)["asymmetricKind"] !== undefined;

/** Whether a limited session carries on by itself once its window resets: the setting says so for all, or the user asked it
 * for this one. The ask names the reset it was made for, so it never outlives that limit. */

export function resumes(host: Pick<Host, "db" | "settings">, thread: ThreadSummary): boolean {
  if (thread.status !== "limited" || isSubagent(thread) || isWorker(host.db, thread.id)) return false;
  if (host.settings.current.limit_policy.kind === "autoResume") return true;
  const reset = host.db.limitReset(thread.id);
  return reset !== null && host.db.threadMeta(thread.id)[RESUME_AT] === reset;
}

/** Carry a limited session on at its reset, or stop it doing so. */
export const resumeAtReset = (host: Host, id: string, on: boolean): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const thread = host.db.thread(id);
    if (thread === null) return yield* refuse("not_found", "That session does not exist.");
    if (thread.status !== "limited") return yield* refuse("bad_request", "This session is not at a usage limit.");
    const at = resetDeadline(host, thread);
    if (on && at === null) return yield* refuse("bad_request", "The agent has not said when this limit resets.");
    host.db.updateThreadMeta(id, (meta) => {
      meta[RESUME_AT] = on ? at : null;
    });
    host.live.publishRow(id);
  });

/** Do what the user chose for sessions that run into a limit: pause, go on when the window resets, or hand off. Subagents
 * report to their parent instead. */
export function applyLimitPolicy(host: Host, id: string): void {
  const thread = host.db.thread(id);
  // A closed session is finished with, whatever its last turn ran into.
  if (thread === null || isSubagent(thread) || isWorker(host.db, id) || thread.closedAt !== null) return;
  // Before the reading taken after the turn rolls the spent window forward.
  resetDeadline(host, thread);
  const policy = host.settings.current.limit_policy;
  if (policy.kind !== "handoff") return;
  const harness: Harness = policy.harness;
  // Handing off to the same spent harness and model would just resend "Continue" on the same exhausted quota.
  if (harness === thread.harness && (policy.model === null || policy.model === thread.model)) return;
  host.fork(
    handoff(host, id, { harness, model: policy.model, effort: null }).pipe(
      Effect.map(() => {
        host.sessions.deliver(id, newMessage(CONTINUE, { origin: { kind: "limitHandoff", harness: host.adapter(harness).name } }), false);
      }),
      Effect.catch((error) => Effect.logWarning("handoff after a limit failed", { thread: id, why: error.message })),
    ),
  );
}

/** Go on with the sessions whose usage window reset. */
export function resumeLimited(host: Host, now = Date.now()): void {
  const { db, live } = host;
  for (const thread of db.limitedThreads()) {
    const known = db.limitReset(thread.id) !== null;
    const at = resetDeadline(host, thread);
    // The row says when the limit resets as soon as the readings do.
    if (!known && at !== null) live.publishRow(thread.id);
    if (at === null || at > now || thread.closedAt !== null || !resumes(host, thread) || !db.claimLimitResume(thread.id)) continue;
    live.publishRow(thread.id);
    host.sessions.deliver(thread.id, newMessage(CONTINUE, { origin: { kind: "limitResume" } }), false);
    host.notifier.notify({ threadId: thread.id, title: "Carrying on", body: "The usage window reset, so the turn continues.", kind: "info" });
  }
}

/** End the snoozes that passed, so their sessions reappear. */
export function wakeSnoozed(host: Host, now = Date.now()): void {
  for (const id of host.db.dueSnoozedThreads(now)) {
    host.db.setStamp(id, "snoozed", null);
    host.live.publishRow(id);
  }
}

/** Delete the uploads nothing refers to, and forget old events and receipts. */
export const sweep = (host: Host, now = Date.now()): Effect.Effect<void> =>
  Effect.promise(async () => {
    const { db, attachments } = host;
    const names = await readdir(attachments.folder).catch(() => []);
    const old: string[] = [];
    for (const name of names) {
      const written = await stat(join(attachments.folder, name)).then((file) => file.mtimeMs, () => now);
      if (now - written > BLOB_RETENTION_MS) old.push(name);
    }
    // Looked up and deleted with nothing in between: an upload of the same bytes would otherwise be given a file that goes.
    const used = new Set(db.sweepAttachments());
    for (const name of old) {
      if (used.has(name)) continue;
      try {
        unlinkSync(join(attachments.folder, name));
      } catch {
        // Gone already, or in use: the next sweep tries again.
      }
    }
    // Sessions are few and small, so how they came to be outlives the rest.
    db.write("DELETE FROM events WHERE at < ?1 AND kind != 'thread.created'", now - EVENT_RETENTION_MS);
    db.pruneReceipts(now - EVENT_RETENTION_MS);
  });

const every = (time: typeof TICK | typeof SWEEP, work: Effect.Effect<unknown>): Effect.Effect<never> =>
  Effect.forever(Effect.andThen(Effect.catchCause(work, (cause) => Effect.logError("a periodic job broke", cause)), Effect.sleep(time)));

/** Runs until the host ends. */
export const jobs = (host: Host): Effect.Effect<void> =>
  Effect.asVoid(
    Effect.all(
      [
        every(
          TICK,
          Effect.sync(() => {
            wakeSnoozed(host);
            resumeLimited(host);
          }),
        ),
        every(SWEEP, Effect.suspend(() => sweep(host))),
      ],
      { concurrency: "unbounded" },
    ),
  );

