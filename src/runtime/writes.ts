import { toast } from "sonner";

import { api } from "./api";
import { queueClose } from "./sessionCache";
import { patchThreadOptimistic, useAppStore } from "./store";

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
 * Closes or reopens a session, wherever it lives. A session whose desktop is away keeps the choice for when it is back
 * (`queueClose`), and the other desktops hear of it at once. What follows from a close (the send-off, the session that
 * takes its place) answers to the list changing, so it is the same whoever closed it.
 */
export function setClosed(id: string, closed: boolean): void {
  const { threadHosts, environments, threads } = useAppStore.getState();
  const owner = threadHosts[id];
  const thread = threads[id];
  const closedAt = closed ? Date.now() : null;
  const offline = owner && (environments[owner]?.status !== "open" || !environments[owner]?.welcome);
  if (owner && thread && offline) {
    try {
      queueClose(owner, thread, closedAt);
    } catch (error) {
      report("Cannot save the offline close choice", error);
      return;
    }
  }
  const rollback = patchThreadOptimistic(id, {
    closedAt,
    ...(closed ? { snoozedUntil: null } : {}),
  });
  if (offline) return;
  call(api.triageThread(id, closed ? "close" : "reopen"), closed ? "Cannot close the session" : "Cannot reopen the session", rollback);
}
