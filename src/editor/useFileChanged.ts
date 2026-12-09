import { useEffect, useState } from "react";

import type { Event } from "@/protocol/Event";
import { currentRuntime, subscribeHostEvents } from "@/runtime/boot";

import { isSamePath, resolvePath } from "./editor.logic";

/**
 * A counter that goes up whenever any connected host reports a change to `path`, so the tab can re-read it.
 */
export function useFileChanged(path: string): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const handle = (method: string, params: unknown) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type !== "filesChanged") return;
      const touched = event.paths.some((changed) => isSamePath(resolvePath(event.root, changed), path));
      if (touched) setRevision((current) => current + 1);
    };
    const unsubscribePool = subscribeHostEvents(handle);
    const runtime = currentRuntime();
    const unsubscribeRuntime = runtime ? runtime.connection.onEvent(handle) : null;
    return () => {
      unsubscribePool();
      unsubscribeRuntime?.();
    };
  }, [path]);

  return revision;
}
