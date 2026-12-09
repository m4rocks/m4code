import { toast } from "sonner";

import { compactThread, reviewThread } from "@/chat/actions";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { buildSessionList, threadRowIds, type SessionThread } from "./sessionList.logic";

/**
 * The writes the session list makes. Triage covers pinning, settling, snoozing, reading and archiving, so one
 * helper carries most of the menu; the rest wraps a host call and reports a failure in a toast.
 */

/** `threads.fork` keeps entries up to and including the index, so the largest index forks the whole session. */
const FORK_FROM_THE_END = Number.MAX_SAFE_INTEGER;

function report(failure: string, error: unknown): void {
  toast.error(failure, { description: String(error) });
}

function call(work: Promise<unknown>, failure: string): void {
  void work.catch((error: unknown) => report(failure, error));
}

export function renameSession(id: string, title: string): void {
  call(api.renameThread(id, title), "Cannot rename the session");
}

export function setPinned(id: string, pinned: boolean): void {
  call(api.triageThread(id, pinned ? "pin" : "unpin"), "Cannot pin the session");
}

export function setSettled(id: string, settled: boolean): void {
  call(api.triageThread(id, settled ? "settle" : "unsettle"), "Cannot settle the session");
}

export function setArchived(id: string, archived: boolean): void {
  call(api.triageThread(id, archived ? "archive" : "unarchive"), "Cannot archive the session");
}

export function setRead(id: string, read: boolean): void {
  call(api.triageThread(id, read ? "read" : "unread"), "Cannot mark the session read");
}

export function setSnoozed(id: string, until: number | null): void {
  call(
    until === null ? api.triageThread(id, "unsnooze") : api.triageThread(id, "snooze", until),
    until === null ? "Cannot unsnooze the session" : "Cannot snooze the session",
  );
}

/**
 * Places a session at `position` in its group; when dropped across the pinned boundary, pins or unpins first so
 * the host's pin handler does not clear the new position.
 */
export function moveSession(id: string, position: number, pinned?: boolean): void {
  const existing = useAppStore.getState().threads[id];
  const applyLocal = (nextThread: typeof existing) => {
    if (nextThread === undefined) return;
    useAppStore.setState((state) => {
      const owner = state.threadHosts[id];
      const ownerEnv = owner ? state.environments[owner] : undefined;
      return {
        threads: { ...state.threads, [id]: nextThread },
        ...(owner && ownerEnv
          ? {
              environments: {
                ...state.environments,
                [owner]: { ...ownerEnv, threads: { ...ownerEnv.threads, [id]: nextThread } },
              },
            }
          : {}),
      };
    });
  };
  if (existing !== undefined) {
    applyLocal({
      ...existing,
      position,
      ...(pinned === undefined ? {} : { pinnedAt: pinned ? Date.now() : null }),
    });
  }
  const work =
    pinned === undefined
      ? api.moveThread(id, position)
      : api.triageThread(id, pinned ? "pin" : "unpin").then(() => api.moveThread(id, position));
  void work.catch((error: unknown) => {
    if (existing !== undefined) {
      const current = useAppStore.getState().threads[id];
      if (current !== undefined && current.position === position) {
        applyLocal(existing);
      }
    }
    report("Cannot reorder the session", error);
  });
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
  call(api.deleteThread(id), "Cannot delete the session");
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
    case "pin":
      return setPinned(thread.id, true);
    case "unpin":
      return setPinned(thread.id, false);
    case "unsnooze":
      return setSnoozed(thread.id, null);
    case "settle":
      return setSettled(thread.id, true);
    case "unsettle":
      return setSettled(thread.id, false);
    case "read":
      return setRead(thread.id, true);
    case "unread":
      return setRead(thread.id, false);
    case "archive":
      return setArchived(thread.id, true);
    case "unarchive":
      return setArchived(thread.id, false);
    case "fork":
      return forkSession(thread.id);
    case "review":
      return void reviewThread(thread.id);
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
