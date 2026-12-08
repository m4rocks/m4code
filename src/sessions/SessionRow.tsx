import { ChevronRight, CircleAlert, Clock, Ellipsis, GitBranch, Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { useSelection } from "@/runtime/selection";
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
  /** The keyboard highlight, which is separate from the open session. */
  highlighted: boolean;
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

const HARNESS_MARK: Record<Harness, { letter: string; tone: string }> = {
  claude: { letter: "C", tone: "text-harness-claude" },
  codex: { letter: "X", tone: "text-harness-codex" },
  opencode: { letter: "O", tone: "text-muted-foreground" },
  antigravity: { letter: "A", tone: "text-harness-antigravity" },
};

function StatusIndicator({ thread }: { thread: SessionThread }) {
  switch (sessionStatus(thread)) {
    case "working":
      return <Loader2 aria-hidden className="size-3 shrink-0 animate-spin text-muted-foreground" />;
    case "needsYou":
      return <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />;
    case "failed":
      return <CircleAlert aria-hidden className="size-3 shrink-0 text-destructive" />;
    case "limited":
      return <Clock aria-hidden className="size-3 shrink-0 text-warning" />;
    case "idle":
      return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-subtle-foreground" />;
    case "closed":
      return (
        <span aria-hidden className="size-2 shrink-0 rounded-full border border-subtle-foreground/70" />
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
  highlighted,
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
  const mark = HARNESS_MARK[thread.harness];
  const worktree = thread.worktree === null ? null : lastPathSegment(thread.worktree);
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
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={cn(
              "group/session relative flex min-w-0 flex-col justify-center gap-0.5 rounded-md py-1 pr-1.5 text-left outline-none select-none",
              selected ? "bg-row-active text-foreground" : "text-foreground/90 hover:bg-row-hover",
              highlighted && "ring-1 ring-ring ring-inset",
            )}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <StatusIndicator thread={thread} />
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
                <span className="min-w-0 flex-1 truncate text-xs leading-4">{thread.title}</span>
              )}
              {unread && !renaming && (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-foreground" />
              )}
              <span className="relative ml-auto flex h-4 shrink-0 items-center">
                {snoozed && <Clock aria-hidden className="mr-0.5 size-2.5 text-muted-foreground" />}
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

            <div className="flex min-w-0 items-center gap-1.5 pl-[18px] text-[11px] text-subtle-foreground">
              {childCount > 0 && (
                <button
                  type="button"
                  aria-label={childrenOpen ? `Hide sessions under ${thread.title}` : `Show sessions under ${thread.title}`}
                  aria-expanded={childrenOpen}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleChildren(thread.id);
                  }}
                  className="flex items-center gap-0.5 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <ChevronRight
                    aria-hidden
                    className={cn("size-2.5 transition-transform", childrenOpen && "rotate-90")}
                  />
                  {childCount}
                </button>
              )}
              <span
                title={HARNESS_NAME[thread.harness]}
                className={cn(
                  "inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm border border-panel-border text-[8px] leading-none font-semibold",
                  mark.tone,
                )}
              >
                <span aria-hidden>{mark.letter}</span>
                <span className="sr-only">{HARNESS_NAME[thread.harness]}</span>
              </span>
              {worktree && (
                <span
                  title={thread.worktree ?? undefined}
                  className="flex min-w-0 items-center gap-0.5 truncate"
                >
                  <GitBranch aria-hidden className="size-2.5 shrink-0" />
                  <span className="truncate">{worktree}</span>
                </span>
              )}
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
