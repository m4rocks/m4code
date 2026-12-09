import { ChevronDown, FolderOpen, Plus, Search, Settings2 } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";

import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { AddProjectDialog } from "@/sessions/AddProjectDialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ui/input-group";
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
  const [projectId, setProjectId] = useState<string | null>(null);
  const chosen = projects.find((project) => project.id === projectId) ?? null;
  const projectName = chosen?.name ?? "All projects";

  const query = useMemo(() => filter.trim().toLowerCase(), [filter]);

  // The desktop's own folder picker when there is one, once per click; a browser browses the host's folders instead.
  const platform = usePlatform();
  const mac = platform?.platformName === "macos";
  const addProject = () => {
    const pick = platform?.pickFolder ?? null;
    if (pick === null) {
      setAdding(true);
      return;
    }
    void pick()
      .then((folder) => (folder === null ? undefined : api.addProject(folder)))
      .catch((cause: unknown) => toast.error("Could not add the project", { description: messageOf(cause) }));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* The list reaches the window's top edge, so its first row is where the window is dragged from, as tall as the
          top bar beside it; on macOS it sits under the window buttons. */}
      <div
        data-tauri-drag-region
        className={cn("flex shrink-0 items-center gap-1 px-2", mac && "mt-7")}
        style={{ height: "var(--topbar-h)" }}
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            >
              <FolderOpen aria-hidden className="size-[13px]" />
              <span className="min-w-0 truncate">{projectName}</span>
              <ChevronDown aria-hidden className="size-3 shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-[200px]">
            <DropdownMenuItem onSelect={() => setProjectId(null)}>All projects</DropdownMenuItem>
            {projects.map((project) => (
              <DropdownMenuItem key={project.id} onSelect={() => setProjectId(project.id)}>
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={addProject}>Add project…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Settings"
          title="Settings"
          onClick={() => runCommand("settings.open")}
          className="ms-auto size-[22px] text-muted-foreground hover:text-foreground"
        >
          <Settings2 aria-hidden className="size-[13px]" />
        </Button>
      </div>

      <div className="px-2">
        <InputGroup className="h-[26px] bg-inset shadow-none dark:bg-inset">
          <InputGroupAddon className="pl-2">
            <Search aria-hidden className="size-3 text-subtle-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search sessions and projects"
            aria-label="Search sessions and projects"
            className="h-full text-[12.5px] placeholder:text-subtle-foreground"
          />
        </InputGroup>
      </div>

      <button
        type="button"
        onClick={() => startNewSession(chosen?.id ?? null)}
        className="mx-2 mt-1.5 flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <Plus aria-hidden className="size-3.5" />
        New session
      </button>

      <div className="min-h-0 flex-1 pt-1">
        <SessionList query={query} projectId={chosen?.id ?? null} />
      </div>

      <UsageFooter />
      <AddProjectDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}
