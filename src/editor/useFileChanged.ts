import { useEffect, useState } from "react";

import type { Event } from "@/protocol/Event";
import { currentRuntime } from "@/runtime/boot";

import { isSamePath, resolvePath } from "./editor.logic";

/**
 * A counter that goes up whenever the host reports a change to `path`, so the tab can re-read it. The event
 * carries the folder it watched and paths relative to it, so each path is resolved against that root before it is
 * compared; an absolute path in the list is already the answer.
 */
export function useFileChanged(path: string): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const runtime = currentRuntime();
    if (!runtime) return;
    return runtime.connection.onEvent((method, params) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type !== "filesChanged") return;
      const touched = event.paths.some((changed) => isSamePath(resolvePath(event.root, changed), path));
      if (touched) setRevision((current) => current + 1);
    });
  }, [path]);

  return revision;
}
