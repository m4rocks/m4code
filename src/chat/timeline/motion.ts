/**
 * How the conversation's rows move, played on the elements themselves: a row the virtualizer takes off the page and
 * puts back must not play its entrance again, which a class on it would.
 */

const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

/** `element.animate`, or null where nothing should move or nothing can. */
function play(element: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Animation | null {
  if (typeof element.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  return element.animate(frames, options);
}

export function fadeIn(element: Element, delay = 0): void {
  play(element, [{ opacity: 0 }, { opacity: 1 }], { duration: 180, delay, easing: "ease-out", fill: "backwards" });
}

/** Closes a card over its last look, then calls `done`; at once where nothing moves or nobody sees it. */
export function closeCard(card: HTMLElement, done: () => void): void {
  const closing = card.offsetHeight === 0 ? null : play(card, [
    { height: `${card.offsetHeight}px`, opacity: 1, overflow: "clip" },
    { height: "0px", paddingBlock: "0px", opacity: 0, overflow: "clip" },
  ], { duration: 180, easing: EASE, fill: "forwards" });
  if (closing === null) done();
  else closing.onfinish = done;
}

/** A request's card as it stood when it was answered. */
export interface LeavingCard {
  id: string;
  /** When it was answered: a card that only comes into view later is simply there. */
  at: number;
  top: number;
  height: number;
  /** What it looked like, to fade out over the card that takes its place. */
  look: HTMLElement;
}

export function leavingCard(id: string, card: HTMLElement): LeavingCard {
  const { top, height } = card.getBoundingClientRect();
  const look = card.cloneNode(true) as HTMLElement;
  // A copied password box would hold the password, and show it if the user had it shown.
  for (const input of look.querySelectorAll("input")) {
    input.removeAttribute("value");
    input.value = "";
  }
  // It is a picture: nothing may find it, focus it or read it out.
  look.removeAttribute("data-pending-request");
  look.removeAttribute("tabindex");
  look.inert = true;
  look.setAttribute("aria-hidden", "true");
  look.setAttribute("data-leaving-card", "");
  Object.assign(look.style, { position: "absolute", inset: "-1px -1px auto", height: `${height}px` });
  return { id, at: performance.now(), top, height, look };
}

/** Starts the settled card at the size of the one it replaces, whose look fades out over it. */
export function settleFrom(card: HTMLElement, from: LeavingCard): void {
  const resizing = play(card, [
    { height: `${from.height}px`, overflow: "clip" },
    { height: `${card.offsetHeight}px`, overflow: "clip" },
  ], { duration: 260, easing: EASE });
  if (resizing === null) return;
  // One after the other: two texts half faded over each other read as neither.
  for (const part of card.children) fadeIn(part, 90);
  card.append(from.look);
  const leaving = play(from.look, [{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: "ease-out", fill: "forwards" });
  if (leaving === null) from.look.remove();
  else leaving.onfinish = leaving.oncancel = () => from.look.remove();
}

/** Slides a row's card from where another stood on screen to its own place, over the rows it passes on the way. */
export function slideFrom(element: HTMLElement, row: HTMLElement, top: number): void {
  const by = top - element.getBoundingClientRect().top;
  if (Math.abs(by) < 1) return;
  const sliding = play(element, [{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 260, easing: EASE });
  if (sliding === null) return;
  // Over the rows it passes, for the slide only: the row, not a second animation just to hold a stacking order.
  row.style.zIndex = "1";
  sliding.onfinish = sliding.oncancel = () => {
    row.style.zIndex = "";
  };
}
