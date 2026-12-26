import { create } from "zustand";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { Event } from "@/protocol/Event";

import { replicaFor } from "./sessionCache";
import { api } from "./api";
import { appendTo } from "./eventBatch";
import { useAppStore, type ThreadDetails } from "./store";

/**
 * The conversations this client holds: one fetch per thread, then the thread's own events keep it live, and the
 * selection releases it before another takes its place.
 *
 * A fetch in flight buffers that thread's events. `threads.get` answers from a snapshot taken when the host
 * handled it, so an `entry` published a moment later arrives first; applying it to the older snapshot and then
 * overwriting with the answer loses it. Buffering and replaying over the answer keeps both.
 *
 * Released threads keep a bounded LRU snapshot cache so switching back to a recent conversation renders
 * immediately while `threads.get` re-subscribes and refreshes in the background. A conversation not opened yet since
 * launch is drawn from its checkpoint on this device in the same way, even one the session has since moved on from:
 * the older ending shows at once and what is new joins it below.
 */

/** Thread id for the events that belong to one conversation; `null` for workspace-wide ones. */
export function detailThreadId(event: Event): string | null {
  switch (event.type) {
    case "entry":
    case "append":
    case "truncate":
    case "state":
      return event.threadId;
    default:
      return null;
  }
}

const MAX_CACHED_THREADS = 24;
/** Recently closed conversations kept for instant stale-while-revalidate display on switch-back. */
const snapshotCache = new Map<string, ThreadDetails>();

function rememberSnapshot(id: string, detail: ThreadDetails): void {
  snapshotCache.delete(id);
  if (snapshotCache.size >= MAX_CACHED_THREADS) {
    const oldest = snapshotCache.keys().next();
    if (!oldest.done) snapshotCache.delete(oldest.value);
  }
  snapshotCache.set(id, detail);
}

function takeCachedSnapshot(id: string): ThreadDetails | undefined {
  const cached = snapshotCache.get(id);
  if (cached === undefined) return undefined;
  // Refresh LRU recency.
  snapshotCache.delete(id);
  snapshotCache.set(id, cached);
  return cached;
}

/** Drops any cached snapshot for a deleted or unmounted thread. */
export function evictCachedThread(id: string): void {
  snapshotCache.delete(id);
}

/** Clears all cached snapshots (used by tests). */
export function clearCachedThreads(): void {
  snapshotCache.clear();
}

/** Events that arrived while that thread's `threads.get` was in flight. */
const buffering = new Map<string, { event: Event; hostId: string }[]>();
/**
 * Threads whose summary a `thread` event updated while their `threads.get` was in flight, with the host the event
 * came from. The answer holds a snapshot from when the host handled it, so applying it would overwrite the newer
 * summary with the older one; `fetchDetails` puts the current summary back once it lands.
 */
const summaryEvents = new Map<string, string>();
const loading = new Map<string, Promise<void>>();
/**
 * Which fetch owns each thread. Releasing and re-selecting in quick succession leaves two answers in the air, and
 * only the newest may touch the store: the older one is holding a snapshot from before the release.
 */
const owning = new Map<string, number>();
let nextAttempt = 1;
/** Consecutive re-fetches because an event skipped past the end of what this client had. */
const gaps = new Map<string, number>();
/** Past this, the host is not keeping up: asking again waits, so a refetch loop does not spin. */
const MAX_GAP_REFETCHES = 3;
const GAP_RETRY_MS = 2_000;
const gapRetries = new Map<string, ReturnType<typeof setTimeout>>();

/** Why a conversation on screen could not be fetched, by thread, until it is asked for again. */
export const useLoadFailures = create<Record<string, string>>()(() => ({}));

function setLoadFailure(id: string, why: string | null): void {
  if (why === null && useLoadFailures.getState()[id] === undefined) return;
  useLoadFailures.setState((failures) => {
    const { [id]: _, ...others } = failures;
    return why === null ? others : { ...others, [id]: why };
  }, true);
}

/**
 * Fetches one conversation and subscribes this socket to it: `threads.get` is what subscribes, and the host drops
 * subscriptions with the socket, so a reconnect passes `refresh` to fetch again over the details it holds.
 */
