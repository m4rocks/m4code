import { Effect } from "effect";

import type { NotifyKind } from "@/protocol/NotifyKind";

import type { Db } from "../store/db.ts";
import type { Settings } from "../store/settings.ts";
import type { EventBus } from "./events.ts";
import type { Presence } from "./presence.ts";
import { isTerminalStatus, workingChildren } from "./sessions.ts";

/** One piece of news for the user. */
export interface News {
  readonly threadId: string | null;
  readonly title: string;
  readonly body: string;
  readonly kind: NotifyKind;
}

export interface NotifierNeeds {
  readonly db: Db;
  readonly events: EventBus;
  readonly presence: Presence;
  readonly settings: () => Settings;
  /** Send it to the phones and browsers that asked for push notifications; false when none did. */
  readonly push: (news: News) => boolean;
  /** Run a deferred retry beside the host's runtime. */
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  /** Whether a child of this session still has a report on its way to it. */
  readonly hasPendingReport?: (parentId: string) => boolean;
}

/** The Notifications page decides which kinds leave the host at all: a switch that is off sends nothing. */
function wanted(settings: Settings, kind: NotifyKind): boolean {
  switch (kind) {
    case "finished":
      return settings.notify_finished;
    case "needsYou":
      return settings.notify_needs_you;
    case "failed":
      return settings.notify_failed;
    case "limited":
      return settings.notify_limited;
    case "info":
      return true;
  }
}

export class Notifier {
  readonly #needs: NotifierNeeds;
  /** A top-level session's finish held while its subagents still work. */
  readonly #held = new Map<string, News>();
  /** A release waiting for a native child's adapter to settle or resume its parent. */
  readonly #delayed = new Map<string, object>();

  constructor(needs: NotifierNeeds) {
    this.#needs = needs;
  }

  notify(news: News): void {
    const { db, settings } = this.#needs;
    if (!wanted(settings(), news.kind)) return;
    // Only a top-level session's news reaches the user. Subagents, scouts, advisors and side chats report to the
    // session that started them, which notifies for itself.
    if (news.threadId !== null && (db.thread(news.threadId)?.parentId ?? null) !== null) return;
    // A parent whose subagents still work, or that still has a report coming, is not finished yet: hold its finish
    // until the last child ends or it starts another turn. Their reports start new turns, each with its own news.
    if (news.kind === "finished" && news.threadId !== null) {
      this.#delayed.delete(news.threadId);
      if (workingChildren(db, news.threadId) || this.#needs.hasPendingReport?.(news.threadId) === true) {
        this.#held.set(news.threadId, news);
        return;
      }
      this.#held.delete(news.threadId);
    }
    this.#send(news);
  }

  /** A parent started another turn, or was closed, stopped or deleted: a finish held for it is no longer owed. */
  clearHeld(threadId: string): void {
    this.#delayed.delete(threadId);
    this.#held.delete(threadId);
  }

  /** A child ended: send a parent's held finish once no child works or owes a report and the parent is idle. */
  releaseHeld(parentId: string): void {
    const news = this.#held.get(parentId);
    if (news === undefined) return;
    const { db, settings } = this.#needs;
    if (!wanted(settings(), "finished")) {
      this.#drop(parentId);
      return;
    }
    const parent = db.thread(parentId);
    if (parent === null || parent.closedAt !== null || isTerminalStatus(parent.status)) {
      this.#drop(parentId);
      return;
    }
    // A background turn (automatic compaction) or a real one may still be under way: only an idle parent releases.
    if (parent.status !== "idle") return;
    if (workingChildren(db, parentId) || this.#needs.hasPendingReport?.(parentId) === true) return;
    this.#drop(parentId);
    this.#send(news);
  }

  /**
   * Give a parent an adapter's own moment to resume after a native child ends before releasing its held finish. A real
   * parent turn clears the held finish and cancels this wait; a background turn is looked at again after another pause.
   */
  releaseHeldAfter(parentId: string, delayMs: number): void {
    if (!this.#held.has(parentId)) return;
    const token = {};
    this.#delayed.set(parentId, token);
    this.#needs.fork(
      Effect.andThen(
        Effect.sleep(delayMs),
        Effect.sync(() => {
          if (this.#delayed.get(parentId) !== token) return;
          this.#delayed.delete(parentId);
          const parent = this.#needs.db.thread(parentId);
          if (
            !this.#held.has(parentId) ||
            parent === null ||
            parent.closedAt !== null ||
            isTerminalStatus(parent.status)
          ) {
            this.releaseHeld(parentId);
            return;
          }
          if (parent.status !== "idle") {
            this.releaseHeldAfter(parentId, delayMs);
            return;
          }
          this.releaseHeld(parentId);
        }),
      ),
    );
  }

  #drop(threadId: string): void {
    this.#delayed.delete(threadId);
    this.#held.delete(threadId);
  }

  #send(news: News): void {
    const { events, presence, push } = this.#needs;
    // Decided once for both ways out. The desktop window follows its own rules about focus; a desktop whose user is
    // at the computer shows the notice there, so the phone stays quiet while any window is in front or attended. A
    // desktop nobody is at stays quiet instead once the notice has a phone or browser to go to.
    const nativeOnly = news.kind !== "info" && (presence.anyVisible || presence.anyActive);
    const pushed = !nativeOnly && news.kind !== "info" && push(news);
    events.publishNotice({ type: "notify", ...news }, nativeOnly, pushed);
  }
}
