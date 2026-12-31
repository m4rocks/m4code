import { useEffect, type RefObject } from "react";

import { isMac } from "@/shell/commands/keybindings";

/** How far two fingers on a trackpad take a row before it runs its action: they travel further than one on glass. */
export const TRACKPAD_COMMIT_PX = 160;
/** Movement that counts as a swipe rather than a tap or a scroll. */
export const START_PX = 10;

/** No turn of the wheel for this long means the fingers rest or have left. */
const QUIET_MS = 140;
/** Inertia slows over a longer time than fingers that are turning back. */
const COAST_MS = 200;

/** What a row does with a swipe over it: `move` follows the fingers, `end` lets go at that distance. */
export interface SwipeRow {
  move: (dx: number) => void;
  end: (dx: number) => void;
}

/** The rows that swipe, by their `data-swipe-row` element, for as long as they are on the page. */
export const swipeRows = new WeakMap<Element, SwipeRow>();

interface Gesture {
  /** Undecided until it has moved `START_PX`; spent once its row was let go. */
  phase: "undecided" | "swiping" | "spent" | "scrolling";
  /** The row's element rather than what it does, which changes as it renders. */
  row: Element | null;
  dx: number;
  dy: number;
  last: number;
  /** The latest sideways steps, as one can hold two of the trackpad's and the next only one. */
  steps: number[];
  peak: number;
  peakAt: number;
}

/**
 * Two fingers sideways on a Mac's trackpad swipe the row under the pointer, as a finger does on a touch screen. The
 * page only hears wheel turns, which go on by inertia after the fingers left and never say that they did: the row is
 * let go once the turns stop, or once a row past the commit point is only coasting. The list listens rather than each
 * row, so the inertia left over from closing one row does not swipe the row that slides into its place.
 */
export function useTrackpadSwipe(list: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = list.current;
    if (element === null || !isMac()) return;
    let gesture: Gesture | null = null;
    let quiet: number | undefined;

    const finish = () => {
      if (gesture?.phase === "swiping") swipeRows.get(gesture.row!)?.end(gesture.dx);
      gesture = null;
    };

    const onWheel = (event: WheelEvent) => {
      // A pinch, and a mouse wheel turned sideways by Shift, are not swipes.
      if (event.ctrlKey || event.shiftKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return;
      const step = Math.abs(event.deltaX);
      const now = event.timeStamp;
      // Clearly going up or down, and not already swiping sideways: scrolling, settled without asking which row is
      // under the pointer. Each turn keeps the quiet timer alive, so a continuous scroll does not unlock mid-scroll.
      if (Math.abs(event.deltaY) > step && Math.abs(event.deltaY) >= START_PX && gesture?.phase !== "swiping" && Math.abs(gesture?.dx ?? 0) < START_PX) {
        if (gesture === null) {
          gesture = { phase: "scrolling", row: null, dx: 0, dy: 0, last: 0, steps: [], peak: 0, peakAt: now };
        } else if (gesture.phase === "undecided") {
          gesture.phase = "scrolling";
        }
        window.clearTimeout(quiet);
        quiet = window.setTimeout(finish, QUIET_MS);
        return;
      }
      window.clearTimeout(quiet);
      quiet = window.setTimeout(finish, QUIET_MS);
      // Inertia only slows, so a turn that speeds up or changes direction is the fingers back for another swipe.
      if (gesture?.phase === "spent" && (step > Math.max(...gesture.steps) * 1.5 + 4 || Math.abs(event.deltaY) > step)) gesture = null;
      gesture ??= { phase: "undecided", row: null, dx: 0, dy: 0, last: 0, steps: [], peak: 0, peakAt: now };
      const under = (event.target as Element).closest("[data-swipe-row]");
      const row = under !== null && swipeRows.has(under) ? under : null;
      const turned = gesture.last * event.deltaX < 0;
      gesture.dx -= event.deltaX;
      gesture.dy += event.deltaY;
      if (event.deltaX !== 0) gesture.last = event.deltaX;
      gesture.steps.push(step);
      if (gesture.steps.length > 3) gesture.steps.shift();
      if (turned || step >= gesture.peak) {
        gesture.peak = step;
        gesture.peakAt = now;
      }

      if (gesture.phase === "undecided") {
        const x = Math.abs(gesture.dx);
        const y = Math.abs(gesture.dy);
        if (x >= START_PX && x >= y * 1.5) {
          gesture.row = row;
          // Beside the rows it is somebody else's: a long title being edited scrolls sideways too.
          gesture.phase = row === null ? "scrolling" : "swiping";
        } else if (Math.max(x, y) >= START_PX) gesture.phase = "scrolling";
        else if (x > y && row !== null) event.preventDefault();
      }
      if (gesture.phase === "undecided" || gesture.phase === "scrolling") return;
      // The list does not also scroll, nor a browser go back a page.
      event.preventDefault();
      if (gesture.phase !== "swiping") return;
      const swiped = swipeRows.get(gesture.row!);
      // The pointer went on to another row, or this one left: neither was swiped the whole way.
      if (row !== gesture.row || swiped === undefined) {
        gesture.phase = "spent";
        swiped?.end(0);
        return;
      }
      const coasting = now - gesture.peakAt > COAST_MS && Math.max(...gesture.steps) < gesture.peak / 2;
      if (coasting && Math.abs(gesture.dx) >= TRACKPAD_COMMIT_PX) {
        gesture.phase = "spent";
        swiped.end(gesture.dx);
      } else swiped.move(gesture.dx);
    };

    // React's own wheel listener is passive, and could not hold the scroll back.
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.clearTimeout(quiet);
      element.removeEventListener("wheel", onWheel);
    };
  }, [list]);
}
