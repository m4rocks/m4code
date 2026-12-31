import { useEffect, useState } from "react";

import type { Event } from "@/protocol/Event";
import { subscribeHostEvents } from "@/runtime/boot";

import { isSamePath, resolvePath } from "./editor.logic";

/** A burst of agent edits arrives per file; wait for it to settle before re-reading (as `useGitStatus` does). */
const SETTLE_MS = 250;
/** A stream of writes arriving faster than the settle delay still re-reads this often. */
const MAX_WAIT_MS = 1_000;

/**
 * A counter that goes up whenever `hostId` reports a change to `path` (any host, when the tab names none), so the tab
 * can re-read it. Matching events coalesce behind a short settle debounce, so a burst of writes re-reads once.
 */
export function useFileChanged(path: string, hostId: string | null = null): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer !== null) clearTimeout(timer);
      if (maxTimer !== null) clearTimeout(maxTimer);
      timer = null;
      maxTimer = null;
      setRevision((current) => current + 1);
    };
    const handle = (method: string, params: unknown, from: string | null) => {
      if (method !== "event") return;
      if (hostId !== null && from !== null && from !== hostId) return;
      const event = params as Event;
      if (event.type !== "filesChanged") return;
      const touched = event.paths.some((changed) => isSamePath(resolvePath(event.root, changed), path));
      if (!touched) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, SETTLE_MS);
      // Start the max wait with the first write of a burst; continuous writes cannot postpone it forever.
      if (maxTimer === null) maxTimer = setTimeout(flush, MAX_WAIT_MS);
    };
    const unsubscribe = subscribeHostEvents(handle);
    return () => {
      if (timer !== null) clearTimeout(timer);
      if (maxTimer !== null) clearTimeout(maxTimer);
      unsubscribe();
    };
  }, [path, hostId]);

  return revision;
}
