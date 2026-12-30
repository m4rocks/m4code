import { compactThread } from "@/chat/actions";
import { paneHasFocus } from "@/editor/editorCommands";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { setClosed, setSnoozed } from "@/runtime/writes";
import { APP_SHORTCUTS, DESKTOP_SHORTCUTS, isMac } from "@/shell/commands/keybindings";
import { registerCommands } from "@/shell/commands/registry";

import { startNewSession } from "./newSession";
import { orderedSessionIds, regenerateSessionTitle, reopenLastClosedSession } from "./sessionActions";
import { nextWaiting, sessionAtSlot, stepSessionId } from "./sessionList.logic";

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

function focusInTerminal(): boolean {
  return document.activeElement?.closest(".xterm") != null;
}

/** Whether Mod+W should close the open session: never from the editor, a terminal, a side pane, Home, or a closed session. */
function canCloseOpenSession(): boolean {
  if (paneHasFocus()) return false;
  if (document.activeElement?.closest(".xterm, [data-split-pane]") != null) return false;
  const { threadId } = useSelection.getState();
  if (threadId === null) return false;
  const thread = useAppStore.getState().threads[threadId];
  return thread !== undefined && thread.closedAt === null;
}

/** The number keys jump to a session as browser tabs do: 1..8 to that place in the list, 9 to the last one. */
function slotCommand(slot: number) {
  return {
    id: `threads.goTo${slot}`,
    title: slot === 9 ? "Go to last session" : `Go to session ${slot}`,
    group: "Sessions",
    desktopShortcuts: [`mod+${slot}`],
    hidden: true,
    // On Windows and Linux, Ctrl+3..8 send control characters to xterm; keep all Ctrl+1..9 in a focused terminal.
    when: () => isMac() || !focusInTerminal(),
    run: () => {
      const id = sessionAtSlot(orderedSessionIds(), slot);
      if (id !== null) useSelection.getState().select(id);
    },
  };
}

registerCommands([
  {
    id: "threads.new",
    title: "New session",
    group: "Sessions",
    shortcut: APP_SHORTCUTS.newSession,
    desktopShortcuts: [DESKTOP_SHORTCUTS.newSession],
    run: () => startNewSession(null),
  },
  {
    id: "threads.next",
    title: "Next session",
    group: "Sessions",
    shortcut: "mod+alt+arrowdown",
    desktopShortcuts: DESKTOP_SHORTCUTS.nextSession,
    run: () => stepSession(1),
  },
  {
    id: "threads.previous",
    title: "Previous session",
    group: "Sessions",
    shortcut: "mod+alt+arrowup",
    desktopShortcuts: DESKTOP_SHORTCUTS.previousSession,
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
    desktopShortcuts: [DESKTOP_SHORTCUTS.closeSession],
    when: canCloseOpenSession,
    run: () => withOpenSession((id) => setClosed(id, true)),
  },
  {
    id: "threads.reopenClosed",
    title: "Reopen last closed session",
    group: "Sessions",
    desktopShortcuts: [DESKTOP_SHORTCUTS.reopenClosed],
    run: reopenLastClosedSession,
  },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(slotCommand),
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
