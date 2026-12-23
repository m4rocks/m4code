import type { NotifyKind } from "@/protocol/NotifyKind";

import type { Db } from "../store/db.ts";
import type { Settings } from "../store/settings.ts";
import type { EventBus } from "./events.ts";
import type { Presence } from "./presence.ts";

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
  /** Send it to the phones and browsers that asked for push notifications. */
  readonly push: (news: News) => void;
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

  constructor(needs: NotifierNeeds) {
    this.#needs = needs;
  }

  notify(news: News): void {
    const { db, events, presence, settings, push } = this.#needs;
    if (!wanted(settings(), news.kind)) return;
    // Only a top-level session's news reaches the user. Subagents, scouts, reviews, advisors and side chats report to the
    // session that started them, which notifies for itself.
    if (news.threadId !== null && (db.thread(news.threadId)?.parentId ?? null) !== null) return;
    // Decided once for both ways out. The desktop window follows its own rules about focus.
    const nativeOnly = news.kind !== "info" && presence.anyVisible;
    events.publishNative({ type: "notify", ...news }, nativeOnly);
    if (!nativeOnly && news.kind !== "info") push(news);
  }
}