export function loadThread(id: string, options: { refresh?: boolean } = {}): Promise<void> {
  const pending = loading.get(id);
  if (pending) return pending;
  const store = useAppStore.getState();
  if (!options.refresh && store.openThreads.includes(id) && store.details[id] !== undefined) {
    return Promise.resolve();
  }
  store.openThread(id);
  setLoadFailure(id, null);
  // The offline checkpoint outranks the LRU seed below: a rewind on another device intentionally shortened the
  // conversation, and the cached snapshot still holds the entries it deleted. showCheckpoint's own guard still
  // protects details that are live (a fetch that failed, a checkpoint relayed mid-view).
  if (showCheckpoint(id)) return Promise.resolve();
  // Seed synchronously, so a session this device already holds renders at once instead of waiting on the network.
  if (store.details[id] === undefined) {
    const owner = store.threadHosts[id];
    const cached = takeCachedSnapshot(id) ?? (owner === undefined ? undefined : checkpointDetails(owner, id));
    if (cached !== undefined) {
      useAppStore.setState((state) => ({
        details: { ...state.details, [id]: { ...cached, seeded: true } },
      }));
    }
  }
  const attempt = nextAttempt;
  nextAttempt += 1;
  owning.set(id, attempt);
  buffering.set(id, []);
  const fetched = fetchDetails(id, attempt);
  loading.set(id, fetched);
  return fetched;
}

function checkpointDetails(owner: string, id: string): ThreadDetails | undefined {
  const checkpoint = replicaFor(owner, id)?.checkpoint;
  const chunks = checkpoint?.chunks;
  if (!checkpoint || !chunks) return undefined;
  const rows = JSON.parse(chunks.join("")) as [Entry, number | null, EntryOrigin | null][];
  return {
    entries: rows.map(([entry]) => entry),
    entryTimestamps: rows.map(([, at]) => at),
    entryOrigins: rows.map(([, , origin]) => origin),
    state: null,
    contentVersion: checkpoint.version,
  };
}

/**
 * One picture of a tool's result, which conversations arrive without: from the session's host, or while that is away
 * from the copy of the conversation saved on this device.
 */
export async function loadToolImage(threadId: string, toolId: string, part: number): Promise<string> {
  const { threadHosts, environments } = useAppStore.getState();
  const owner = threadHosts[threadId];
  if (!owner || environments[owner]?.status === "open") return api.toolImage(threadId, toolId, part);
  const calls = checkpointDetails(owner, threadId)?.entries.flatMap((entry) => ("Tool" in entry && entry.Tool.id === toolId ? [entry.Tool] : []));
  const content = calls?.at(-1)?.content[part];
  if (content !== undefined && "Image" in content && content.Image.data !== "") return content.Image.data;
  throw new Error("This picture is on a device that is offline.");
}

export function showCheckpoint(id: string): boolean {
  const store = useAppStore.getState();
  const owner = store.threadHosts[id];
  if (!owner || store.environments[owner]?.status === "open" || !store.openThreads.includes(id)) return false;
  const detail = checkpointDetails(owner, id);
  if (detail === undefined) return false;
  const existing = store.details[id];
  if (existing && existing.entries.length >= detail.entries.length) return true;
  useAppStore.setState({ details: { ...store.details, [id]: detail } });
  return true;
}

async function fetchDetails(id: string, attempt: number): Promise<void> {
  let missed = false;
  const owns = () => owning.get(id) === attempt && useAppStore.getState().openThreads.includes(id);
  try {
    const existing = useAppStore.getState().details[id];
    const ifContent = existing?.contentVersion ?? null;
    const detail = await api.getThread(id, ifContent);
    // The selection may have moved on while this was in flight; its release owns the thread then.
    if (!owns()) return;
    // A `thread` event that landed while this fetch was in flight is newer than the answer's snapshot. Capture the
    // current summary now: setDetails is about to overwrite it with the older one from the answer.
    const summaryHost = summaryEvents.get(id);
    const newerSummary = summaryHost === undefined ? undefined : useAppStore.getState().threads[id];
    useAppStore.getState().setDetails(id, detail);
    if (summaryHost !== undefined && newerSummary !== undefined) {
      useAppStore.getState().applyEnvironmentEvent(summaryHost, { type: "thread", seq: 0, thread: newerSummary });
    }
    missed = replay(id);
    if (!missed) gaps.delete(id);
  } catch (error) {
    if (!owns()) return;
    if (showCheckpoint(id)) return;
    snapshotCache.delete(id);
    useAppStore.getState().closeThread(id);
    useAppStore.getState().dropDetails(id);
    gaps.delete(id);
    setLoadFailure(id, error instanceof Error ? error.message : String(error));
  } finally {
    if (owning.get(id) === attempt) {
      owning.delete(id);
      loading.delete(id);
      buffering.delete(id);
      summaryEvents.delete(id);
    }
  }
  // Only now: until this fetch has let go of the thread, asking for it again answers with this one.
  if (missed && useAppStore.getState().openThreads.includes(id)) refetchAfterGap(id);
}

