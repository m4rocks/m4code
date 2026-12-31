import {
  AlarmClock,
  MessageSquareX,
  MessageSquareReply,
  Pin,
  CircleAlert,
  CircleDashed,
  CircleQuestionMark,
  Clock,
  GitBranch,
  type LucideIcon,
} from "lucide-react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { HarnessLogo } from "@/components/HarnessLogo";
import { WORKING_MARK } from "@/components/workingMark";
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
import { isImeKey } from "@/lib/ime";
import { cn } from "@/lib/utils";
import { useSelection } from "@/runtime/selection";
import { useSessionChanges } from "@/runtime/sessionChanges";
import type { HostAway } from "@/runtime/store";
import { setClosed, setSnoozed } from "@/runtime/writes";
import { IconButton } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";

import { renameSession } from "./sessionActions";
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
  placeName,
} from "./sessionList.logic";
import { clockNow, useClock } from "./useClock";

export interface SessionRowProps {
  thread: SessionThread;
  /** The row's visible status, including a working subagent below it; defaults to the thread's own. */
  status?: SessionStatus;
  renaming: boolean;
  projectName: string;
  /** The device to name under the title, or null when naming it would tell nothing. */
  hostName: string | null;
  /** That device, for its icon. */
  hostId: string | null;
  /** Its device is down, or up but out of this client's reach: the session is listed as last heard. */
  hostAway: HostAway | null;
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

/** Said in the time's place, for the states where what is happening matters more than when. */
const STATE_PHRASE: Partial<Record<SessionStatus, { text: string; className: string }>> = {
  working: { text: "Working", className: "text-muted-foreground" },
  needsYou: { text: "Needs you", className: "font-medium text-info" },
  failed: { text: "Failed", className: "text-destructive" },
  limited: { text: "At limit", className: "text-warning" },
};

/**
 * The mark every session starts with, so a glance down the list finds the ones at work: a dotted circle while it works,
 * a question while it waits on you, an alert or a clock for trouble, and a faint dashed circle at rest. Only the open
 * session's moves (`motion`): several turning at the edge of the eye pull it off the conversation.
 */
const STATE_MARK: Record<SessionStatus, { icon: LucideIcon; className: string; motion?: string }> = {
  working: { ...WORKING_MARK, className: "text-foreground" },
  needsYou: { icon: CircleQuestionMark, className: "text-info", motion: "animate-pulse" },
  failed: { icon: CircleAlert, className: "text-destructive" },
  limited: { icon: Clock, className: "text-warning" },
  idle: { icon: CircleDashed, className: "text-subtle-foreground/50" },
  stopped: { icon: CircleDashed, className: "text-subtle-foreground/50" },
};

export function StatusIndicator({ thread, status, open }: { thread: SessionThread; status?: SessionStatus; open: boolean }) {
  const mark = STATE_MARK[status ?? sessionStatus(thread)];
  return <mark.icon aria-hidden className={cn("size-3.5 shrink-0", mark.className, open && mark.motion)} />;
}

/** One of a row's hover actions: a ghost icon button, small enough for the row's second line. */
function RowAction({
  pressed,
  className,
  ...props
}: ComponentProps<typeof IconButton> & { pressed?: boolean }) {
  return (
    <IconButton
      aria-pressed={pressed}
      className={cn(
        "size-6 rounded-md [&_svg:not([class*='size-'])]:size-4",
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
        // The Enter that takes a word from an input method is not the one that ends the title.
        if (isImeKey(event.nativeEvent)) return;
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
  status: givenStatus,
  renaming,
  projectName,
  hostName,
  hostId,
  hostAway,
  onEndRename,
  onSelect,
}: SessionRowProps) {
  const selected = useSelection((state) => state.threadId === thread.id);
  // On narrow screens the session list is its own page, so highlighting the last-opened session looks like a stuck tap.
  const phone = onSelect !== undefined;
  const showSelected = selected && !phone;
  const status = givenStatus ?? sessionStatus(thread);
  // The session on screen is being read as it changes.
  // Each reading of the clock is a primitive, so a tick that changes none of them does not render the row: one
  // reading for all of them, packed so a tick that changes none still compares equal and skips the row.
  const clock = useClock((now) => {
    const snoozedNow = isSnoozed(thread, now);
    const rel = relativeTime(thread.lastActivity, now);
    // A snoozed row counts down to its wake instead of up from its last activity; the clock icon says which.
    const value = snoozedNow ? snoozeWakeLabel(thread.snoozedUntil ?? now, now) : rel.value;
    // Why it stopped, for the pointer resting on the word that says it did.
    const resetsNow = thread.limitResetsAt === undefined ? "" : `${thread.resumes ? "Carries on" : "Resets"} at ${wakeTimeLabel(thread.limitResetsAt, now)}`;
    return [(!showSelected && showsUnreadDot(thread, now, status) ? "1" : "0"), snoozedNow ? "1" : "0", value, rel.label, resetsNow].join("\u0000");
  });
  const [unreadBit, snoozedBit, timeValue, elapsedLabel, resetsBit] = clock.split("\u0000");
  const unread = unreadBit === "1";
  const snoozed = snoozedBit === "1";
  const resets = resetsBit === "" ? null : resetsBit!;
  const timeLabel = snoozed ? `wakes in ${timeValue}` : elapsedLabel;
  const why = status === "limited" ? (resets ?? thread.statusReason) : status === "failed" ? thread.statusReason : null;
  const worktree = thread.worktree === null ? null : lastPathSegment(thread.worktree);
  const project = placeName(thread, projectName);
  const changing = useSessionChanges((state) => state.changing[thread.id]);

  const describe =
    `${thread.title}, ${STATUS_LABEL[status]}, ${harnessLabel(thread.harness)}` +
    `${thread.pinnedAt !== null ? ", pinned" : ""}${unread ? ", unread" : ""}, ${timeLabel}${why ? `. ${why}` : ""}`;

  // The row's menu is the list's right-click menu (`SessionList`), which finds the row by its `data-session-id`; the
  // row itself carries only its two triage actions.
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={describe}
      aria-current={selected ? "true" : undefined}
      aria-busy={changing !== undefined || undefined}
      data-session-id={thread.id}
      data-joined={showSelected ? "" : undefined}
      onClick={() => {
        useSelection.getState().select(thread.id, phone);
        onSelect?.();
      }}
      onAuxClick={(event) => {
        if (event.button !== 1 || thread.closedAt !== null) return;
        event.preventDefault();
        event.stopPropagation();
        setClosed(thread.id, true);
      }}
      onKeyDown={(event) => {
        // Keys pressed in what the row holds (the name being edited, its two actions) are theirs.
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          useSelection.getState().select(thread.id, phone);
          onSelect?.();
        }
      }}
      className={cn(
        "group/session relative flex min-w-0 flex-col justify-center gap-0.5 rounded-lg py-2 pr-2.5 pl-2.5 text-left outline-none select-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        // The open session is the sheet's colour and runs on through the list's edge into it.
        showSelected ? "-mr-2 rounded-r-none bg-background pr-[calc(var(--spacing)*4.5)]" : "[@media(hover:hover)]:hover:bg-row-hover",
      )}
    >
      {/* How it is doing and where it works, small, over the title, which starts under the project past the mark. */}
      <div className="flex h-4.5 min-w-0 items-center gap-1.5 text-xs text-subtle-foreground">
        <StatusIndicator thread={thread} status={status} open={showSelected} />
        <HarnessLogo harness={thread.harness} className="size-3" />
        <span className={cn("min-w-0 truncate", changing?.includes("project") && "skeleton")}>{project}</span>
        {worktree !== null && (
          <span title={thread.worktree ?? undefined} className="flex min-w-0 items-center gap-1">
            <GitBranch aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{worktree}</span>
          </span>
        )}
        {/* The line ends in the state; under the pointer the two triage actions a row is most often given take its place.
            The line keeps its height, so the row does not grow. */}
        <span
          title={why ?? undefined}
          className={cn(
            "ml-auto shrink-0",
            STATE_PHRASE[status]?.className,
            showSelected && status === "working" && "shimmer",
            !phone && "group-hover/session:hidden group-focus-within/session:hidden group-has-[[data-state=open]]/session:hidden",
          )}
        >
          {snoozed ? null : STATE_PHRASE[status]?.text}
        </span>
        {!phone && (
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

      <div className="flex min-w-0 items-center gap-1.5 ps-5">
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
          // What you have not read yet stands out by its weight alone.
          <span
            className={cn(
              "min-w-0 truncate leading-5 text-foreground",
              // As wide as the title it stands for, not as the line. A title still being written — a regeneration,
              // or the provisional one until the model's arrives — is a line about to be replaced, so both draw the
              // same skeleton rather than showing the provisional text.
              changing?.includes("title") || thread.titlePending === true ? "skeleton" : "flex-1",
              phone ? "text-base" : "text-sm",
              unread || status === "needsYou" ? "font-semibold" : showSelected && "font-medium",
            )}
          >
            {thread.title}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-subtle-foreground tabular-nums">
          {thread.pinnedAt !== null ? <Pin aria-hidden className="size-3 shrink-0" /> : null}
          <span>{timeValue}</span>
        </span>
      </div>

      {hostName !== null && (
        <div title={hostName} className="flex min-w-0 items-center gap-1 ps-5 text-xs leading-4.5 text-subtle-foreground">
          <DeviceIcon hostId={hostId} name={hostName} className="size-3 shrink-0" />
          <span className={cn("truncate", changing?.includes("device") && "skeleton")}>{hostName}</span>
          {hostAway !== null && (
            <span className="shrink-0 text-subtle-foreground/70">· {hostAway === "offline" || hostAway === "reconnecting" ? hostAway : "not connected"}</span>
          )}
        </div>
      )}
    </div>
  );
});
