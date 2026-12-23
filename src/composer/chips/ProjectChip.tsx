import { ChevronDown, FolderOpen } from "lucide-react";

import { ProjectMenu } from "@/components/ProjectMenu";
import type { Project } from "@/protocol/Project";

import { ComposerChip } from "@/components/ComposerChip";

/** The project a new session starts in: a chip with its name, opening the shared searchable project menu. */
export function ProjectChip({
  projects,
  value,
  hostId,
  locked,
  onPick,
}: {
  projects: Project[];
  value: string | null;
  hostId: string | null;
  locked: boolean;
  onPick: (projectId: string) => void;
}) {
  const chosen = projects.find((project) => project.id === value) ?? null;

  if (locked) {
    if (!chosen) return null;
    return (
      <ComposerChip tone="strip" asChild className="pointer-events-none">
        <span aria-label={`Project: ${chosen.name}`}>
          <FolderOpen aria-hidden className="size-[13px] shrink-0" />
          <span className="max-w-40 truncate">{chosen.name}</span>
        </span>
      </ComposerChip>
    );
  }

  return (
    <ProjectMenu
      projects={projects}
      value={value}
      addHostId={hostId}
      side="top"
      onPick={(projectId) => {
        if (projectId !== null) onPick(projectId);
      }}
      onAdded={(project) => onPick(project.id)}
    >
      <ComposerChip tone="strip" aria-label={`Project: ${chosen?.name ?? "none"}`}>
        <FolderOpen aria-hidden className="size-[13px] shrink-0" />
        <span className="max-w-40 truncate">{chosen?.name ?? "Pick a project"}</span>
        <ChevronDown aria-hidden className="size-[11px] opacity-70 tight:hidden" />
      </ComposerChip>
    </ProjectMenu>
  );
}
