import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { sessionPlacement, sessionStatus, showsUnreadDot } from "@/sessions/sessionList.logic";

export interface OverviewGroups {
  waiting: ThreadSummary[];
  working: ThreadSummary[];
  /** Finished, and not looked at since. */
  finished: ThreadSummary[];
  /** At a usage limit, or failed. */
  stopped: ThreadSummary[];
}

/** The open top-level sessions that have something to say, the longest waiting first and the rest latest first. */
export function overview(threads: readonly ThreadSummary[], now: number): OverviewGroups {
  const open = threads
    .filter((thread) => thread.parentId === null && sessionPlacement(thread, now) === "inbox")
    .sort((a, b) => b.lastActivity - a.lastActivity);
  const at = (...statuses: string[]) => open.filter((thread) => statuses.includes(sessionStatus(thread)));
  return {
    waiting: at("needsYou").reverse(),
    working: at("working"),
    finished: at("idle", "stopped").filter((thread) => showsUnreadDot(thread, now)),
    stopped: at("limited", "failed"),
  };
}
