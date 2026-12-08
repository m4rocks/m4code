import { FolderPlus, Plus } from "lucide-react";
import { useEffect, useState } from "react";

import { useSelection } from "@/runtime/selection";
import { AddProjectDialog } from "@/sessions/AddProjectDialog";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { orderedSessionIds, setArchived, setSnoozed } from "@/sessions/sessionActions";
import { stepSessionId } from "@/sessions/sessionList.logic";
import { Button } from "@/ui/button";

import { registerCommands } from "./commands";

const SNOOZE_AN_HOUR_MS = 60 * 60 * 1000;

function stepSession(delta: number): void {
  const next = stepSessionId(orderedSessionIds(), useSelection.getState().threadId, delta);
  if (next !== null) useSelection.getState().select(next);
}

function withOpenSession(action: (id: string) => void): void {
  const { threadId } = useSelection.getState();
  if (threadId !== null) action(threadId);
}

/** The sessions slot: the list, the buttons over it, and the commands the palette and keybindings share. */
export function SessionsPanel() {
  const [adding, setAdding] = useState(false);

  useEffect(
    () =>
      registerCommands([
        {
          id: "threads.new",
          title: "New session",
          group: "Sessions",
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
          id: "threads.archive",
          title: "Archive the open session",
          group: "Sessions",
          run: () => withOpenSession((id) => setArchived(id, true)),
        },
        {
          id: "threads.snooze",
          title: "Snooze the open session for an hour",
          group: "Sessions",
          run: () => withOpenSession((id) => setSnoozed(id, Date.now() + SNOOZE_AN_HOUR_MS)),
        },
      ]),
    [],
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <header className="flex h-9 shrink-0 items-center justify-between pr-1.5 pl-3">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">Sessions</h2>
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Add a project"
            title="Add a project"
            onClick={() => setAdding(true)}
          >
            <FolderPlus />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="New session"
            title="New session"
            onClick={() => startNewSession(null)}
          >
            <Plus />
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1">
        <SessionList />
      </div>
      <AddProjectDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}
