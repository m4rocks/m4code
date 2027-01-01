import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { RAIL_WIDTH } from "./layout";

/** How long a pane takes to open, close or change width when the app moves it; a drag follows the pointer instead. */
const PANE_MOTION: KeyframeAnimationOptions = { duration: 220, easing: "cubic-bezier(0.32, 0.72, 0, 1)" };

const PANELS = ["left", "center", "right", "main", "split", "content", "terminal"] as const;
const COLUMNS: readonly string[] = ["left", "center", "right"] satisfies PanelId[];
type PanelId = (typeof PANELS)[number];
/** Panes that open and close. Their content keeps one size while they move, so it slides instead of wrapping anew. */
const SLIDING: ReadonlyArray<readonly [PanelId, "width" | "height"]> = [
  ["left", "width"],
  ["right", "width"],
  ["split", "width"],
  ["terminal", "height"],
];

interface PaneSizes {
  grow: Partial<Record<PanelId, number>>;
  pixels: Partial<Record<PanelId, number>>;
  /** The size each sliding pane's content is drawn at, which stays full while its panel is partly closed. */
  content: Partial<Record<PanelId, number>>;
  /** How much of the rail shows beside the sheet. */
  rail: number;
}

const panel = (root: HTMLElement, id: PanelId) => root.querySelector<HTMLElement>(`#${id}`);
const contentOf = (root: HTMLElement, id: PanelId) =>
  panel(root, id)?.querySelector<HTMLElement>("[data-pane-content]") ?? null;
const railOf = (root: HTMLElement) => root.querySelector<HTMLElement>("[data-pane-rail]");

/** When a motion that was never drawn gives up; the panes are at their final sizes by then. */
const UNDRAWN_MS = 1000;

/** What the panes measure right now, midway through a motion too. */
function measure(root: HTMLElement): PaneSizes {
  const sizes: PaneSizes = { grow: {}, pixels: {}, content: {}, rail: 0 };
  for (const id of PANELS) {
    const element = panel(root, id);
    if (element === null) continue;
    sizes.grow[id] = Number.parseFloat(getComputedStyle(element).flexGrow) || 0;
    const box = element.getBoundingClientRect();
    sizes.pixels[id] = id === "terminal" || id === "content" ? box.height : box.width;
  }
  for (const [id, side] of SLIDING) sizes.content[id] = contentOf(root, id)?.getBoundingClientRect()[side] ?? 0;
  return sizes;
}

/**
 * The list takes its place back at once when the rail goes, so it starts as wide as the two were together and the
 * sheet's edge stays where it was. The other way needs none of this: the list closes as the rail slides over it.
 */
function withoutRail(from: PaneSizes): PaneSizes {
  const { left = 0, center = 0, right = 0 } = from.grow;
  const pixels = from.pixels.left ?? 0;
  const columns = pixels + (from.pixels.center ?? 0) + (from.pixels.right ?? 0);
  const share = columns > 0 ? (from.rail / columns) * (left + center + right) : 0;
  return {
    ...from,
    grow: { ...from.grow, left: left + share, center: center - share },
    pixels: { ...from.pixels, left: pixels + from.rail },
    rail: 0,
  };
}

export interface PaneMotion {
  /** Whether panes are moving, so their widths are not where they will settle. */
  moving: () => boolean;
}

/**
 * Eases the panes from where they were to where the app put them whenever `state` changes. Call it before the effects
 * that resize the panels: it reads the old sizes first, and the new ones once the panel library has drawn them.
 * `settled` runs in between, with every pane at its final size, and may still change the layout.
 */
