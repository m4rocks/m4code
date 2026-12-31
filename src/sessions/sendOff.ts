/**
 * The send-off a session gets when it is closed or snoozed from the live list. A copy of the row takes a mark
 * (a close icon for closed, a clock for snooze), then drops into its shelf at the foot of the list and fades; meanwhile the
 * row's own place folds shut, so the sessions below slide up instead of jumping. The shelf header nods when the copy
 * lands. The session is closed already: only the list (`useDepartures`) holds the row until the end, so it rearranges
 * once, under the animation.
 *
 * Without the Web Animations API (tests), with reduced motion, or for a row that is not in the live list, it lands at
 * once.
 */

import { flushSync } from "react-dom";

export type SendOffKind = "closed" | "snoozed";

/** Sessions mid-flight, and what to do once each lands: the list can be mounted twice, and each holds the row. */
const flying = new Map<string, (() => void)[]>();

const CLOSE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/><path d="m14.5 8.5-5 5"/><path d="m9.5 8.5 5 5"/></svg>';
const CLOCK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';

const LOOK: Record<SendOffKind, { wash: string; ink: string; icon: string }> = {
  closed: { wash: "color-mix(in oklab, var(--warning) 14%, transparent)", ink: "var(--warning)", icon: CLOSE },
  snoozed: { wash: "color-mix(in oklab, var(--info) 14%, transparent)", ink: "var(--info)", icon: CLOCK },
};

/** How long the mark shows before the drop, and how long the drop takes. */
const MARK_MS = 220;
const DROP_MS = 460;

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The visible live session list (ignoring the collapsed desktop sidebar kept inert on narrow screens). */
function visibleList(): HTMLElement | null {
  const lists = document.querySelectorAll<HTMLElement>('[aria-label="Sessions"]');
  for (const list of lists) {
    if (list.closest("[inert]") !== null) continue;
    const box = list.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) return list;
  }
  return lists[0] ?? null;
}

/** The panel holding `list` and its shelves, so landing/nod stay in the same desktop or mobile view. */
function panelOf(list: HTMLElement): ParentNode {
  return list.parentElement ?? document;
}

/** The live list's element for session `id`: its draggable group when it has one. */
function leaving(id: string): { source: HTMLElement; list: HTMLElement } | null {
  const list = visibleList();
  const row = list?.querySelector<HTMLElement>(`[data-session-id="${id.replace(/["\\]/g, "\\$&")}"]`) ?? null;
  if (list === null || row === null) return null;
  return { source: row.closest<HTMLElement>("[data-session-group]") ?? row, list };
}

/** Where the copy drops: its shelf's header, else the shelves, else the foot of the list. */
type Box = { left: number; top: number; width: number; height: number };

function landing(kind: SendOffKind, list: HTMLElement): { element: HTMLElement | null; rect: Box } | null {
  const scope = panelOf(list);
  const shelf = scope.querySelector<HTMLElement>(`[data-shelf="${kind}"]`);
  if (shelf !== null) return { element: shelf, rect: shelf.getBoundingClientRect() };
  const shelves = scope.querySelector<HTMLElement>('[aria-label="Shelves"]');
  if (shelves !== null) return { element: shelves, rect: shelves.getBoundingClientRect() };
  const box = list.getBoundingClientRect();
  return { element: null, rect: { left: box.left, top: box.bottom - 24, width: box.width, height: 24 } };
}

/**
 * Plays the send-off for session `id`, then calls `landed`: exactly once, and at once when there is nothing to animate.
 */
