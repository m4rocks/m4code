import { toast } from "sonner";

import { api } from "./api";
import { queueClose } from "./sessionCache";
import { findLiveRelay, patchThreadOptimistic, useAppStore } from "./store";

/** How the session writes go out: shown at once, taken back with a reason when the host refuses them. */

export function report(failure: string, error: unknown): void {
  toast.error(failure, { description: String(error) });
}

export function call(work: Promise<unknown>, failure: string, rollback?: (() => void) | null): void {
  void work.catch((error: unknown) => {
    rollback?.();
    report(failure, error);
  });
}

/**
 * Closes, reopens, snoozes or wakes a session, wherever it lives. A session whose desktop is away keeps the choice for
 * when it is back (`queueClose`), and the other desktops hear of it at once. What follows from a close (the send-off, the
 * session that takes its place) answers to the list changing, so it is the same whoever closed it.
 */
function tuck(id: string, action: "close" | "reopen" | "snooze" | "unsnooze", until: number | null = null): void {
  const { threadHosts, environments, threads } = useAppStore.getState();
  const owner = threadHosts[id];
  const thread = threads[id];
  // A session is closed or snoozed, never both.
  const state = { closedAt: action === "close" ? Date.now() : null, snoozedUntil: until };
  const offline =
    Boolean(owner) &&
    (environments[owner]?.status !== "open" || !environments[owner]?.welcome) &&
    findLiveRelay(owner, environments) === null;
  if (owner && thread && offline) {
    try {
      queueClose(owner, thread, state.closedAt, action === "unsnooze" ? 0 : state.snoozedUntil);
    } catch (error) {
      report(`Cannot save the offline ${action} choice`, error);
      return;
    }
  }
  const rollback = patchThreadOptimistic(id, state);
  if (offline) return;
  const sent = until === null ? api.triageThread(id, action) : api.triageThread(id, action, until);
  call(sent, `Cannot ${action} the session`, rollback);
}

export function setClosed(id: string, closed: boolean): void {
  tuck(id, closed ? "close" : "reopen");
}

/** `until` is when it wakes; null wakes it now. */
export function setSnoozed(id: string, until: number | null): void {
  tuck(id, until === null ? "unsnooze" : "snooze", until);
}
