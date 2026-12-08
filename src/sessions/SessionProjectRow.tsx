import { ChevronDown, Ellipsis, SquarePen } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";

import type { SessionGroupDot, SessionProjectRow as ProjectRow } from "./sessionList.logic";

const DOT_CLASS: Record<SessionGroupDot, string> = {
  attention: "bg-warning",
  failed: "bg-destructive",
  unread: "bg-success",
  working: "bg-info",
};

const DOT_LABEL: Record<SessionGroupDot, string> = {
  attention: "needs you",
  failed: "failed",
  unread: "done",
  working: "working",
};

export interface SessionProjectRowProps {
  row: ProjectRow;
  renaming: boolean;
  onToggle: (key: string) => void;
  onNewSession: (projectId: string) => void;
  onStartRename: (projectId: string, name: string) => void;
  onCommitRename: (projectId: string, name: string) => void;
  onCancelRename: () => void;
  onRequestRemove: (projectId: string, name: string) => void;
}

function ProjectNameEditor({
  name,
  onCommit,
  onCancel,
}: {
  name: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(name);
  const settled = useRef(false);

  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    const next = draft.trim();
    if (next.length === 0 || next === name) onCancel();
    else onCommit(next);
  };

  return (
    <input
      autoFocus
      value={draft}
      aria-label="Project name"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          settled.current = true;
          onCancel();
        }
      }}
      className="min-w-0 flex-1 rounded-sm bg-card px-1 text-xs text-foreground outline-none ring-1 ring-input ring-inset focus:ring-ring"
    />
  );
}

/** A project's header: its name, folding it, starting a session in it, and renaming or removing it. */
export function SessionProjectRow({
  row,
  renaming,
  onToggle,
  onNewSession,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onRequestRemove,
}: SessionProjectRowProps) {
  const projectId = row.projectId;

  return (
    <div className="group/project mt-4 flex h-7 min-w-0 items-center gap-0.5 rounded-md pr-0.5 pl-2 first:mt-1">
      <button
        type="button"
        aria-expanded={!row.collapsed}
        onClick={() => onToggle(row.key)}
        title={row.path}
        className="flex h-full min-w-0 flex-1 items-center gap-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronDown
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-subtle-foreground opacity-0 transition group-hover/project:opacity-100",
            row.collapsed && "-rotate-90 opacity-100",
          )}
        />
        {renaming && projectId !== null ? (
          <ProjectNameEditor
            name={row.name}
            onCommit={(name) => onCommitRename(projectId, name)}
            onCancel={onCancelRename}
          />
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-subtle-foreground group-hover/project:text-muted-foreground">
              {row.name}
            </span>
            {row.collapsed && row.dot !== null && (
              <span
                aria-hidden
                title={DOT_LABEL[row.dot]}
                className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[row.dot])}
              />
            )}
            {row.collapsed && row.count > 0 && (
              <span className="shrink-0 text-xs tabular-nums text-subtle-foreground">{row.count}</span>
            )}
          </>
        )}
      </button>

      <span className="flex shrink-0 items-center gap-0.5 opacity-0 group-focus-within/project:opacity-100 group-hover/project:opacity-100">
        {projectId !== null && (
          <>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`New session in ${row.name}`}
              title={`New session in ${row.name}`}
              onClick={() => onNewSession(projectId)}
            >
              <SquarePen />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-xs" aria-label={`${row.name} actions`} title="Project actions">
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem className="text-xs" onSelect={() => onStartRename(projectId, row.name)}>
                  Rename project
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  className="text-xs"
                  onSelect={() => onRequestRemove(projectId, row.name)}
                >
                  Remove project
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </span>
    </div>
  );
}
