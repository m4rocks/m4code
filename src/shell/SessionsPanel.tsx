import { FolderPlus, Plus } from "lucide-react";
import { useState } from "react";

import { AddProjectDialog } from "@/sessions/AddProjectDialog";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { Button } from "@/ui/button";

/** The sessions slot: the list and the buttons over it. Its commands live in `sessions/sessionCommands`. */
export function SessionsPanel() {
  const [adding, setAdding] = useState(false);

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