export function sendOff(id: string, kind: SendOffKind, landed: () => void): void {
  const inFlight = flying.get(id);
  if (inFlight !== undefined) {
    inFlight.push(landed);
    return;
  }
  const found = typeof document === "undefined" ? null : leaving(id);
  const source = found?.source ?? null;
  const list = found?.list ?? null;
  const target = list === null ? null : landing(kind, list);
  if (source === null || list === null || target === null || typeof source.animate !== "function" || reducedMotion()) {
    landed();
    return;
  }
  const from = source.getBoundingClientRect();
  // A row with no size (hidden, or a test's DOM without layout) has nothing to show.
  if (!(from.width > 0 && from.height > 0)) {
    landed();
    return;
  }
  const waiting = [landed];
  flying.set(id, waiting);
  const look = LOOK[kind];

  // The copy flies above everything, where the row was; the row stays behind as an empty slot that folds shut.
  const ghost = source.cloneNode(true) as HTMLElement;
  for (const backdrop of ghost.querySelectorAll<HTMLElement>("[data-swipe-backdrop]")) {
    backdrop.remove();
  }
  let swipeX = 0;
  for (const content of ghost.querySelectorAll<HTMLElement>("[data-swipe-content]")) {
    const stored = content.dataset.swipeX === undefined ? Number.NaN : Number(content.dataset.swipeX);
    const match = /translateX\((-?[\d.]+)px\)/.exec(content.style.transform);
    const shown = match === null ? Number.NaN : Number(match[1]);
    const value = Number.isFinite(stored) ? stored : shown;
    if (Number.isFinite(value) && value !== 0) swipeX = value;
    content.style.transform = "";
  }
  for (const marked of [ghost, ...ghost.querySelectorAll<HTMLElement>("[data-session-id],[data-session-group]")]) {
    marked.removeAttribute("data-session-id");
    marked.removeAttribute("data-session-group");
    marked.removeAttribute("aria-current");
  }
  ghost.setAttribute("aria-hidden", "true");
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
    margin: "0",
    zIndex: "60",
    pointerEvents: "none",
    transformOrigin: "50% 50%",
    borderRadius: "var(--radius-lg, 10px)",
    overflow: "hidden",
    background: "var(--sidebar)",
    boxShadow: "0 8px 24px rgb(0 0 0 / 0.28)",
  });
  const wash = document.createElement("span");
  Object.assign(wash.style, { position: "absolute", inset: "0", background: look.wash, opacity: "0" });
  const mark = document.createElement("span");
  mark.innerHTML = look.icon;
  Object.assign(mark.style, {
    position: "absolute",
    left: "50%",
    top: "50%",
    width: "18px",
    height: "18px",
    marginLeft: "-9px",
    marginTop: "-9px",
    color: look.ink,
    opacity: "0",
  });
  // Over the copied row, not under it: the copy's own opaque backgrounds (the selected row's, a swipe
  // row's) would otherwise bury the tint entirely, leaving only the mark showing.
  ghost.append(wash, mark);
  document.body.append(ghost);
  source.style.visibility = "hidden";

  const dx = target.rect.left + target.rect.width / 2 - (from.left + from.width / 2);
  const dy = target.rect.top + target.rect.height / 2 - (from.top + from.height / 2);
  const total = MARK_MS + DROP_MS;
  const marked = MARK_MS / total;

  wash.animate([{ opacity: 0 }, { opacity: 1, offset: marked }, { opacity: 1 }], { duration: total, fill: "forwards" });
  mark.animate(
    [
      { opacity: 0, transform: "scale(0.4) rotate(-20deg)" },
      { opacity: 1, transform: "scale(1.25) rotate(0deg)", offset: marked * 0.7 },
      { opacity: 1, transform: "scale(1)", offset: marked },
      { opacity: 1, transform: "scale(1)" },
    ],
    { duration: total, fill: "forwards" },
  );
  // Close drops briskly with a small tilt; snooze lifts a little, then drifts down, as if dozing off.
  const flight: Keyframe[] =
    kind === "closed"
      ? [
          { transform: `translate(${swipeX}px, 0) scale(1) rotate(0deg)`, opacity: 1, offset: 0 },
          { transform: `translate(${swipeX}px, 0) scale(1.02) rotate(0deg)`, opacity: 1, offset: marked },
          { transform: `translate(${swipeX + (dx - swipeX) * 0.25}px, ${dy * 0.15 - 6}px) scale(0.95) rotate(-1.5deg)`, opacity: 1, offset: marked + (1 - marked) * 0.3 },
          { transform: `translate(${dx}px, ${dy}px) scale(0.45) rotate(2deg)`, opacity: 0, offset: 1 },
        ]
      : [
          { transform: `translate(${swipeX}px, 0) scale(1)`, opacity: 1, offset: 0 },
          { transform: `translate(${swipeX}px, -5px) scale(1.01)`, opacity: 1, offset: marked },
          { transform: `translate(${dx}px, ${dy}px) scale(0.55)`, opacity: 0, offset: 1 },
        ];
  const drop = ghost.animate(flight, {
    duration: total,
    easing: kind === "closed" ? "cubic-bezier(0.45, 0, 0.7, 0.2)" : "cubic-bezier(0.4, 0, 0.6, 1)",
    fill: "forwards",
  });

  // The slot folds shut while the copy is in the air: height and the list's gap (4px) go to nothing.
  const fold = source.animate(
    [
      { height: `${from.height}px`, marginBottom: "0px", paddingTop: getComputedStyle(source).paddingTop, paddingBottom: getComputedStyle(source).paddingBottom },
      { height: "0px", marginBottom: "-4px", paddingTop: "0px", paddingBottom: "0px" },
    ],
    { duration: DROP_MS, delay: MARK_MS, easing: "cubic-bezier(0.3, 0, 0.2, 1)", fill: "forwards" },
  );
  source.style.overflow = "hidden";

  const land = () => {
    if (flying.get(id) !== waiting) return;
    flying.delete(id);
    window.clearTimeout(fallback);
    ghost.remove();
    // Drawn before the row gets its look back below, or it would show again for a frame.
    flushSync(() => {
      for (const done of waiting) done();
    });
    // React keeps the element when the host refuses and the row stays: give it back its look.
    requestAnimationFrame(() => {
      fold.cancel();
      source.style.visibility = "";
      source.style.overflow = "";
    });
    nod(kind, look.ink, list);
  };
  void Promise.all([drop.finished, fold.finished]).then(land, land);
  // A tab in the background may hold the animations back; the list must not wait on them.
  const fallback = window.setTimeout(land, total + 400);
}

/** The shelf header bumps its count and glows briefly as the session lands in it. */
function nod(kind: SendOffKind, ink: string, list: HTMLElement): void {
  requestAnimationFrame(() => {
    const shelf = panelOf(list).querySelector<HTMLElement>(`[data-shelf="${kind}"]`);
    if (shelf === null || typeof shelf.animate !== "function") return;
    const rest = getComputedStyle(shelf).color;
    shelf.animate(
      [
        { color: rest, transform: "scale(1)" },
        { color: ink, transform: "scale(1.03)", offset: 0.35 },
        { color: rest, transform: "scale(1)" },
      ],
      { duration: 480, easing: "ease-out" },
    );
    const count = shelf.querySelector<HTMLElement>("[data-shelf-count]");
    count?.animate(
      [{ transform: "scale(1)" }, { transform: "scale(1.45)", offset: 0.3 }, { transform: "scale(1)" }],
      { duration: 420, easing: "cubic-bezier(0.3, 1.6, 0.5, 1)" },
    );
  });
}
