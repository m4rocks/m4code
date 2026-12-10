import { AlarmClock, Check, ChevronRight, Clock, Ellipsis, GitBranch } from "lucide-react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { HarnessLogo } from "@/components/HarnessLogo";
import { lastPathSegment } from "@/lib/path";
import { memo, useRef, useState, type ComponentProps } from "react";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { useSelection } from "@/runtime/selection";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/ui/context-menu";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Spinner } from "@/ui/spinner";

import { renameSession, runSessionMenuAction, setSettled, setSnoozed } from "./sessionActions";
import { SessionMenuEntries, contextMenuPrimitives, dropdownMenuPrimitives } from "./SessionMenu";
import { buildSessionMenu } from "./sessionMenu.logic";
import {
  isSnoozed,
  relativeTime,
  sessionStatus,
  showsUnreadDot,
  snoozePresets,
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
  projectName: string;
  hostName: string | null;
  isLocalHost: boolean;
  onToggleChildren: (id: string) => void;
  onStartRename: (thread: SessionThread) => void;
  onEndRename: () => void;
  onRequestDelete: (thread: SessionThread) => void;
  onSelect?: () => void;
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
          <Spinner className="size-[11px] text-muted-foreground" />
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

/** One of a row's hover actions: a ghost icon button, small enough for the row's second line. */
function RowAction({
  label,
  pressed,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string; pressed?: boolean }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      className={cn(
        "size-5 rounded-sm text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-3",
        pressed && "text-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** Snooze from the row: the menu's wake times, or a wake-up now for a session already asleep. */
function SnoozeButton({ thread, now }: { thread: SessionThread; now: number }) {
  const [open, setOpen] = useState(false);
  if (isSnoozed(thread, now)) {
    return (
      <RowAction label="Unsnooze" pressed onClick={() => setSnoozed(thread.id, null)}>
        <AlarmClock aria-hidden />
      </RowAction>
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <RowAction label="Snooze">
          <AlarmClock aria-hidden />
        </RowAction>
      </DropdownMenuTrigger>
      {open ? (
        <DropdownMenuContent align="end" className="w-48">
          {snoozePresets(now).map((preset) => (
            <DropdownMenuItem key={preset.id} className="text-xs" onSelect={() => setSnoozed(thread.id, preset.until)}>
              <span className="flex-1">{preset.label}</span>
              <span className="text-subtle-foreground tabular-nums">{preset.when}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      ) : null}
    </DropdownMenu>
  );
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

export const SessionRow = memo(function SessionRow({
  thread,
  now,
  depth,
  childCount,
  childrenOpen,
  renaming,
  projectName,
  hostName,
  isLocalHost,
  onToggleChildren,
  onStartRename,
  onEndRename,
  onRequestDelete,
  onSelect,
}: SessionRowProps) {
  const selected = useSelection((state) => state.threadId === thread.id);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const status = sessionStatus(thread);
  // The session on screen is being read as it changes.
  const unread = !selected && showsUnreadDot(thread, now);
  const snoozed = isSnoozed(thread, now);
  const elapsed = relativeTime(thread.lastActivity, now);
  // A snoozed row counts down to its wake instead of up from its last activity; the clock icon says which.
  const timeValue = snoozed ? snoozeWakeLabel(thread.snoozedUntil ?? now, now) : elapsed.value;
  const timeLabel = snoozed ? `wakes in ${timeValue}` : elapsed.label;
  const worktree = thread.worktree === null ? null : lastPathSegment(thread.worktree);
  const project = projectName || lastPathSegment(thread.cwd);
  // Build menu entries lazily only while one of this row's menus is actually open.
  const menu = dropdownOpen || contextOpen ? buildSessionMenu(thread, now) : null;

  const describe =
    `${thread.title}, ${STATUS_LABEL[status]}, ${HARNESS_NAME[thread.harness]}` +
    `${unread ? ", unread" : ""}, ${timeLabel}`;

  const onAction = (entryId: string) => {
    if (entryId === "rename") onStartRename(thread);
    else if (entryId === "delete") onRequestDelete(thread);
    else runSessionMenuAction(thread, entryId);
  };

  return (
    <DropdownMenu open={dropdownOpen} onOpenChange={setDropdownOpen}>
      <ContextMenu onOpenChange={setContextOpen}>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            tabIndex={0}
            aria-label={describe}
            aria-current={selected ? "true" : undefined}
            data-session-id={thread.id}
            onClick={() => {
              useSelection.getState().select(thread.id);
              onSelect?.();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                useSelection.getState().select(thread.id);
                onSelect?.();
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
              {hostName && (
                <span title={hostName} className="flex min-w-0 items-center gap-1 truncate text-[11px] text-subtle-foreground">
                  <DeviceIcon name={hostName} isLocal={isLocalHost} className="size-2.5 shrink-0" />
                  <span className="truncate">{hostName}</span>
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
                    selected || unread ? "font-medium text-foreground" : "text-foreground",
                  )}
                >
                  {thread.title}
                </span>
              )}
              <span className="ml-auto flex h-4 shrink-0 items-center">
                <span className="text-[11px] tabular-nums text-subtle-foreground group-hover/session:hidden group-focus-within/session:hidden group-has-[[data-state=open]]/session:hidden">
                  {timeValue}
                </span>
                {/* Under the pointer the time gives way to the two triage actions a row is most often given, then the
                    full menu. */}
                <span
                  className="hidden items-center gap-0.5 group-hover/session:flex group-focus-within/session:flex has-[[data-state=open]]:flex"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  <SnoozeButton thread={thread} now={now} />
                  <RowAction
                    label={thread.settledAt === null ? "Mark done" : "Mark not done"}
                    pressed={thread.settledAt !== null}
                    onClick={() => setSettled(thread.id, thread.settledAt === null)}
                  >
                    <Check aria-hidden />
                  </RowAction>
                  <DropdownMenuTrigger asChild>
                    <RowAction label={`Session actions for ${thread.title}`}>
                      <Ellipsis aria-hidden />
                    </RowAction>
                  </DropdownMenuTrigger>
                </span>
              </span>
            </div>
          </div>
        </ContextMenuTrigger>
        {contextOpen && menu !== null ? (
          <ContextMenuContent className="w-52">
            <SessionMenuEntries entries={menu} onAction={onAction} primitives={contextMenuPrimitives} />
          </ContextMenuContent>
        ) : null}
      </ContextMenu>
      {dropdownOpen && menu !== null ? (
        <DropdownMenuContent className="w-52" align="end">
          <SessionMenuEntries entries={menu} onAction={onAction} primitives={dropdownMenuPrimitives} />
        </DropdownMenuContent>
      ) : null}
    </DropdownMenu>
  );
});
