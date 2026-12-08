import { useEffect, useState } from "react";

import type { Event } from "@/protocol/Event";
import { currentRuntime } from "@/runtime/boot";

import { isSamePath, joinPath } from "./editor.logic";

/**
 * A counter that goes up whenever the host reports a change to `path`, so the tab can re-read it. The host sends
 * the changed paths either absolute or relative to the session folder, so both are matched.
 */
export function useFileChanged(path: string, root: string | null): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const runtime = currentRuntime();
    if (!runtime) return;
    return runtime.connection.onEvent((method, params) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type !== "filesChanged") return;
      const touched = event.paths.some(
        (changed) => isSamePath(changed, path) || (root !== null && isSamePath(joinPath(root, changed), path)),
      );
      if (touched) setRevision((current) => current + 1);
    });
  }, [path, root]);

  return revision;
}
