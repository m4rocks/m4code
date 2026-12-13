import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { useAppStore } from "./store";

/** The sessions waiting on the user: a question, an approval. Child sessions show inside their parent. */
export function waitingCount(threads: Record<string, ThreadSummary>): number {
  let count = 0;
  for (const thread of Object.values(threads)) {
    if (thread.status === "needsYou" && thread.parentId === null && thread.archivedAt === null) count += 1;
  }
  return count;
}

/**
 * Keeps the installed app's icon badge at the number of sessions waiting on the user, where the browser badges icons
 * (an iOS Home Screen app, Chrome). A push while the app is closed sets a plain mark instead (`sw.js`).
 */
export function installAppBadge(): () => void {
  if (!("setAppBadge" in navigator)) return () => {};
  let shown = -1;
  const sync = (threads: Record<string, ThreadSummary>) => {
    const count = waitingCount(threads);
    if (count === shown) return;
    shown = count;
    const done = count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge();
    done.catch(() => {
      // Badging is a nicety; a browser that refuses it changes nothing.
    });
  };
  sync(useAppStore.getState().threads);
  return useAppStore.subscribe((state, previous) => {
    if (state.threads !== previous.threads) sync(state.threads);
  });
}
