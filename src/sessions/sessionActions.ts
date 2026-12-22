import { toast } from "sonner";

import { compactThread } from "@/chat/actions";
import { api } from "@/runtime/api";
import { useShellLayout } from "@/shell/layout";
import { evictCachedThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { queueClose } from "@/runtime/sessionCache";
import { patchThreadOptimistic, useAppStore } from "@/runtime/store";

import { sendOff } from "./sendOff";
import { buildSessionList, threadRowIds, type SessionThread } from "./sessionList.logic";

/**
 * The writes the session list makes. Triage covers pinning, settling, snoozing, reading and closing, so one
 * helper carries most of the menu; each mutation patches the store optimistically and rolls back on failure.
 */

/** `threads.fork` keeps entries up to and including the index, so the largest index forks the whole session. */
const FORK_FROM_THE_END = Number.MAX_SAFE_INTEGER;

function report(failure: string, error: unknown): void {
  toast.error(failure, { description: String(error) });
}

function call(work: Promise<unknown>, failure: string, rollback?: (() => void) | null): void {
  void work.catch((error: unknown) => {
    rollback?.();
    report(failure, error);
  });
}

export function renameSession(id: string, title: string): void {
  const rollback = patchThreadOptimistic(id, { title });
  call(api.renameThread(id, title), "Cannot rename the session", rollback);
}

export function regenerateSessionTitle(id: string): void {
  call(
    api.regenerateThreadTitle(id).then((title) => {
      patchThreadOptimistic(id, { title });
    }),
    "Cannot regenerate the title",
  );
}

export function setPinned(id: string, pinned: boolean): void {
  const rollback = patchThreadOptimistic(id, { pinnedAt: pinned ? Date.now() : null, position: null });
  call(api.triageThread(id, pinned ? "pin" : "unpin"), pinned ? "Cannot pin the session" : "Cannot unpin the session", rollback);
}

export function setClosed(id: string, closed: boolean): void {
  // A closed session is finished with, so its pane gives way to Home at once.
  if (closed && useSelection.getState().threadId === id) useSelection.getState().select(null);
  const write = () => {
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
  };
  // A session leaving the live list drops into the Closed shelf before the list closes over it.
  if (closed) sendOff(id, "closed", write);
  else write();
}

export function setSnoozed(id: string, until: number | null): void {
  const write = () => {
    const rollback = patchThreadOptimistic(id, {
      snoozedUntil: until,
      ...(until !== null ? { closedAt: null } : {}),
    });
    call(
      until === null ? api.triageThread(id, "unsnooze") : api.triageThread(id, "snooze", until),
      until === null ? "Cannot unsnooze the session" : "Cannot snooze the session",
      rollback,
    );
  };
  if (until !== null && until > Date.now()) sendOff(id, "snoozed", write);
  else write();
}

/**
 * Places a session at `position` in its group; when dropped across the pinned boundary, pins or unpins first so
 * the host's pin handler does not clear the new position.
 */
export function moveSession(id: string, position: number, pinned?: boolean): void {
  const rollback = patchThreadOptimistic(id, (current) => ({
    ...current,
    position,
    ...(pinned === undefined ? {} : { pinnedAt: pinned ? Date.now() : null }),
  }));
  const work =
    pinned === undefined
      ? api.moveThread(id, position)
      : api.triageThread(id, pinned ? "pin" : "unpin").then(() => api.moveThread(id, position));
  call(work, "Cannot reorder the session", rollback);
}

export function forkSession(id: string): void {
  api
    .forkThread(id, FORK_FROM_THE_END)
    .then((fork) => useSelection.getState().select(fork.id))
    .catch((error: unknown) => report("Cannot fork the session", error));
}

export function deleteSession(id: string): void {
  // Close the conversation first: its events stop arriving before the row disappears.
  if (useSelection.getState().threadId === id) useSelection.getState().select(null);
  evictCachedThread(id);
  const snapshot = useAppStore.getState();
  const prevThread = snapshot.threads[id];
  const prevOwner = snapshot.threadHosts[id];
  if (prevThread !== undefined) {
    useAppStore.setState((state) => {
      const threads = { ...state.threads };
      delete threads[id];
      const ownerEnv = prevOwner ? state.environments[prevOwner] : undefined;
      if (prevOwner && ownerEnv) {
        const envThreads = { ...ownerEnv.threads };
        delete envThreads[id];
        return {
          threads,
          environments: {
            ...state.environments,
            [prevOwner]: { ...ownerEnv, threads: envThreads },
          },
        };
      }
      return { threads };
    });
  }
  call(api.deleteThread(id), "Cannot delete the session", () => {
    if (prevThread === undefined) return;
    useAppStore.setState((state) => {
      if (state.threads[id] !== undefined) return {};
      const ownerEnv = prevOwner ? state.environments[prevOwner] : undefined;
      return {
        threads: { ...state.threads, [id]: prevThread },
        ...(prevOwner && ownerEnv
          ? {
              environments: {
                ...state.environments,
                [prevOwner]: { ...ownerEnv, threads: { ...ownerEnv.threads, [id]: prevThread } },
              },
            }
          : {}),
      };
    });
  });
}

/**
 * One entry id from `buildSessionMenu`. A rename opens the row's editor instead of writing, so the list owns
 * it; every other id lands here.
 */
export function runSessionMenuAction(thread: SessionThread, entryId: string): void {
  if (entryId.startsWith("snooze:")) {
    const until = Number(entryId.slice(entryId.lastIndexOf(":") + 1));
    if (Number.isFinite(until)) setSnoozed(thread.id, until);
    return;
  }
  switch (entryId) {
    case "beside":
      return useShellLayout.getState().openSplit({ kind: "subagent", threadId: thread.id });
    case "regenerateTitle":
      return regenerateSessionTitle(thread.id);
    case "pin":
      return setPinned(thread.id, true);
    case "unpin":
      return setPinned(thread.id, false);
    case "unsnooze":
      return setSnoozed(thread.id, null);
    case "close":
      return setClosed(thread.id, true);
    case "reopen":
      return setClosed(thread.id, false);
    case "fork":
      return forkSession(thread.id);
    case "compact":
      return void compactThread(thread.id);
    case "delete":
      return deleteSession(thread.id);
    default:
      return;
  }
}

/** Every listed session, in row order, whatever the panel's folds say. Feeds `threads.next`. */
export function orderedSessionIds(): string[] {
  return threadRowIds(buildSessionList(Object.values(useAppStore.getState().threads), Date.now(), { flat: true }));
}
