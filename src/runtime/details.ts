import type { Event } from "@/protocol/Event";

import { api } from "./api";
import { placeEntry, useAppStore } from "./store";

/**
 * The conversations this client holds: one fetch per thread, then the thread's own events keep it live, and the
 * selection releases it before another takes its place.
 *
 * A fetch in flight buffers that thread's events. `threads.get` answers from a snapshot taken when the host
 * handled it, so an `entry` published a moment later arrives first; applying it to the older snapshot and then
 * overwriting with the answer loses it. Buffering and replaying over the answer keeps both.
 */

/** Thread id for the events that belong to one conversation; `null` for workspace-wide ones. */
export function detailThreadId(event: Event): string | null {
  switch (event.type) {
    case "entry":
    case "truncate":
    case "state":
      return event.threadId;
    default:
      return null;
  }
}

/** Events that arrived while that thread's `threads.get` was in flight. */
const buffering = new Map<string, Event[]>();
const loading = new Map<string, Promise<void>>();
/**
 * Which fetch owns each thread. Releasing and re-selecting in quick succession leaves two answers in the air, and
 * only the newest may touch the store: the older one is holding a snapshot from before the release.
 */
const owning = new Map<string, number>();
let nextAttempt = 1;
/** Consecutive re-fetches because an event skipped past the end of what this client had. */
const gaps = new Map<string, number>();
/** Past this, the host is not keeping up and a refetch loop would only spin. */
const MAX_GAP_REFETCHES = 3;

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
  const attempt = nextAttempt;
  nextAttempt += 1;
  owning.set(id, attempt);
  buffering.set(id, []);
  const fetched = fetchDetails(id, attempt);
  loading.set(id, fetched);
  return fetched;
}

async function fetchDetails(id: string, attempt: number): Promise<void> {
  const owns = () => owning.get(id) === attempt && useAppStore.getState().openThreads.includes(id);
  try {
    const detail = await api.getThread(id);
    // The selection may have moved on while this was in flight; its release owns the thread then.
    if (!owns()) return;
    useAppStore.getState().setDetails(id, detail);
    if (replay(id)) refetchAfterGap(id);
    else gaps.delete(id);
  } catch {
    if (!owns()) return;
    useAppStore.getState().closeThread(id);
    useAppStore.getState().dropDetails(id);
    gaps.delete(id);
  } finally {
    if (owning.get(id) === attempt) {
      owning.delete(id);
      loading.delete(id);
      buffering.delete(id);
    }
  }
}

/** Applies the buffered events over the fresh snapshot, in arrival order. True when one of them skipped a gap. */
function replay(id: string): boolean {
  let missed = false;
  for (const event of buffering.get(id) ?? []) {
    if (event.type === "entry") {
      const current = useAppStore.getState().details[id];
      if (current === undefined) break;
      const placed = placeEntry(current.entries, event.index, event.entry);
      if (placed.missed) {
        missed = true;
        continue;
      }
    }
    useAppStore.getState().applyEvent(event);
  }
  return missed;
}

function refetchAfterGap(id: string): void {
  const count = (gaps.get(id) ?? 0) + 1;
  gaps.set(id, count);
  if (count > MAX_GAP_REFETCHES) return;
  void loadThread(id, { refresh: true });
}

/**
 * One host notification. Events for a thread being fetched are held back for the replay, so they land on the
 * answer rather than under it.
 */
export function routeEvent(event: Event, hostId?: string): void {
  const id = detailThreadId(event);
  const apply = (ev: Event) => {
    if (hostId !== undefined) useAppStore.getState().applyEnvironmentEvent(hostId, ev);
    else useAppStore.getState().applyEvent(ev);
  };
  if (id === null) {
    apply(event);
    return;
  }
  const held = buffering.get(id);
  if (held !== undefined) {
    held.push(event);
    return;
  }
  if (event.type === "entry") {
    const current = useAppStore.getState().details[id];
    if (current !== undefined && placeEntry(current.entries, event.index, event.entry).missed) {
      // This thread's index names an entry we never received: the conversation is a re-fetch, not a patch.
      refetchAfterGap(id);
      return;
    }
  }
  apply(event);
}

/** Unsubscribes and forgets one conversation, so the next selection is the only one the socket carries. */
export function releaseThread(id: string): void {
  owning.delete(id);
  buffering.delete(id);
  loading.delete(id);
  gaps.delete(id);
  useAppStore.getState().closeThread(id);
  useAppStore.getState().dropDetails(id);
  // A deleted thread cannot be unsubscribed, and that is the same outcome as releasing it.
  void api.unsubscribeThread(id).catch(() => undefined);
}
