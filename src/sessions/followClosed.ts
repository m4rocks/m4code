import { neighbourOf } from "@/lib/neighbour";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type AppState } from "@/runtime/store";

import { buildSessionList, placementTime, sessionPlacement, type SessionThread } from "./sessionList.logic";

/**
 * When the session on screen is closed, snoozed or deleted, here or from another device, the next one in the list
 * takes its place, as a browser's next tab does, and the new-session box when none is left.
 */

/** A phone showing its session list has no session on screen, so none may open behind it, which would mark it read. */
let listCovers = false;

export function setListCovers(covers: boolean): void {
  listCovers = covers;
}

/** In the list itself: not closed, not snoozed (a snooze that ran out is back), not a side chat. */
const isLive = (thread: SessionThread | undefined, now: number) =>
  thread !== undefined && sessionPlacement(thread, now) === "inbox";

/**
 * Whether `after` takes a session away that `before` still had: deleted, or closed or snoozed since. One opened from
 * the Closed or Snoozed shelf stays. So does one missing only because its desktop is reconnecting or moved, which
 * starts from a new welcome.
 */
function left(before: AppState, after: AppState, id: string, now: number): boolean {
  const was = before.threads[id];
  if (was === undefined) return false;
  const current = after.threads[id];
  if (current !== undefined) return isLive(was, now) && !isLive(current, now);
  const host = before.threadHosts[id];
  const welcome = host === undefined ? undefined : before.environments[host]?.welcome;
  return welcome != null && after.environments[host!]?.welcome === welcome;
}

export function followClosed(): () => void {
  return useAppStore.subscribe((state, before) => {
    const { threadId, select } = useSelection.getState();
    if (state.threads === before.threads || threadId === null) return;
    const now = Date.now();
    if (!left(before, state, threadId, now)) return;
    const threads = Object.values(before.threads);
    const order = buildSessionList(threads, placementTime(threads, now)).live.map((thread) => thread.id);
    select(listCovers ? null : neighbourOf(order, threadId, (id) => isLive(state.threads[id], now)));
  });
}
