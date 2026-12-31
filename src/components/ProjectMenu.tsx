import { Folder, MessageCircle, Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Project } from "@/protocol/Project";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Command, CommandEmpty, CommandList } from "@/ui/command";
import { Popover, PopoverTrigger } from "@/ui/popover";

import { AddProjectDialog } from "./AddProjectDialog";
import { PickerAction, PickerContent, PickerFooter, PickerGroup, PickerRow, PickerSearch } from "./picker";

/** The rows inside the popover, mounted only while the popover content is present. */
function ProjectMenuRows({
  projects,
  value,
  disabledReason,
  offerNone,
  onPick,
  onAdd,
}: {
  projects: Project[];
  value: string | null;
  disabledReason?: string;
  offerNone: boolean;
  onPick: (projectId: string | null) => void;
  onAdd: () => void;
}) {
  return (
    <>
      <Command defaultValue={value ?? "no-project"} className="min-h-0 flex-1">
        <PickerSearch placeholder="Search projects" />
        <CommandList className="min-h-0 flex-1">
          <CommandEmpty className="py-4 text-center text-2sm text-subtle-foreground">
            {projects.length === 0 ? "No projects yet." : "No projects match."}
          </CommandEmpty>
          <PickerGroup>
            {offerNone && (
              <PickerRow
                value="no-project"
                keywords={["No project", "chat"]}
                icon={<MessageCircle aria-hidden />}
                title="No project"
                detail={disabledReason ?? "Just talk, and move to a project later"}
                disabled={disabledReason !== undefined}
                selected={value === null}
                onSelect={() => onPick(null)}
              />
            )}
            {projects.map((project) => (
              <PickerRow
                key={project.id}
                value={project.id}
                keywords={[project.name, project.path]}
                icon={<Folder aria-hidden />}
                title={project.name}
                detail={disabledReason ?? project.path}
                disabled={disabledReason !== undefined}
                selected={project.id === value}
                onSelect={() => onPick(project.id)}
              />
            ))}
          </PickerGroup>
        </CommandList>
      </Command>
      <PickerFooter>
        <PickerAction onClick={onAdd}>
          <Plus aria-hidden />
          Add project…
        </PickerAction>
      </PickerFooter>
    </>
  );
}

/**
 * Shared searchable project picker popover used in the composer. Includes an
 * "Add project…" action that opens the native folder picker on the local desktop or the remote folder browser dialog.
 */
export function ProjectMenu({
  projects,
  value,
  disabledReason,
  addHostId,
  side = "bottom",
  offerNone = false,
  onPick,
  onAdded,
  children,
}: {
  projects: Project[];
  value: string | null;
  /** When set, project rows are disabled with this reason as their detail; the trigger stays clickable. */
  disabledReason?: string;
  /** Host to add a new project on; defaults to the primary/local host when omitted. */
  addHostId?: string | null;
  side?: "top" | "bottom";
  /** Lists "No project" first, which picks null. */
  offerNone?: boolean;
  onPick: (projectId: string | null) => void;
  /** Called after a new project is added from this menu. */
  onAdded?: (project: Project) => void;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const platform = usePlatform();
  const primaryHostId = useAppStore((state) => state.primaryHostId);
  // Only the target host's own locality matters here, so select just it rather than the whole environments record.
  const targetIsLocalFromEnv = useAppStore((state) => {
    const hostId = addHostId ?? state.primaryHostId;
    return hostId !== null ? state.environments[hostId]?.isLocal : undefined;
  });

  const targetHostId = addHostId ?? primaryHostId ?? null;
  const targetIsLocal = targetIsLocalFromEnv ?? platform?.kind === "desktop";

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
        <PopoverTrigger asChild>
          {children}
        </PopoverTrigger>
        <PickerContent side={side}>
          <ProjectMenuRows
            projects={projects}
            value={value}
            disabledReason={disabledReason}
            offerNone={offerNone}
            onPick={(projectId) => {
              onPick(projectId);
              setOpen(false);
            }}
            onAdd={handleAdd}
          />
        </PickerContent>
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
