import {
  AlarmClock,
  MessageSquareX,
  MessageSquareReply,
  ChevronRight,
  CircleAlert,
  Circle,
  CircleDotDashed,
  CircleQuestionMark,
  Clock,
  GitBranch,
  type LucideIcon,
} from "lucide-react";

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

import { harnessLabel } from "@/lib/harness";
import { cn } from "@/lib/utils";
import { useSelection } from "@/runtime/selection";
import type { HostAway } from "@/runtime/store";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";

import { renameSession, setClosed, setSnoozed } from "./sessionActions";
import {
  isSnoozed,
  relativeTime,
  sessionStatus,
  showsUnreadDot,
  snoozePresets,
  snoozeWakeLabel,
  wakeTimeLabel,
  type SessionStatus,
  type SessionThread,
} from "./sessionList.logic";
import { clockNow, useClock } from "./useClock";

export interface SessionRowProps {
  thread: SessionThread;
  depth: number;
  childCount: number;
  childrenOpen: boolean;
  renaming: boolean;
  projectName: string;
  /** The device to name under the title, or null when naming it would tell nothing. */
  hostName: string | null;
  isLocalHost: boolean;
  /** Its device is down, or up but out of this client's reach: the session is listed as last heard. */
  hostAway: HostAway | null;
  onToggleChildren: (id: string) => void;
  onEndRename: () => void;
  onSelect?: () => void;
}

const STATUS_LABEL: Record<SessionStatus, string> = {
  working: "working",
  needsYou: "needs you",
  failed: "failed",
  limited: "limited",
  idle: "idle",
  stopped: "stopped",
};

/** Said in the time's place, for the states where what happened matters more than when. */
const STATE_PHRASE: Partial<Record<SessionStatus, { text: string; className: string }>> = {
  needsYou: { text: "Needs you", className: "text-info" },
  failed: { text: "Failed", className: "text-destructive" },
  limited: { text: "At limit", className: "text-warning" },
};

/**
 * The one mark a row gets: a slowly turning dotted circle while it works, a filled question mark when it waits on you,
 * an alert or a clock for trouble, a green dot once it finished something you have not seen, and a faint dot otherwise.
 */
function statusMark(thread: SessionThread, unread: boolean): { icon: LucideIcon; className: string } {
  const status = sessionStatus(thread);
  switch (status) {
    case "working":
      // A full turn in three seconds: the default second-long spin reads as busy rather than at work.
      return { icon: CircleDotDashed, className: "animate-[spin_3s_linear_infinite] text-foreground" };
    case "needsYou":
      // The one coloured mark that asks for the user, so a waiting session stands out from a busy list.
      return { icon: CircleQuestionMark, className: "fill-info text-sidebar" };
    case "failed":
      return { icon: CircleAlert, className: "text-destructive" };
    case "limited":
      return { icon: Clock, className: "text-warning" };
    default:
      return { icon: Circle, className: unread ? "scale-50 fill-success text-success" : "scale-[0.35] fill-subtle-foreground text-subtle-foreground" };
  }
}

