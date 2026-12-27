import { ChevronDown, FolderOpen, MessageCircle } from "lucide-react";

import { ProjectMenu } from "@/components/ProjectMenu";
import type { Project } from "@/protocol/Project";

import { ComposerChip } from "@/components/ComposerChip";

/**
 * The project a session works in, or none: a chip with its name, opening the shared searchable project menu. Before a
 * session starts it picks where; on an open one it moves the session there.
 */
export function ProjectChip({
  projects,
  value,
  hostId,
  locked,
  busy,
  offerNone,
  onPick,
}: {
  projects: Project[];
  /** Null for no project. */
  value: string | null;
  hostId: string | null;
  locked: boolean;
  /** A turn is running, which the session cannot be moved under. */
  busy: boolean;
  offerNone: boolean;
  onPick: (projectId: string | null) => void;
}) {
  const chosen = projects.find((project) => project.id === value) ?? null;
  const name = chosen?.name ?? (value === null ? "No project" : null);
  const Icon = value === null ? MessageCircle : FolderOpen;

  if (locked) {
    if (!name) return null;
    return (
      <ComposerChip tone="strip" asChild className="pointer-events-none">
        <span aria-label={`Project: ${name}`}>
          <Icon aria-hidden className="size-[13px] shrink-0" />
          <span className="max-w-40 truncate">{name}</span>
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
      disabledReason={busy ? "Session is working" : undefined}
      offerNone={offerNone}
      onPick={onPick}
      onAdded={(project) => {
        if (!busy) onPick(project.id);
      }}
    >
      <ComposerChip tone="strip" aria-label={`Project: ${name ?? "none"}`}>
        <Icon aria-hidden className="size-[13px] shrink-0" />
        <span className="max-w-40 truncate">{name ?? "Pick a project"}</span>
        <ChevronDown aria-hidden className="size-[11px] opacity-70 tight:hidden" />
      </ComposerChip>
    </ProjectMenu>
  );
}
