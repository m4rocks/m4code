import { AlarmClock, AlarmClockOff, MessageSquareX, MessageSquareReply } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";

import { runSessionMenuAction } from "./sessionActions";
import { isClosed, isSnoozed, snoozePresets, type SessionThread } from "./sessionList.logic";
import { snoozeEntryId } from "./sessionMenu.logic";
import { clockNow } from "./useClock";

/** How far a row travels before letting go runs its action. */
const COMMIT_PX = 88;
/** Movement that counts as a swipe rather than a tap or a scroll. */
const START_PX = 10;

/** Swipe right to close the session (or not), swipe left to snooze it for an hour (or wake it). */
function actionsFor(thread: SessionThread) {
  const now = clockNow();
  const snoozed = isSnoozed(thread, now);
  const firstPreset = snoozePresets(now)[0];
  return {
    right: isClosed(thread)
      ? { id: "reopen", label: "Reopen", icon: MessageSquareReply, tone: "bg-muted text-foreground" }
      : { id: "close", label: "Close", icon: MessageSquareX, tone: "bg-warning text-warning-foreground" },
    left: snoozed
      ? { id: "unsnooze", label: "Unsnooze", icon: AlarmClockOff, tone: "bg-muted text-foreground" }
      : {
          id: firstPreset ? snoozeEntryId(firstPreset) : "unsnooze",
          label: firstPreset ? firstPreset.label : "Snooze",
          icon: AlarmClock,
          tone: "bg-info text-info-foreground",
        },
  };
}

/**
 * A session row that a finger can swipe sideways, as a mail list's rows swipe. Vertical moves stay the list's scroll
 * (`touch-action: pan-y`), a quick tap still opens the session, and a hold still drags or opens the menu: a sideways
 * move past a few pixels claims the gesture, and the click that would follow it is swallowed.
 */
export function SwipeActions({
  thread,
  disabled,
  children,
}: {
  thread: SessionThread;
  /** While the row is being dragged to a new place. */
  disabled: boolean;
  children: ReactNode;
}) {
  const [dx, setDx] = useState(0);
  const [settling, setSettling] = useState(false);
  const press = useRef<{ x: number; y: number; id: number; swiping: boolean } | null>(null);
  const swallowClick = useRef(false);
  const { left, right } = actionsFor(thread);
  const shown = dx > 0 ? right : left;
  const armed = Math.abs(dx) >= COMMIT_PX;

  const reset = () => {
    press.current = null;
    setSettling(true);
    setDx(0);
  };

  return (
    // The open session's row runs on into the sheet (`SessionRow`); clipped here, it is this box that reaches for it.
    <div className="relative overflow-hidden rounded-lg has-[[data-joined]]:-mr-2 has-[[data-joined]]:rounded-r-none [&_[data-joined]]:mr-0">
      {dx !== 0 ? (
        <div
          aria-hidden
          data-swipe-backdrop=""
          className={cn(
            "absolute inset-0 flex items-center px-4 text-[13px] font-medium transition-opacity",
            dx > 0 ? "justify-start" : "justify-end",
            shown.tone,
            armed ? "opacity-100" : "opacity-60",
          )}
        >
          <span className="flex items-center gap-1.5">
            <shown.icon className="size-4" />
            {shown.label}
          </span>
        </div>
      ) : null}
      <div
        data-swipe-content=""
        className={cn("relative bg-sidebar [touch-action:pan-y]", settling && "transition-transform duration-200 ease-out")}
        style={dx !== 0 ? { transform: `translateX(${dx}px)` } : undefined}
        onTransitionEnd={() => setSettling(false)}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse") return;
          // A swipe that ended without a click leaves nothing to swallow for this press.
          swallowClick.current = false;
          press.current = { x: event.clientX, y: event.clientY, id: event.pointerId, swiping: false };
          setSettling(false);
        }}
        onPointerMove={(event) => {
          const start = press.current;
          if (start === null || start.id !== event.pointerId) return;
          if (disabled) {
            if (start.swiping) reset();
            return;
          }
          const moveX = event.clientX - start.x;
          const moveY = event.clientY - start.y;
          if (!start.swiping) {
            if (Math.abs(moveX) < START_PX || Math.abs(moveX) < Math.abs(moveY) * 1.5) return;
            start.swiping = true;
            event.currentTarget.setPointerCapture(event.pointerId);
          }
          // Past the commit point the row follows the finger at a third of the pace, as a native list resists.
          const reach = Math.abs(moveX) <= COMMIT_PX ? moveX : Math.sign(moveX) * (COMMIT_PX + (Math.abs(moveX) - COMMIT_PX) / 3);
          setDx(reach);
        }}
        onPointerUp={() => {
          const start = press.current;
          if (start?.swiping) {
            swallowClick.current = true;
            if (armed) runSessionMenuAction(thread, shown.id);
          }
          reset();
        }}
        onPointerCancel={reset}
        onClickCapture={(event) => {
          if (!swallowClick.current) return;
          swallowClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
    </div>
  );
}