export function StatusIndicator({ thread, unread }: { thread: SessionThread; unread: boolean }) {
  const { icon: Icon, className } = statusMark(thread, unread);
  return <Icon aria-hidden className={cn("size-[14px] shrink-0", className)} />;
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
        "size-6 rounded-md text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-[15px]",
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
  hostAway,
  onToggleChildren,
  onEndRename,
  onSelect,
}: SessionRowProps) {
  const selected = useSelection((state) => state.threadId === thread.id);
  // On narrow screens the session list is its own page, so highlighting the last-opened session looks like a stuck tap.
  const showSelected = selected && onSelect === undefined;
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
  // What it is doing, asking or stuck on: the list answers that without opening the session.
  const resets = useClock((now) => thread.limitResetsAt === undefined ? null : `${thread.resumes ? "Carries on" : "Resets"} at ${wakeTimeLabel(thread.limitResetsAt, now)}`);
  const step = status === "limited" && resets !== null ? resets : status === "working" || status === "needsYou" ? (thread.currentStep ?? null) : status === "failed" || status === "limited" ? (thread.statusReason ?? null) : null;
  const worktree = thread.worktree === null ? null : lastPathSegment(thread.worktree);
  const project = projectName || lastPathSegment(thread.cwd);

  const describe =
    `${thread.title}, ${STATUS_LABEL[status]}, ${harnessLabel(thread.harness)}` +
    `${unread ? ", unread" : ""}, ${timeLabel}${step === null ? "" : `. ${step}`}`;

  // The row's menu is the list's right-click menu (`SessionList`), which finds the row by its `data-session-id`; the
  // row itself carries only its two triage actions.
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
      onAuxClick={(event) => {
        if (event.button !== 1 || thread.closedAt !== null) return;
        event.preventDefault();
        event.stopPropagation();
        setClosed(thread.id, true);
      }}
      onKeyDown={(event) => {
        // Keys pressed in what the row holds (the name being edited, the toggle) are theirs.
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          useSelection.getState().select(thread.id);
          onSelect?.();
        }
      }}
      style={{ paddingLeft: `${10 + depth * 14}px` }}
      className={cn(
        "group/session relative flex min-w-0 flex-col justify-center gap-1 rounded-lg py-2 pr-2.5 text-left outline-none select-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        showSelected ? "bg-row-active" : "[@media(hover:hover)]:hover:bg-row-hover",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 ps-1">
        <StatusIndicator thread={thread} unread={unread} />
        <span className="flex min-w-0 items-center gap-1 text-[12.5px] text-subtle-foreground">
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
            className="flex shrink-0 items-center gap-0.5 rounded-sm text-[12.5px] text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ChevronRight
              aria-hidden
              className={cn("size-[13px] transition-transform", childrenOpen && "rotate-90")}
            />
            {childCount}
          </button>
        )}
        {worktree && (
          <span title={thread.worktree ?? undefined} className="flex min-w-0 items-center gap-1 truncate text-[12.5px] text-subtle-foreground">
            <GitBranch aria-hidden className="size-[11px] shrink-0" />
            <span className="truncate">{worktree}</span>
          </span>
        )}
        {/* The top line ends in the time, so the title has a line to itself; under the pointer the two triage actions a
            row is most often given take its place. The box keeps the line's height, so the row does not grow. */}
        <span
          className={cn(
            "ml-auto shrink-0 text-[12.5px] tabular-nums text-subtle-foreground",
            onSelect === undefined &&
              "group-hover/session:hidden group-focus-within/session:hidden group-has-[[data-state=open]]/session:hidden",
          )}
        >
          {!snoozed && STATE_PHRASE[status] ? <span className={STATE_PHRASE[status].className}>{STATE_PHRASE[status].text}</span> : timeValue}
        </span>
        {onSelect === undefined && (
          <span
            className="ml-auto hidden h-4 shrink-0 items-center gap-0.5 group-hover/session:flex group-focus-within/session:flex has-[[data-state=open]]:flex"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <SnoozeButton thread={thread} snoozed={snoozed} />
            <RowAction
              label={thread.closedAt === null ? "Close" : "Reopen"}
              pressed={thread.closedAt !== null}
              onClick={() => setClosed(thread.id, thread.closedAt === null)}
            >
              {thread.closedAt === null ? <MessageSquareX aria-hidden /> : <MessageSquareReply aria-hidden />}
            </RowAction>
          </span>
        )}
      </div>

      {/* Under the title of the line above: the status mark (14px), its gap and its inset. */}
      <div className="flex min-w-0 items-center gap-1.5 ps-[calc(14px+var(--spacing)*2.5)]">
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
              "line-clamp-2 min-w-0 flex-1 text-[14px] leading-5 wrap-anywhere",
              showSelected || unread ? "font-medium text-foreground" : "text-foreground",
            )}
          >
            {thread.title}
          </span>
        )}
      </div>

      {step !== null && !renaming && (
        <div title={step} className="truncate ps-[calc(14px+var(--spacing)*2.5)] text-[13px] leading-4 text-muted-foreground">{step}</div>
      )}

      {/* The device the session runs on, under its title. */}
      {hostName && (
        <div
          title={hostName}
          className="flex min-w-0 items-center gap-1 ps-[calc(14px+var(--spacing)*2.5)] text-[12.5px] text-subtle-foreground"
        >
          <DeviceIcon name={hostName} isLocal={isLocalHost} className="size-[11px] shrink-0" />
          <span className="truncate">{hostName}</span>
          {hostAway !== null && (
            <span className="shrink-0 text-subtle-foreground/70">· {hostAway === "offline" ? "offline" : "not connected"}</span>
          )}
        </div>
      )}
    </div>
  );
});
