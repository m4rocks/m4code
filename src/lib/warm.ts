import type { ComponentType } from "react";

import { lazyPart } from "./lazyPart";

/**
 * Parts of the app loaded on demand, and the idle fetch that has them ready before the first tap. Without it the first
 * terminal, diff or GitHub pane waits on a download, which on a phone away from Wi-Fi is most of the time it takes to
 * open.
 */

const waiting: (() => Promise<unknown>)[] = [];
let fetching = false;

/** A `lazyPart` worth having ready: `warmParts` fetches it once the app is idle. */
export function lazyWarm<P extends object>(load: () => Promise<ComponentType<P>>) {
  const part = lazyPart(load);
  waiting.push(part.load);
  return part;
}

/** Whether a load that just failed may be one nobody asked for, which is no reason to reload the page. */
export function warming(): boolean {
  return fetching;
}

function idle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 5000 });
    else setTimeout(resolve, 500);
  });
}

/** A host that takes longer than this to answer is on a slow link, which what is on screen needs to itself at first. */
const SLOW_ANSWER_MS = 500;
const SLOW_LINK_WAIT_MS = 15_000;

/**
 * Fetches the registered parts one at a time while the app is idle, later on a slow link. `answeredIn` is how long the
 * first host took to say hello. Leaves a connection that asks to save data alone.
 */
export async function warmParts(answeredIn = 0): Promise<void> {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
  if (connection?.saveData || connection?.effectiveType?.includes("2g")) return;
  if (answeredIn > SLOW_ANSWER_MS) await new Promise((resolve) => setTimeout(resolve, SLOW_LINK_WAIT_MS));
  while (waiting.length > 0) {
    await idle();
    if (!navigator.onLine) return;
    const load = waiting.shift()!;
    fetching = true;
    try {
      await load();
    } catch {
      // Fetched again, and any failure shown, when it is opened.
    } finally {
      fetching = false;
    }
  }
}
