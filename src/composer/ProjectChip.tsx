import { Check, ChevronDown, FolderOpen } from "lucide-react";
import { useState } from "react";

import type { Project } from "@/protocol/Project";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import { ComposerChip } from "./ComposerChip";

/** The project a new session starts in: a chip with its name, opening a searchable list of every project. */
export function ProjectChip({
  projects,
  value,
  disabled,
  onPick,
}: {
  projects: Project[];
  value: string | null;
  disabled?: boolean;
  onPick: (projectId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const chosen = projects.find((project) => project.id === value) ?? null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        <ComposerChip aria-label={`Project: ${chosen?.name ?? "none"}`}>
          <FolderOpen aria-hidden className="size-3.5 text-muted-foreground" />
          <span className="max-w-40 truncate">{chosen?.name ?? "Pick a project"}</span>
          <ChevronDown aria-hidden className="size-3 text-subtle-foreground" />
        </ComposerChip>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" collisionPadding={8} className="w-[300px] p-0">
        <Command defaultValue={value ?? undefined}>
          <CommandInput placeholder="Search projects" aria-label="Search projects" />
          <CommandList className="max-h-[260px]">
            <CommandEmpty className="py-3 text-center text-xs text-subtle-foreground">
              {projects.length === 0 ? "Add a project from the sidebar first." : "No projects match."}
            </CommandEmpty>
            {projects.map((project) => (
              <CommandItem
                key={project.id}
                value={project.id}
                keywords={[project.name, project.path]}
                onSelect={() => {
                  onPick(project.id);
                  setOpen(false);
                }}
              >
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{project.name}</span>
                  <span className="truncate text-[11px] text-subtle-foreground">{project.path}</span>
                </div>
                {project.id === value ? <Check aria-hidden className="size-3.5" /> : null}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
