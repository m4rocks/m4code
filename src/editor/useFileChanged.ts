import { useEffect, useState } from "react";

import type { Event } from "@/protocol/Event";
import { subscribeEveryHostEvent } from "@/runtime/boot";

import { isSamePath, resolvePath } from "./editor.logic";

/**
 * A counter that goes up whenever `hostId` reports a change to `path` (any host, when the tab names none), so the tab
 * can re-read it.
 */
export function useFileChanged(path: string, hostId: string | null = null): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const handle = (method: string, params: unknown, from: string | null) => {
      if (method !== "event") return;
      if (hostId !== null && from !== null && from !== hostId) return;
      const event = params as Event;
      if (event.type !== "filesChanged") return;
      const touched = event.paths.some((changed) => isSamePath(resolvePath(event.root, changed), path));
      if (touched) setRevision((current) => current + 1);
    };
    return subscribeEveryHostEvent(handle);
  }, [path, hostId]);

  return revision;
}