export function usePaneMotion(
  root: RefObject<HTMLDivElement | null>,
  { state, railShown, enabled, settled }: { state: string; railShown: boolean; enabled: boolean; settled: () => void },
): PaneMotion {
  const last = useRef({ state, railShown });
  const from = useRef<PaneSizes | null>(null);
  const running = useRef<Animation[]>([]);
  const turn = useRef(0);
  const drawn = useRef<ResizeObserver | null>(null);
  const undrawn = useRef<number | undefined>(undefined);

  const stop = () => {
    turn.current += 1;
    from.current = null;
    drawn.current?.disconnect();
    window.clearTimeout(undrawn.current);
    for (const animation of running.current) animation.cancel();
    running.current = [];
    const element = root.current;
    if (element === null) return;
    element.removeAttribute("data-panes-moving");
    for (const [id, side] of SLIDING) {
      contentOf(element, id)?.style.removeProperty(side);
    }
  };

  const start = (element: HTMLElement) => {
    const before = from.current;
    if (before === null) return;
    stop();
    const after = measure(element);
    const folds = last.current.railShown && before.rail < RAIL_WIDTH;
    const start = last.current.railShown ? before : withoutRail(before);
    // While a split pane's separator is dragged its own group follows the pointer; only the columns around it ease.
    const dragging = element.querySelector('[data-separator="active"]') !== null;
    const eases = (id: PanelId) => !dragging || COLUMNS.includes(id);
    const animate = (target: HTMLElement | null, frames: Keyframe[]) => {
      if (target !== null) running.current.push(target.animate(frames, PANE_MOTION));
    };
    for (const id of PANELS) {
      const [was, is] = [start.grow[id] ?? 0, after.grow[id] ?? 0];
      if (eases(id) && Math.abs(was - is) > 0.0005) animate(panel(element, id), [{ flexGrow: was }, { flexGrow: is }]);
    }
    // The rail keeps its full width against the sheet and slides over the closing list, each fading into the other.
    if (folds) {
      const shown = before.rail / RAIL_WIDTH;
      animate(railOf(element), [{ marginLeft: `${before.rail - RAIL_WIDTH}px`, opacity: shown }, { marginLeft: "0px", opacity: 1 }]);
      animate(contentOf(element, "left"), [{ opacity: 1 - shown }, { opacity: 0 }]);
    }
    if (running.current.length === 0) return;
    for (const [id, side] of SLIDING) {
      const [was, is] = [start.pixels[id] ?? 0, after.pixels[id] ?? 0];
      const content = contentOf(element, id);
      if (content === null || !eases(id) || Math.abs(was - is) < 0.5) continue;
      content.style[side] = `${Math.max(was, is, start.content[id] ?? 0, after.content[id] ?? 0)}px`;
    }
    element.setAttribute("data-panes-moving", "");
    const mine = turn.current;
    void Promise.allSettled(running.current.map((animation) => animation.finished)).then(() => {
      if (turn.current === mine) stop();
    });
  };

  useLayoutEffect(() => {
    const previous = last.current;
    last.current = { state, railShown };
    const element = root.current;
    if (element === null || previous.state === state) return;
    if (
      !enabled ||
      typeof element.animate !== "function" ||
      element.querySelector('#columns > [data-separator="active"]') !== null ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      stop();
      return;
    }
    if (from.current === null) {
      const sizes = measure(element);
      const rail = railOf(element);
      // The rail has come or gone by now, so how much of it showed is only known from a slide still under way.
      const sliding = running.current.some(
        (animation) => animation.effect instanceof KeyframeEffect && animation.effect.target === rail,
      );
      if (sliding && rail !== null) sizes.rail = RAIL_WIDTH + Number.parseFloat(getComputedStyle(rail).marginLeft);
      else sizes.rail = previous.railShown ? RAIL_WIDTH : 0;
      stop();
      from.current = sizes;
    }
    element.setAttribute("data-panes-moving", "");
    turn.current += 1;
    const mine = turn.current;
    // A hidden window draws nothing, and the panes must not count as moving until it is shown again.
    window.clearTimeout(undrawn.current);
    undrawn.current = window.setTimeout(stop, UNDRAWN_MS);
    // The library draws the new sizes right after this commit. A change `settled` makes is drawn in a microtask queued
    // before the second one here; it runs this effect again, which takes the motion over from the same start. The
    // library then fits the shares to the new room in its own resize observer, so the motion starts from one that runs
    // after it, still before the frame is painted.
    queueMicrotask(() => {
      if (turn.current !== mine) return;
      settled();
      queueMicrotask(() => {
        if (turn.current !== mine) return;
        drawn.current?.disconnect();
        drawn.current = new ResizeObserver(() => {
          if (turn.current === mine) start(element);
        });
        drawn.current.observe(element);
      });
    });
    // Only a change of state moves the panes; the callbacks read what is current when they run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, state, railShown, enabled]);

  // Resizing by hand midway snaps the panes to their places, so they follow at once and no width on the way is saved.
  // The library takes a press near a separator too, so what it marks active says when a drag starts. Keys on a split
  // pane's separator leave the columns easing, as a drag of it does.
  useEffect(() => {
    const element = root.current;
    if (element === null) return;
    const drags = new MutationObserver((changes) => {
      if (changes.some(({ target }) => target instanceof Element && target.getAttribute("data-separator") === "active")) stop();
    });
    drags.observe(element, { subtree: true, attributeFilter: ["data-separator"] });
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.matches("#columns > [data-separator]")) stop();
    };
    element.addEventListener("keydown", onKey, true);
    return () => {
      drags.disconnect();
      element.removeEventListener("keydown", onKey, true);
      stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  return { moving: () => root.current?.hasAttribute("data-panes-moving") ?? false };
}
