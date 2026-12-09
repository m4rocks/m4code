import { FolderPlus, SquarePen } from "lucide-react";
import { useState } from "react";

import { AddProjectDialog } from "@/sessions/AddProjectDialog";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { Button } from "@/ui/button";

import { UsageFooter } from "./UsageFooter";

/** The sessions slot: the list and the buttons over it. Its commands live in `sessions/sessionCommands`. */
export function SessionsPanel() {
  const [adding, setAdding] = useState(false);

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <header className="flex shrink-0 items-center gap-1 px-2 pt-2 pb-1">
        <button
          type="button"
          onClick={() => startNewSession(null)}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <SquarePen aria-hidden className="size-3.5" />
          New session
        </button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Add a project"
          title="Add a project"
          onClick={() => setAdding(true)}
          className="text-muted-foreground"
        >
          <FolderPlus />
        </Button>
      </header>
      <div className="min-h-0 flex-1">
        <SessionList />
      </div>
      <UsageFooter />
      <AddProjectDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}
