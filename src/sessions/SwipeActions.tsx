import { AlarmClock, AlarmClockOff, MessageSquareX, MessageSquareReply } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";

import { runSessionMenuAction } from "./sessionActions";
import { isClosed, isSnoozed, snoozePresets, type SessionThread } from "./sessionList.logic";
import { snoozeEntryId } from "./sessionMenu.logic";
import { clockNow } from "./useClock";
import { START_PX, swipeRows, TRACKPAD_COMMIT_PX } from "./useTrackpadSwipe";

/** How far a row travels under a finger before letting go runs its action. */
const COMMIT_PX = 88;

/** Swipe left to close the session (or not), swipe right to snooze it for an hour (or wake it). */
function actionsFor(thread: SessionThread) {
  const now = clockNow();
  const snoozed = isSnoozed(thread, now);
  const firstPreset = snoozePresets(now)[0];
  return {
    right: snoozed
      ? { id: "unsnooze", label: "Unsnooze", icon: AlarmClockOff, tone: "bg-muted text-foreground" }
      : {
          id: firstPreset ? snoozeEntryId(firstPreset) : "unsnooze",
          label: firstPreset ? firstPreset.label : "Snooze",
          icon: AlarmClock,
          tone: "bg-info text-info-foreground",
        },
    left: isClosed(thread)
      ? { id: "reopen", label: "Reopen", icon: MessageSquareReply, tone: "bg-muted text-foreground" }
      : { id: "close", label: "Close", icon: MessageSquareX, tone: "bg-warning text-warning-foreground" },
  };
}

/**
 * A session row that a finger can swipe sideways, as a mail list's rows swipe. Vertical moves stay the list's scroll
 * (`touch-action: pan-y`), a quick tap still opens the session, and a hold still drags or opens the menu: a sideways
 * move past a few pixels claims the gesture, and the click that would follow it is swallowed. A Mac's trackpad swipes
 * it too, further, through the list (`useTrackpadSwipe`).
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
  /** The commit point of the swipe under way: a trackpad's is further than a finger's. */
  const [commit, setCommit] = useState(COMMIT_PX);
  const armed = Math.abs(dx) >= commit;

  const reset = () => {
    press.current = null;
    setSettling(true);
    setDx(0);
  };
  /** Past the commit point the row follows the finger at a third of the pace, as a native list resists. */
  const follow = (move: number, limit: number) => {
    setCommit(limit);
    setDx(Math.abs(move) <= limit ? move : Math.sign(move) * (limit + (Math.abs(move) - limit) / 3));
  };

  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    // Picked up on the way, it only goes back.
    swipeRows.set(element, disabled ? { move: reset, end: reset } : {
      move: (move) => {
        setSettling(false);
        follow(move, TRACKPAD_COMMIT_PX);
      },
      end: (move) => {
        if (Math.abs(move) >= TRACKPAD_COMMIT_PX) runSessionMenuAction(thread, (move > 0 ? right : left).id);
        reset();
      },
    });
    return () => void swipeRows.delete(element);
  });

  return (
    // The open session's row runs on into the sheet (`SessionRow`); clipped here, it is this box that reaches for it.
    <div ref={box} data-swipe-row="" className="relative overflow-hidden rounded-lg has-[[data-joined]]:-mr-2 has-[[data-joined]]:rounded-r-none [&_[data-joined]]:mr-0">
      {dx !== 0 ? (
        <div
          aria-hidden
          data-swipe-backdrop=""
          className={cn(
            "absolute inset-0 flex items-center px-4 text-2sm font-medium transition-opacity",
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
          follow(moveX, COMMIT_PX);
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
