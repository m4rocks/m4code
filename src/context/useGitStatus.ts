import { useEffect, useRef, useState } from "react";

import { messageOf } from "@/lib/errors";
import type { GitStatus } from "@/protocol/GitStatus";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import { api, getConnection } from "@/runtime/api";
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
  reload: () => void;
}

/** A burst of `filesChanged` events arrives per file; wait for it to settle before asking again. */
const SETTLE_MS = 250;
const MAX_CACHED_REPOS = 50;

interface Fetched {
  key: string;
  cwd: string;
  status: GitStatus | null;
  error: string | null;
}

const statusCache = new Map<string, Fetched>();

function cacheKey(hostId: string | null, cwd: string): string {
  return `${hostId ?? ""}\u0000${cwd}`;
}

function rememberStatus(entry: Fetched): void {
  statusCache.delete(entry.key);
  if (statusCache.size >= MAX_CACHED_REPOS) {
    const oldest = statusCache.keys().next();
    if (!oldest.done) statusCache.delete(oldest.value);
  }
  statusCache.set(entry.key, entry);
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
  const storeStatus = useAppStore((state) => state.status);
  const connectionStatus = envStatus ?? storeStatus;
  const hostReady = envStatus === null || envStatus === "open";
  const key = cwd === null ? null : cacheKey(activeHostId, cwd);
  const [fetched, setFetched] = useState<Fetched | null>(() => (key === null ? null : (statusCache.get(key) ?? null)));
  const [nonce, setNonce] = useState(0);
  const previousStatus = useRef<ThreadStatus | null>(threadStatus);

  useEffect(() => {
    if (cwd === null || key === null || !hostReady) return;
    let cancelled = false;
    const settle = (next: Fetched) => {
      rememberStatus(next);
      if (!cancelled) setFetched(next);
    };
    api.gitStatus(cwd, activeHostId).then(
      (status) => settle({ key, cwd, status, error: null }),
      (cause: unknown) => settle({ key, cwd, status: null, error: messageOf(cause) }),
    );
    return () => {
      cancelled = true;
    };
  }, [cwd, key, activeHostId, nonce, connectionStatus, hostReady]);

  useEffect(() => {
    if (cwd === null) return;
    const connection = getConnection(activeHostId);
    if (connection === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = connection.onEvent((method, params) => {
      if (method !== "event") return;
      const event = params as { type?: string; root?: unknown; paths?: unknown };
      if (event.type !== "filesChanged" || typeof event.root !== "string") return;
      const paths = Array.isArray(event.paths) ? event.paths.filter((path) => typeof path === "string") : [];
      // The host lists paths relative to the folder it watched, so the event is matched file by file, not by root.
      if (!pathsTouch(event.root, paths, cwd)) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        setNonce((count) => count + 1);
      }, SETTLE_MS);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [cwd, activeHostId, connectionStatus]);

  useEffect(() => {
    const was = previousStatus.current;
    previousStatus.current = threadStatus;
    if (cwd === null || key === null || threadStatus !== "idle") return;
    if (was !== "working" && was !== "starting") return;
    let cancelled = false;
    api.gitStatus(cwd, activeHostId).then(
      (status) => {
        const next: Fetched = { key, cwd, status, error: null };
        rememberStatus(next);
        if (!cancelled) setFetched(next);
      },
      (cause: unknown) => {
        const next: Fetched = { key, cwd, status: null, error: messageOf(cause) };
        rememberStatus(next);
        if (!cancelled) setFetched(next);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cwd, key, activeHostId, threadStatus]);

  const current =
    key === null
      ? null
      : fetched !== null && fetched.key === key
        ? fetched
        : (statusCache.get(key) ?? null);
  return {
    status: current?.status ?? null,
    error: current?.error ?? null,
    loading: cwd !== null && current === null,
    reload: () => setNonce((count) => count + 1),
  };
}
