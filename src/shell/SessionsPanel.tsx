import { Plus } from "lucide-react";

import { SessionList } from "@/sessions/SessionList";
import { Button } from "@/ui/button";

import { runCommand } from "./commands";

/**
 * The sessions slot. A placeholder: the list and the composer's projects arrive with the timeline work. The
 * button runs `threads.new` if something registered it, so the real behaviour plugs in without touching this.
 */
export function SessionsPanel() {
  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <header className="flex h-9 shrink-0 items-center justify-between pr-1.5 pl-3">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">Sessions</h2>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="New session"
          title="New session"
          onClick={() => runCommand("threads.new")}
        >
          <Plus />
        </Button>
      </header>
      <div className="min-h-0 flex-1">
        <SessionList />
      </div>
    </div>
  );
}
