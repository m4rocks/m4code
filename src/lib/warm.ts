import { lazy, type ComponentType } from "react";

/**
 * Parts of the app loaded on demand, and the idle fetch that has them ready before the first tap. Without it the first
 * terminal, diff or GitHub pane waits on a download, which on a phone away from Wi-Fi is most of the time it takes to
 * open.
 */

const waiting: (() => Promise<unknown>)[] = [];
let fetching = false;

/** `React.lazy`, for a part worth having ready: `warmParts` fetches it once the app is idle. */
export function lazyWarm<P>(load: () => Promise<ComponentType<P>>) {
  waiting.push(load);
  return lazy(() => load().then((component) => ({ default: component })));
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

/** Fetches the registered parts one at a time while the app is idle. Leaves a connection that asks to save data alone. */
export async function warmParts(): Promise<void> {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
  if (connection?.saveData || connection?.effectiveType?.includes("2g")) return;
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
