import { compactThread } from "@/chat/actions";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { setClosed } from "@/runtime/writes";
import { APP_SHORTCUTS } from "@/shell/commands/keybindings";
import { registerCommands } from "@/shell/commands/registry";

import { startNewSession } from "./newSession";
import { orderedSessionIds, regenerateSessionTitle, setSnoozed } from "./sessionActions";
import { nextWaiting, stepSessionId } from "./sessionList.logic";

/**
 * The session commands, registered on import rather than on mount.
 *
 * The list lives in the sidebar, which is closed most of the time and is mounted twice when a narrow window shows
 * it in a sheet as well. A mount effect would take `threads.next` and friends away with it — and the sheet copy
 * unregistering by id would take the desktop copy's shortcuts with it too.
 */

const SNOOZE_AN_HOUR_MS = 60 * 60 * 1000;

function stepSession(delta: number): void {
  const next = stepSessionId(orderedSessionIds(), useSelection.getState().threadId, delta);
  if (next !== null) useSelection.getState().select(next);
}

function withOpenSession(action: (id: string) => void): void {
  const { threadId } = useSelection.getState();
  if (threadId !== null) action(threadId);
}

registerCommands([
  {
    id: "threads.new",
    title: "New session",
    group: "Sessions",
    shortcut: APP_SHORTCUTS.newSession,
    run: () => startNewSession(null),
  },
  {
    id: "threads.next",
    title: "Next session",
    group: "Sessions",
    shortcut: "mod+alt+arrowdown",
    run: () => stepSession(1),
  },
  {
    id: "threads.previous",
    title: "Previous session",
    group: "Sessions",
    shortcut: "mod+alt+arrowup",
    run: () => stepSession(-1),
  },
  {
    id: "threads.nextWaiting",
    title: "Next session that needs you",
    group: "Sessions",
    shortcut: APP_SHORTCUTS.nextWaiting,
    run: () => {
      const next = nextWaiting(Object.values(useAppStore.getState().threads), useSelection.getState().threadId);
      if (next !== null) useSelection.getState().select(next);
    },
  },
  {
    id: "threads.close",
    title: "Close the open session",
    group: "Sessions",
    run: () => withOpenSession((id) => setClosed(id, true)),
  },
  {
    id: "threads.snooze",
    title: "Snooze the open session for an hour",
    group: "Sessions",
    run: () => withOpenSession((id) => setSnoozed(id, Date.now() + SNOOZE_AN_HOUR_MS)),
  },
  {
    id: "threads.regenerateTitle",
    title: "Regenerate the open session's title",
    group: "Sessions",
    run: () => withOpenSession((id) => regenerateSessionTitle(id)),
  },
  {
    id: "threads.compact",
    title: "Compact the open session",
    group: "Sessions",
    run: () => withOpenSession((id) => void compactThread(id)),
  },
]);