/** Whether an event builds on something this conversation does not have, so that applying it would file it wrong. */
function skipsAhead(event: Event, held: ThreadDetails): boolean {
  if (event.type === "entry") return event.index > held.entries.length;
  return event.type === "append" && appendTo(held.entries[event.index], event) === null;
}

/** Applies the buffered events over the fresh snapshot, in arrival order. True when one of them skipped a gap. */
function replay(id: string): boolean {
  let missed = false;
  for (const { event, hostId } of buffering.get(id) ?? []) {
    const current = useAppStore.getState().details[id];
    if (current === undefined) break;
    if (skipsAhead(event, current)) {
      missed = true;
      continue;
    }
    useAppStore.getState().applyEnvironmentEvent(hostId, event);
  }
  return missed;
}

function refetchAfterGap(id: string): void {
  const count = (gaps.get(id) ?? 0) + 1;
  gaps.set(id, count);
  if (count <= MAX_GAP_REFETCHES) {
    void loadThread(id, { refresh: true });
    return;
  }
  // Giving up here would leave the conversation frozen, with nothing on screen to say so.
  if (gapRetries.has(id)) return;
  gapRetries.set(
    id,
    setTimeout(() => {
      gapRetries.delete(id);
      if (useAppStore.getState().openThreads.includes(id)) void loadThread(id, { refresh: true });
    }, GAP_RETRY_MS),
  );
}

/**
 * Applies a full animation frame's events in one store commit, holding back events for threads currently being fetched
 * and triggering gap refetches when an event skips ahead of what this client holds.
 */
export function routeEvents(batch: ReadonlyArray<{ hostId: string; event: Event }>): void {
  const ready: { hostId: string; event: Event }[] = [];
  const gapThreads = new Set<string>();
  const store = useAppStore.getState();
  // Track projected lengths within the batch so consecutive appends/entries in one frame don't falsely look like gaps.
  const projected = new Map<string, ThreadDetails>();

  for (const item of batch) {
    const { hostId, event } = item;
    const id = detailThreadId(event);
    if (id === null) {
      if (event.type === "threadRemoved") snapshotCache.delete(event.id);
      if (event.type === "thread" && buffering.has(event.thread.id)) {
        summaryEvents.set(event.thread.id, hostId);
      }
      ready.push(item);
      continue;
    }
    const held = buffering.get(id);
    if (held !== undefined) {
      held.push(item);
      continue;
    }
    if (!store.openThreads.includes(id)) continue;
    const current = projected.get(id) ?? store.details[id];
    if (current !== undefined && skipsAhead(event, current)) {
      gapThreads.add(id);
      continue;
    }
    if (current !== undefined) {
      if (event.type === "entry") {
        const nextEntries = current.entries.slice();
        nextEntries[event.index] = event.entry;
        projected.set(id, { ...current, entries: nextEntries });
      } else if (event.type === "append") {
        const nextEntry = appendTo(current.entries[event.index], event);
        if (nextEntry !== null) {
          const nextEntries = current.entries.slice();
          nextEntries[event.index] = nextEntry;
          projected.set(id, { ...current, entries: nextEntries });
        }
      } else if (event.type === "truncate") {
        projected.set(id, { ...current, entries: current.entries.slice(0, event.len) });
      }
    }
    ready.push(item);
  }

  if (ready.length > 0) useAppStore.getState().applyEnvironmentEvents(ready);
  for (const id of gapThreads) refetchAfterGap(id);
}

/**
 * One host notification. Events for a thread being fetched are held back for the replay, so they land on the
 * answer rather than under it.
 */
export function routeEvent(event: Event, hostId: string): void {
  routeEvents([{ hostId, event }]);
}

/** Unsubscribes and forgets one conversation, so the next selection is the only one the socket carries. */
export function releaseThread(id: string): void {
  const existing = useAppStore.getState().details[id];
  if (existing !== undefined && (existing.entries.length > 0 || existing.state !== null)) {
    rememberSnapshot(id, existing);
  }
  owning.delete(id);
  buffering.delete(id);
  loading.delete(id);
  gaps.delete(id);
  clearTimeout(gapRetries.get(id));
  gapRetries.delete(id);
  summaryEvents.delete(id);
  setLoadFailure(id, null);
  useAppStore.getState().closeThread(id);
  useAppStore.getState().dropDetails(id);
  // A deleted thread cannot be unsubscribed, and that is the same outcome as releasing it.
  void api.unsubscribeThread(id).catch(() => undefined);
}
