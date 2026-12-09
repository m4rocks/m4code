import { Check, ChevronRight, Clock, Ellipsis, GitBranch, Loader2 } from "lucide-react";

import { HarnessLogo } from "@/settings/HarnessLogo";
import { useRef, useState } from "react";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/ui/dropdown-menu";

import { renameSession, runSessionMenuAction } from "./sessionActions";
import { SessionMenuEntries, contextMenuPrimitives, dropdownMenuPrimitives } from "./SessionMenu";
import { buildSessionMenu } from "./sessionMenu.logic";
import {
  isSnoozed,
  lastPathSegment,
  relativeTime,
  sessionStatus,
  showsUnreadDot,
  snoozeWakeLabel,
  type SessionStatus,
  type SessionThread,
} from "./sessionList.logic";

export interface SessionRowProps {
  thread: SessionThread;
  now: number;
  depth: number;
  childCount: number;
  childrenOpen: boolean;
  renaming: boolean;
  onToggleChildren: (id: string) => void;
  onStartRename: (thread: SessionThread) => void;
  onEndRename: () => void;
  onRequestDelete: (thread: SessionThread) => void;
}

const STATUS_LABEL: Record<SessionStatus, string> = {
  working: "working",
  needsYou: "needs you",
  failed: "failed",
  limited: "limited",
  idle: "idle",
  closed: "closed",
};

const HARNESS_NAME: Record<Harness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** The one mark a row gets, as the old app drew them: a spinner, a check, a warning, or a quiet ring. */
function StatusIndicator({ thread }: { thread: SessionThread }) {
  const status = sessionStatus(thread);
  // Done is the user's word on the session, so it shows over a quiet status; work or trouble still shows first.
  if (thread.settledAt !== null && (status === "idle" || status === "closed")) {
    return (
      <span className="grid size-[14px] shrink-0 place-items-center">
        <Check aria-hidden className="size-[12px] text-muted-foreground" />
      </span>
    );
  }
  switch (status) {
    case "working":
      return (
        <span className="grid size-[14px] shrink-0 place-items-center">
          <Loader2 aria-hidden className="size-[11px] animate-spin text-muted-foreground" />
        </span>
      );
    case "needsYou":
      return (
        <span className="grid size-[14px] shrink-0 place-items-center">
          <span aria-hidden className="size-[6px] rounded-full bg-primary" />
        </span>
      );
    case "failed":
      return (
        <span className="grid size-[14px] shrink-0 place-items-center">
          <span aria-hidden className="size-[6px] rounded-full bg-destructive" />
        </span>
      );
    case "limited":
      return (
        <span className="grid size-[14px] shrink-0 place-items-center">
          <Clock aria-hidden className="size-[11px] text-warning" />
        </span>
      );
    default:
      return (
        <span className="grid size-[14px] shrink-0 place-items-center">
          <span aria-hidden className="size-[7px] rounded-full border border-subtle-foreground/60" />
        </span>
      );
  }
}

function TitleEditor({
  title,
  onCommit,
  onCancel,
}: {
  title: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(title);
  const settled = useRef(false);

  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    const next = draft.trim();
    if (next.length === 0 || next === title) onCancel();
    else onCommit(next);
  };

  return (
    <input
      autoFocus
      value={draft}
      aria-label="Session title"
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
      onClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm bg-card px-1 text-xs text-foreground outline-none ring-1 ring-input ring-inset focus:ring-ring"
    />
  );
}

