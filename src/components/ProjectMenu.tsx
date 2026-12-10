import { Check, Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Project } from "@/protocol/Project";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import { AddProjectDialog } from "./AddProjectDialog";

const ALL_VALUE = "__all_projects__";

/**
 * Shared searchable project picker popover used in the composer and the sidebar project filter. Includes an
 * "Add project…" action that opens the native folder picker on the local desktop or the remote folder browser dialog.
 */
export function ProjectMenu({
  projects,
  value,
  disabled,
  allLabel,
  addHostId,
  deviceNames,
  side = "bottom",
  onPick,
  onAdded,
  children,
}: {
  projects: Project[];
  value: string | null;
  disabled?: boolean;
  /** Optional top option that clears the selection (e.g. "All projects" in the sidebar filter). */
  allLabel?: string;
  /** Host to add a new project on; defaults to the primary/local host when omitted. */
  addHostId?: string | null;
  /** Optional map of projectId -> owning device name, shown when projects come from multiple devices. */
  deviceNames?: Record<string, string>;
  side?: "top" | "bottom";
  onPick: (projectId: string | null) => void;
  /** Called after a new project is added from this menu. */
  onAdded?: (project: Project) => void;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const platform = usePlatform();
  const environments = useAppStore((state) => state.environments);
  const primaryHostId = useAppStore((state) => state.primaryHostId);

  const targetHostId = addHostId ?? primaryHostId ?? null;
  const targetIsLocal =
    targetHostId !== null && environments[targetHostId] !== undefined
      ? environments[targetHostId].isLocal
      : platform?.kind === "desktop";

  const handleAdd = () => {
    setOpen(false);
    const pick = targetIsLocal ? (platform?.pickFolder ?? null) : null;
    if (pick === null) {
      setAdding(true);
      return;
    }
    void pick()
      .then((folder) => (folder === null ? undefined : api.addProject(folder, targetHostId)))
      .then((project) => {
        if (project) onAdded?.(project);
      })
      .catch((cause: unknown) => toast.error("Could not add the project", { description: messageOf(cause) }));
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild disabled={disabled}>
          {children}
        </PopoverTrigger>
        <PopoverContent align="start" side={side} collisionPadding={8} className="w-[300px] p-0">
          <Command defaultValue={value ?? (allLabel ? ALL_VALUE : undefined)}>
            <CommandInput placeholder="Search projects" aria-label="Search projects" />
            <CommandList className="max-h-[260px]">
              <CommandEmpty className="py-3 text-center text-xs text-subtle-foreground">
                {projects.length === 0 ? "No projects yet." : "No projects match."}
              </CommandEmpty>
              {allLabel ? (
                <CommandItem
                  value={ALL_VALUE}
                  keywords={[allLabel]}
                  onSelect={() => {
                    onPick(null);
                    setOpen(false);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{allLabel}</span>
                  {value === null ? <Check aria-hidden className="size-[15px] shrink-0" /> : null}
                </CommandItem>
              ) : null}
              {projects.map((project) => {
                const owner = deviceNames?.[project.id];
                return (
                  <CommandItem
                    key={project.id}
                    value={project.id}
                    keywords={[project.name, project.path, ...(owner ? [owner] : [])]}
                    onSelect={() => {
                      onPick(project.id);
                      setOpen(false);
                    }}
                  >
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{project.name}</span>
                        {owner ? <span className="shrink-0 text-[11.5px] text-subtle-foreground">{owner}</span> : null}
                      </div>
                      <span className="truncate text-[12px] text-subtle-foreground">{project.path}</span>
                    </div>
                    {project.id === value ? <Check aria-hidden className="size-[15px] shrink-0" /> : null}
                  </CommandItem>
                );
              })}
            </CommandList>
          </Command>
          <div className="border-t border-border p-1">
            <button
              type="button"
              onClick={handleAdd}
              className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm px-2 py-1.5 text-left text-xs text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Plus aria-hidden className="size-[15px] shrink-0" />
              <span>Add project…</span>
            </button>
          </div>
        </PopoverContent>
      </Popover>

      <AddProjectDialog
        open={adding}
        onOpenChange={setAdding}
        defaultHostId={targetHostId}
        onAdded={onAdded}
      />
    </>
  );
}
