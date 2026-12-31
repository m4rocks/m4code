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

function clearSwipeX(content: HTMLElement | null): void {
  if (content !== null) delete content.dataset.swipeX;
}

function rememberSwipeX(content: HTMLElement | null, x: number): void {
  if (content !== null && x !== 0) content.dataset.swipeX = String(x);
}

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
  const [side, setSide] = useState<"none" | "left" | "right">("none");
  const [armed, setArmed] = useState(false);
  const [settling, setSettling] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; y: number; id: number; swiping: boolean } | null>(null);
  const swallowClick = useRef(false);
  const xRef = useRef(0);
  const sideRef = useRef<"none" | "left" | "right">("none");
  const armedRef = useRef(false);
  const settlingRef = useRef(false);
  const { left, right } = actionsFor(thread);
  const shown = side === "right" ? right : left;

  const setSettlingState = (next: boolean) => {
    if (settlingRef.current === next) return;
    settlingRef.current = next;
    setSettling(next);
  };

  const reset = () => {
    press.current = null;
    const active = xRef.current !== 0 || sideRef.current !== "none";
    xRef.current = 0;
    if (sideRef.current !== "none") {
      sideRef.current = "none";
      setSide("none");
    }
    if (armedRef.current) {
      armedRef.current = false;
      setArmed(false);
    }
    if (active) setSettlingState(true);
    const content = contentRef.current;
    if (content !== null) {
      if (active) content.style.transition = "transform 200ms ease-out";
      if (content.style.transform !== "") content.style.transform = "";
      if (content.style.willChange !== "") content.style.willChange = "";
    }
  };
  /** Past the commit point the row follows the finger at a third of the pace, as a native list resists. */
  const follow = (move: number, limit: number) => {
    const x = Math.abs(move) <= limit ? move : Math.sign(move) * (limit + (Math.abs(move) - limit) / 3);
    xRef.current = x;
    const content = contentRef.current;
    if (content !== null) {
      if (x === 0) {
        content.style.transform = "";
        content.style.willChange = "";
      } else {
        content.style.transform = `translateX(${x}px)`;
        content.style.willChange = "transform";
      }
    }
    const nextSide = x > 0 ? "right" : x < 0 ? "left" : "none";
    if (sideRef.current !== nextSide) {
      sideRef.current = nextSide;
      setSide(nextSide);
    }
    const nextArmed = Math.abs(x) >= limit;
    if (armedRef.current !== nextArmed) {
      armedRef.current = nextArmed;
      setArmed(nextArmed);
    }
  };

  const threadRef = useRef(thread);
  const actionsRef = useRef({ left, right });
  const resetRef = useRef(reset);
  const followRef = useRef(follow);
  useLayoutEffect(() => {
    threadRef.current = thread;
    actionsRef.current = { left, right };
    resetRef.current = reset;
    followRef.current = follow;
  });

  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    // Picked up on the way, it only goes back.
    swipeRows.set(element, disabled ? { move: () => resetRef.current(), end: () => resetRef.current() } : {
      move: (move) => {
        clearSwipeX(contentRef.current);
        if (settlingRef.current) {
          settlingRef.current = false;
          setSettling(false);
        }
        const content = contentRef.current;
        if (content !== null && content.style.transition !== "") content.style.transition = "";
        followRef.current(move, TRACKPAD_COMMIT_PX);
      },
      end: (move) => {
        if (Math.abs(move) >= TRACKPAD_COMMIT_PX) {
          rememberSwipeX(contentRef.current, xRef.current);
          const actions = actionsRef.current;
          runSessionMenuAction(threadRef.current, (move > 0 ? actions.right : actions.left).id);
        }
        resetRef.current();
      },
    });
    return () => void swipeRows.delete(element);
  }, [disabled]);

  return (
    // The open session's row runs on into the sheet (`SessionRow`); clipped here, it is this box that reaches for it.
    <div ref={box} data-swipe-row="" className="relative overflow-hidden rounded-lg has-[[data-joined]]:-mr-2 has-[[data-joined]]:rounded-r-none [&_[data-joined]]:mr-0">
      {side !== "none" ? (
        <div
          aria-hidden
          data-swipe-backdrop=""
          className={cn(
            "absolute inset-0 flex items-center px-4 text-2sm font-medium transition-opacity",
            side === "right" ? "justify-start" : "justify-end",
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
        ref={contentRef}
        data-swipe-content=""
        className={cn("relative bg-sidebar [touch-action:pan-y]", settling && "transition-transform duration-200 ease-out")}
        onTransitionEnd={(event) => {
          if (event.target !== event.currentTarget || event.propertyName !== "transform") return;
          const content = contentRef.current;
          if (content !== null && xRef.current === 0) {
            content.style.transition = "";
            content.style.transform = "";
            content.style.willChange = "";
          }
          setSettlingState(false);
        }}
        onPointerDown={(event) => {
          clearSwipeX(contentRef.current);
          if (event.pointerType === "mouse") return;
          // A swipe that ended without a click leaves nothing to swallow for this press.
          swallowClick.current = false;
          press.current = { x: event.clientX, y: event.clientY, id: event.pointerId, swiping: false };
          setSettlingState(false);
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
            const content = contentRef.current;
            if (content !== null && content.style.transition !== "") content.style.transition = "";
            event.currentTarget.setPointerCapture(event.pointerId);
          }
          follow(moveX, COMMIT_PX);
        }}
        onPointerUp={(event) => {
          const start = press.current;
          if (start === null || start.id !== event.pointerId) return;
          if (disabled) {
            reset();
            return;
          }
          if (start.swiping) {
            swallowClick.current = true;
            if (armedRef.current) {
              rememberSwipeX(contentRef.current, xRef.current);
              const actions = actionsRef.current;
              runSessionMenuAction(threadRef.current, (sideRef.current === "right" ? actions.right : actions.left).id);
            }
            reset();
          } else if (xRef.current !== 0 || sideRef.current !== "none") {
            reset();
          } else {
            press.current = null;
          }
        }}
        onPointerCancel={(event) => {
          if (press.current?.id === event.pointerId) reset();
        }}
        onLostPointerCapture={(event) => {
          if (event.target !== event.currentTarget) return;
          if (press.current?.id === event.pointerId) reset();
        }}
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
