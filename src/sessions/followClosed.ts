import { neighbourOf } from "@/lib/neighbour";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type AppState } from "@/runtime/store";

import { buildSessionList, placementTime, type SessionThread } from "./sessionList.logic";

/**
 * When the session on screen is closed or deleted, here or from another device, the next one in the list takes its
 * place, as a browser's next tab does, and the new-session box when none is left.
 */

/** A phone showing its session list has no session on screen, so none may open behind it, which would mark it read. */
let listCovers = false;

export function setListCovers(covers: boolean): void {
  listCovers = covers;
}

const isOpen = (thread: SessionThread | undefined) => thread !== undefined && thread.closedAt === null;
/**
 * Whether `after` takes a session away that `before` still had: deleted, or closed since. One opened from the Closed
 * shelf stays. So does one missing only because its desktop is reconnecting or moved, which starts from a new welcome.
 */
function left(before: AppState, after: AppState, id: string): boolean {
  const was = before.threads[id];
  if (was === undefined) return false;
  const now = after.threads[id];
  if (now !== undefined) return isOpen(was) && !isOpen(now);
  const host = before.threadHosts[id];
  const welcome = host === undefined ? undefined : before.environments[host]?.welcome;
  return welcome != null && after.environments[host!]?.welcome === welcome;
}

export function followClosed(): () => void {
  return useAppStore.subscribe((state, before) => {
    const { threadId, select } = useSelection.getState();
    if (state.threads === before.threads || threadId === null) return;
    if (!left(before, state, threadId)) return;
    const threads = Object.values(before.threads);
    const order = buildSessionList(threads, placementTime(threads, Date.now())).live.map((thread) => thread.id);
    select(listCovers ? null : neighbourOf(order, threadId, (id) => isOpen(state.threads[id])));
  });
}
