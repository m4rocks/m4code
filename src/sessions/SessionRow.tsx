import { AlarmClock, Check, ChevronRight, Clock, Ellipsis, GitBranch } from "lucide-react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { HarnessLogo } from "@/components/HarnessLogo";
import { lastPathSegment } from "@/lib/path";
import {
  cloneElement,
  memo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { useSelection } from "@/runtime/selection";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Spinner } from "@/ui/spinner";

import { renameSession, runSessionMenuAction, setSettled, setSnoozed } from "./sessionActions";
import { SessionMenuEntries, dropdownMenuPrimitives } from "./SessionMenu";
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
import { clockNow, useClock } from "./useNow";

export interface SessionRowProps {
  thread: SessionThread;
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
        <Check aria-hidden className="size-[13px] text-muted-foreground" />
      </span>
    );
  }
  switch (status) {
    case "working":
      return (
        <span className="grid size-[14px] shrink-0 place-items-center">
          <Spinner className="size-[12px] text-muted-foreground" />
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
          <Clock aria-hidden className="size-[12px] text-warning" />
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

/**
 * A row's dropdown, whose Radix root mounts the first time it is opened: a sidebar of a hundred and fifty rows should
 * not carry three hundred menu roots that nobody opened. Until then the trigger is the plain button, opening the menu
 * the way Radix's trigger would (a primary press, or Enter, Space or the down arrow).
 */
function LazyDropdown({ trigger, children }: { trigger: ReactElement<ComponentProps<"button">>; children: () => ReactNode }) {
  const [armed, setArmed] = useState(false);
  const [open, setOpen] = useState(false);
  if (!armed) {
    const arm = () => {
      setArmed(true);
      setOpen(true);
    };
    return cloneElement(trigger, {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0 || event.ctrlKey) return;
        event.preventDefault();
        arm();
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return;
        event.preventDefault();
        arm();
      },
    });
  }
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      {open ? children() : null}
    </DropdownMenu>
  );
}

/** Snooze from the row: the menu's wake times, or a wake-up now for a session already asleep. */
function SnoozeButton({ thread, snoozed }: { thread: SessionThread; snoozed: boolean }) {
  if (snoozed) {
    return (
      <RowAction label="Unsnooze" pressed onClick={() => setSnoozed(thread.id, null)}>
        <AlarmClock aria-hidden />
      </RowAction>
    );
  }
  return (
    <LazyDropdown
      trigger={
        <RowAction label="Snooze">
          <AlarmClock aria-hidden />
        </RowAction>
      }
    >
      {() => (
        <DropdownMenuContent align="end" className="w-48">
          {snoozePresets(clockNow()).map((preset) => (
            <DropdownMenuItem key={preset.id} className="text-xs" onSelect={() => setSnoozed(thread.id, preset.until)}>
              <span className="flex-1">{preset.label}</span>
              <span className="text-subtle-foreground tabular-nums">{preset.when}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      )}
    </LazyDropdown>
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
  const status = sessionStatus(thread);
  // The session on screen is being read as it changes.
  // Each reading of the clock is a primitive, so a tick that changes none of them does not render the row.
  const unread = useClock((now) => !selected && showsUnreadDot(thread, now));
  const snoozed = useClock((now) => isSnoozed(thread, now));
  // A snoozed row counts down to its wake instead of up from its last activity; the clock icon says which.
  const timeValue = useClock((now) =>
    isSnoozed(thread, now)
      ? snoozeWakeLabel(thread.snoozedUntil ?? now, now)
      : relativeTime(thread.lastActivity, now).value,
  );
  const elapsedLabel = useClock((now) => relativeTime(thread.lastActivity, now).label);
  const timeLabel = snoozed ? `wakes in ${timeValue}` : elapsedLabel;
  const worktree = thread.worktree === null ? null : lastPathSegment(thread.worktree);
  const project = projectName || lastPathSegment(thread.cwd);

  const describe =
    `${thread.title}, ${STATUS_LABEL[status]}, ${HARNESS_NAME[thread.harness]}` +
    `${unread ? ", unread" : ""}, ${timeLabel}`;

  const onAction = (entryId: string) => {
    if (entryId === "rename") onStartRename(thread);
    else if (entryId === "delete") onRequestDelete(thread);
    else runSessionMenuAction(thread, entryId);
  };

  // The right-click menu is the list's (`SessionList`), which finds the row by its `data-session-id`.
  return (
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
        <span className="flex min-w-0 items-center gap-1 text-[12px] text-subtle-foreground">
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
            className="flex shrink-0 items-center gap-0.5 rounded-sm text-[12px] text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ChevronRight
              aria-hidden
              className={cn("size-[13px] transition-transform", childrenOpen && "rotate-90")}
            />
            {childCount}
          </button>
        )}
        {worktree && (
          <span title={thread.worktree ?? undefined} className="flex min-w-0 items-center gap-1 truncate text-[12px] text-subtle-foreground">
            <GitBranch aria-hidden className="size-[11px] shrink-0" />
            <span className="truncate">{worktree}</span>
          </span>
        )}
        {hostName && (
          <span title={hostName} className="flex min-w-0 items-center gap-1 truncate text-[12px] text-subtle-foreground">
            <DeviceIcon name={hostName} isLocal={isLocalHost} className="size-[11px] shrink-0" />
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
              "min-w-0 flex-1 truncate text-[14px] leading-5",
              selected || unread ? "font-medium text-foreground" : "text-foreground",
            )}
          >
            {thread.title}
          </span>
        )}
        <span className="ml-auto flex h-4 shrink-0 items-center">
          <span className="text-[12px] tabular-nums text-subtle-foreground group-hover/session:hidden group-focus-within/session:hidden group-has-[[data-state=open]]/session:hidden">
            {timeValue}
          </span>
          {/* Under the pointer the time gives way to the two triage actions a row is most often given, then the
              full menu. */}
          <span
            className="hidden items-center gap-0.5 group-hover/session:flex group-focus-within/session:flex has-[[data-state=open]]:flex"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <SnoozeButton thread={thread} snoozed={snoozed} />
            <RowAction
              label={thread.settledAt === null ? "Mark done" : "Mark not done"}
              pressed={thread.settledAt !== null}
              onClick={() => setSettled(thread.id, thread.settledAt === null)}
            >
              <Check aria-hidden />
            </RowAction>
            <LazyDropdown
              trigger={
                <RowAction label={`Session actions for ${thread.title}`}>
                  <Ellipsis aria-hidden />
                </RowAction>
              }
            >
              {() => (
                <DropdownMenuContent className="w-52" align="end">
                  <SessionMenuEntries
                    entries={buildSessionMenu(thread, clockNow())}
                    onAction={onAction}
                    primitives={dropdownMenuPrimitives}
                  />
                </DropdownMenuContent>
              )}
            </LazyDropdown>
          </span>
        </span>
      </div>
    </div>
  );
});
