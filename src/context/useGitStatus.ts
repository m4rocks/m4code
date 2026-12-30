import { useEffect, useRef, useState } from "react";

import { messageOf } from "@/lib/errors";
import type { GitStatus } from "@/protocol/GitStatus";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import { api, getConnection } from "@/runtime/api";
import { hasKeys } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";

import { pathsTouch } from "./changes.logic";

/**
 * The working tree of one folder, kept fresh without a poll: the host announces changed files by folder, and a
 * turn that ends is the fallback for anything the shell never announced.
 */

export interface GitStatusResult {
  status: GitStatus | null;
  error: string | null;
  loading: boolean;
  offline: boolean;
  reload: () => void;
}

/** A burst of `filesChanged` events arrives per file; wait for it to settle before asking again. */
const SETTLE_MS = 250;

interface Fetched {
  key: string;
  cwd: string;
  status: GitStatus | null;
  error: string | null;
}

/** Subscribes to debounced `filesChanged` events touching `root` on `hostId`. */
export function useFilesChanged(root: string | null, hostId: string | null | undefined, onChanged: () => void): void {
  const connectionStatus = useAppStore((state) =>
    hostId != null && state.environments[hostId] !== undefined ? state.environments[hostId].status : state.status,
  );
  const latest = useRef(onChanged);
  useEffect(() => {
    latest.current = onChanged;
  });

  useEffect(() => {
    if (root === null) return;
    const connection = getConnection(hostId);
    if (connection === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = connection.onEvent((method, params) => {
      if (method !== "event") return;
      const event = params as { type?: string; root?: unknown; paths?: unknown };
      if (event.type !== "filesChanged" || typeof event.root !== "string") return;
      const paths = Array.isArray(event.paths) ? event.paths.filter((path) => typeof path === "string") : [];
      // The host lists paths relative to the folder it watched, so the event is matched file by file, not by root.
      if (!pathsTouch(event.root, paths, root)) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        latest.current();
      }, SETTLE_MS);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [root, hostId, connectionStatus]);
}

function cacheKey(hostId: string | null, cwd: string): string {
  return `${hostId ?? ""}\u0000${cwd}`;
}

export function useGitStatus(
  cwd: string | null,
  threadStatus: ThreadStatus | null,
  hostId?: string | null,
): GitStatusResult {
  // A reconnect or active-session host change replaces the socket, so the subscription and status reload cleanly.
  const fallbackHostId = useAppStore((state) => state.activeSessionHostId ?? state.primaryHostId);
  const activeHostId = hostId !== undefined ? hostId : fallbackHostId;
  const envStatus = useAppStore((state) =>
    activeHostId !== null && state.environments[activeHostId] !== undefined
      ? state.environments[activeHostId].status
      : null,
  );
  const hasEnvs = useAppStore((state) => hasKeys(state.environments));
  const storeStatus = useAppStore((state) => state.status);
  const connectionStatus = envStatus ?? storeStatus;
  const hostReady = activeHostId !== null && hasEnvs ? envStatus === "open" : envStatus === null || envStatus === "open";
  const key = cwd === null ? null : cacheKey(activeHostId, cwd);
  const [fetched, setFetched] = useState<Fetched | null>(null);
  const [nonce, setNonce] = useState(0);
  const [previousStatus, setPreviousStatus] = useState(threadStatus);
  if (previousStatus !== threadStatus) {
    setPreviousStatus(threadStatus);
    if (threadStatus === "idle" && (previousStatus === "working" || previousStatus === "starting")) {
      setNonce((count) => count + 1);
    }
  }

  useEffect(() => {
    if (cwd === null || key === null || !hostReady) return;
    let cancelled = false;
    const settle = (next: Fetched) => {
      if (!cancelled) setFetched(next);
    };
    api.gitStatus(cwd, activeHostId).then(
      (status) => settle({ key, cwd, status, error: null }),
      (cause: unknown) => settle({ key, cwd, status: null, error: messageOf(cause) }),
    );
    return () => {
      cancelled = true;
    };
  // `envStatus` is in the dependencies too: a cached session can render for its real host id before `host.hello` rekeys
  // the connection, and the address only changes from missing to `open` after the failed call. Watching the raw status
  // makes the reader try again instead of keeping "the host is not connected" forever.
  }, [cwd, key, activeHostId, nonce, connectionStatus, envStatus, hostReady]);

  useFilesChanged(cwd, activeHostId, () => setNonce((count) => count + 1));

  const current = hostReady && fetched?.key === key ? fetched : null;
  return {
    status: current?.status ?? null,
    error: current?.error ?? null,
    loading: cwd !== null && hostReady && current === null,
    offline: cwd !== null && !hostReady,
    reload: () => setNonce((count) => count + 1),
  };
}