export function SessionRow({
  thread,
  now,
  depth,
  childCount,
  childrenOpen,
  renaming,
  onToggleChildren,
  onStartRename,
  onEndRename,
  onRequestDelete,
}: SessionRowProps) {
  const selected = useSelection((state) => state.threadId === thread.id);
  const status = sessionStatus(thread);
  // The session on screen is being read as it changes.
  const unread = !selected && showsUnreadDot(thread, now);
  const snoozed = isSnoozed(thread, now);
  const elapsed = relativeTime(thread.lastActivity, now);
  // A snoozed row counts down to its wake instead of up from its last activity; the clock icon says which.
  const timeValue = snoozed ? snoozeWakeLabel(thread.snoozedUntil ?? now, now) : elapsed.value;
  const timeLabel = snoozed ? `wakes in ${timeValue}` : elapsed.label;
  const worktree = thread.worktree === null ? null : lastPathSegment(thread.worktree);
  const project = useAppStore((state) =>
    thread.projectId === null ? null : (state.projects.find((entry) => entry.id === thread.projectId)?.name ?? null),
  ) ?? lastPathSegment(thread.cwd);
  const menu = buildSessionMenu(thread, now);

  const describe =
    `${thread.title}, ${STATUS_LABEL[status]}, ${HARNESS_NAME[thread.harness]}` +
    `${unread ? ", unread" : ""}, ${timeLabel}`;

  const onAction = (entryId: string) => {
    if (entryId === "rename") onStartRename(thread);
    else if (entryId === "delete") onRequestDelete(thread);
    else runSessionMenuAction(thread, entryId);
  };

  return (
    <DropdownMenu>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            tabIndex={0}
            aria-label={describe}
            aria-current={selected ? "true" : undefined}
            data-session-id={thread.id}
            onClick={() => useSelection.getState().select(thread.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                useSelection.getState().select(thread.id);
              }
            }}
            style={{ paddingLeft: `${6 + depth * 12}px` }}
            className={cn(
              "group/session relative flex min-w-0 flex-col justify-center gap-0.5 rounded-md py-1.5 pr-2 text-left outline-none select-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
              selected ? "bg-row-active" : "hover:bg-row-hover",
            )}
          >
            <div className="flex min-w-0 items-center gap-1.5 ps-1">
              <StatusIndicator thread={thread} />
              <span className="flex min-w-0 items-center gap-1 text-[11px] text-subtle-foreground">
                <HarnessLogo harness={thread.harness} className="size-2.5" />
                <span className="min-w-0 truncate">{project}</span>
              </span>
              {childCount > 0 && (
                <button
                  type="button"
                  aria-label={childrenOpen ? `Hide sessions under ${thread.title}` : `Show sessions under ${thread.title}`}
                  aria-expanded={childrenOpen}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleChildren(thread.id);
                  }}
                  className="flex shrink-0 items-center gap-0.5 rounded-sm text-[11px] text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <ChevronRight
                    aria-hidden
                    className={cn("size-3 transition-transform", childrenOpen && "rotate-90")}
                  />
                  {childCount}
                </button>
              )}
              {worktree && (
                <span title={thread.worktree ?? undefined} className="flex min-w-0 items-center gap-1 truncate text-[11px] text-subtle-foreground">
                  <GitBranch aria-hidden className="size-2.5 shrink-0" />
                  <span className="truncate">{worktree}</span>
                </span>
              )}
            </div>

            <div className="flex min-w-0 items-center gap-1.5 ps-[22px]">
              {renaming ? (
                <TitleEditor
                  title={thread.title}
                  onCommit={(title) => {
                    renameSession(thread.id, title);
                    onEndRename();
                  }}
                  onCancel={onEndRename}
                />
              ) : (
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-[13px] leading-5",
                    selected || unread ? "font-medium text-foreground" : "text-foreground/80 group-hover/session:text-foreground",
                  )}
                >
                  {thread.title}
                </span>
              )}
              <span className="relative ml-auto flex h-4 shrink-0 items-center">
                <span className="text-[11px] tabular-nums text-subtle-foreground group-hover/session:opacity-0 group-focus-within/session:opacity-0">
                  {timeValue}
                </span>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={`Session actions for ${thread.title}`}
                    onClick={(event) => event.stopPropagation()}
                    className="absolute inset-y-0 right-0 flex items-center rounded-sm px-0.5 text-muted-foreground opacity-0 group-focus-within/session:opacity-100 group-hover/session:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <Ellipsis aria-hidden className="size-3" />
                  </button>
                </DropdownMenuTrigger>
              </span>
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52">
          <SessionMenuEntries entries={menu} onAction={onAction} primitives={contextMenuPrimitives} />
        </ContextMenuContent>
      </ContextMenu>
      <DropdownMenuContent className="w-52" align="end">
        <SessionMenuEntries entries={menu} onAction={onAction} primitives={dropdownMenuPrimitives} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
