import { ChevronDown, FolderOpen, FolderPlus, Plus, Search, Settings2 } from "lucide-react";
import { useMemo, useState } from "react";

import { AddProjectDialog } from "@/sessions/AddProjectDialog";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { useAppStore } from "@/runtime/store";
import { runCommand } from "@/shell/commands";

import { UsageFooter } from "./UsageFooter";

/**
 * The sessions panel, as the old app had it: the project chip and the way into Settings, the search field, the
 * row that starts a session, the list, and the usage limits at the foot.
 */
export function SessionsPanel() {
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState("");
  const projects = useAppStore((state) => state.projects);
  const projectName = projects.length === 1 ? projects[0].name : "All projects";

  const query = useMemo(() => filter.trim().toLowerCase(), [filter]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 px-2 pt-2">
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="flex h-6 min-w-0 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <FolderOpen aria-hidden className="size-[13px]" />
          <span className="min-w-0 truncate">{projectName}</span>
          <ChevronDown aria-hidden className="size-3 shrink-0" />
        </button>
        <button
          type="button"
          aria-label="Add a project"
          title="Add a project"
          onClick={() => setAdding(true)}
          className="grid size-[22px] shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <FolderPlus aria-hidden className="size-[13px]" />
        </button>
        <button
          type="button"
          aria-label="Settings"
          title="Settings"
          onClick={() => runCommand("settings.open")}
          className="ms-auto grid size-[22px] shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Settings2 aria-hidden className="size-[13px]" />
        </button>
      </div>

      <div className="px-2 pt-2">
        <label className="flex h-[26px] items-center gap-1.5 rounded-md border border-border bg-inset px-2 focus-within:border-ring">
          <Search aria-hidden className="size-3 shrink-0 text-subtle-foreground" />
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search sessions and projects"
            aria-label="Search sessions and projects"
            className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-subtle-foreground"
          />
        </label>
      </div>

      <button
        type="button"
        onClick={() => startNewSession(null)}
        className="mx-2 mt-1.5 flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <Plus aria-hidden className="size-3.5" />
        New session
      </button>

      <div className="min-h-0 flex-1 pt-1">
        <SessionList query={query} />
      </div>

      <UsageFooter />
      <AddProjectDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}
