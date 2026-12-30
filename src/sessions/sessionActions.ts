import { compactThread } from "@/chat/actions";
import { api } from "@/runtime/api";
import { useShellLayout } from "@/shell/layout";
import { evictCachedThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { patchThreadOptimistic, removeThreadOptimistic, useAppStore } from "@/runtime/store";
import { whileChanging } from "@/runtime/sessionChanges";
import { call, report, setClosed, setSnoozed } from "@/runtime/writes";

import { buildSessionList, latestClosedSessionId, type SessionThread } from "./sessionList.logic";

/**
 * The writes the session list makes. Triage covers pinning, settling, snoozing, reading and closing, so one
 * helper carries most of the menu; each mutation patches the store optimistically and rolls back on failure.
 */

/** `threads.fork` keeps entries up to and including the index, so the largest index forks the whole session. */
const FORK_FROM_THE_END = Number.MAX_SAFE_INTEGER;

export function renameSession(id: string, title: string): void {
  const rollback = patchThreadOptimistic(id, { title });
  call(api.renameThread(id, title), "Cannot rename the session", rollback);
}

export function regenerateSessionTitle(id: string): void {
  call(
    whileChanging(id, "title", async () => {
      const title = await api.regenerateThreadTitle(id);
      patchThreadOptimistic(id, { title });
    }),
    "Cannot regenerate the title",
  );
}

export function setPinned(id: string, pinned: boolean): void {
  const rollback = patchThreadOptimistic(id, { pinnedAt: pinned ? Date.now() : null, position: null });
  call(api.triageThread(id, pinned ? "pin" : "unpin"), pinned ? "Cannot pin the session" : "Cannot unpin the session", rollback);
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
  // Off the list first: that moves the screen on (`followClosed`), which lets go of the conversation and keeps a copy.
  const rollback = removeThreadOptimistic(id);
  evictCachedThread(id);
  call(api.deleteThread(id), "Cannot delete the session", rollback);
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

/** Every listed session, in row order. Feeds `threads.next`. */
export function orderedSessionIds(): string[] {
  return buildSessionList(Object.values(useAppStore.getState().threads), Date.now()).live.map((thread) => thread.id);
}

/** Reopens the most recently closed session and selects it; does nothing when the Closed shelf is empty. */
export function reopenLastClosedSession(): void {
  const id = latestClosedSessionId(Object.values(useAppStore.getState().threads), Date.now());
  if (id === null) return;
  useSelection.getState().select(id);
  setClosed(id, false);
}
