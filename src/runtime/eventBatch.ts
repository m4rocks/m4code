import type { Entry } from "@/protocol/Entry";
import type { Event } from "@/protocol/Event";

/**
 * Host events gathered into one store update per frame. A streaming reply arrives as a stream of whole-entry events,
 * several a frame with a few threads working; each one applied on its own is a store write and a React commit, and
 * the screen shows only the last one anyway.
 *
 * Events go out in the order they came. An `entry` event replaces an earlier queued one for the same entry, when no
 * other event about that thread came between them: an entry event carries the whole entry, so the later one says
 * everything the earlier did. A `thread` event likewise replaces an earlier queued one for the same thread, under
 * the same condition: the later summary says everything the earlier did.
 */

type Append = Extract<Event, { type: "append" }>;

/**
 * The entry an `append` makes of the one held, or null when the text it follows is not here: events were lost, and the
 * conversation has to be fetched again. Holding more than that is fine (a fetch answered with newer text): the events
 * still to come say the rest again.
 */
export function appendTo(entry: Entry | undefined, event: Append): Entry | null {
  if (entry === undefined) return null;
  if ("Agent" in entry && entry.Agent.length >= event.at) return { Agent: entry.Agent.slice(0, event.at) + event.text };
  if ("Thought" in entry && entry.Thought.length >= event.at) return { Thought: entry.Thought.slice(0, event.at) + event.text };
  return null;
}

/** `event` with the later `next` joined to it, when the two are about the same text. */
function join(event: Event, next: Append): Event | null {
  if (event.type === "entry") {
    const entry = appendTo(event.entry, next);
    return entry === null ? null : { ...event, entry };
  }
  if (event.type !== "append" || next.at < event.at || next.at > event.at + event.text.length) return null;
  return { ...event, text: event.text.slice(0, next.at - event.at) + next.text };
}

/** How long a batch waits when no frame comes: a hidden window gets no animation frames. */
const MAX_WAIT_MS = 50;
/** A batch this long goes out at once rather than wait for the frame. */
const MAX_BATCH = 500;

export interface BatchedEvent {
  hostId: string;
  event: Event;
}

export interface EventBatcher {
  push(hostId: string, event: Event): void;
  /** Apply everything queued now: before a resync, and in tests. */
  flush(): void;
  /** Discard one host's pending events without applying them or disturbing other hosts. */
  drop(hostId: string): void;
}

export function createEventBatcher(
  apply: (hostId: string, event: Event) => void,
  applyBatch?: (batch: readonly BatchedEvent[]) => void,
): EventBatcher {
  let queue: (BatchedEvent | null)[] = [];
  /** Where each thread's queued entries sit, by `host|thread|index`, since the last other event about that thread. */
  const entries = new Map<string, number>();
  const byThread = new Map<string, string[]>();
  /** Where each thread's queued `thread` summary sits, by `host|thread`, since the last other event about that thread. */
  const threadSummaries = new Map<string, number>();
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const threadKey = (hostId: string, threadId: string) => `${hostId}\u0000${threadId}`;

  const forgetThread = (key: string) => {
    for (const entryKey of byThread.get(key) ?? []) entries.delete(entryKey);
    byThread.delete(key);
    threadSummaries.delete(key);
  };

  const flush = () => {
    if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
    frame = null;
    timer = null;
    const batch = queue;
    queue = [];
    // Reused across frames: clearing keeps the maps' buckets instead of allocating new ones every frame.
    entries.clear();
    byThread.clear();
    threadSummaries.clear();
    if (applyBatch !== undefined) {
      const items = batch.filter((item): item is BatchedEvent => item !== null);
      if (items.length > 0) applyBatch(items);
      return;
    }
    for (const item of batch) {
      if (item !== null) apply(item.hostId, item.event);
    }
  };

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(flush, MAX_WAIT_MS);
    if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(flush);
  };

  const append = (hostId: string, event: Event) => {
    if (event.type === "entry" || event.type === "append") {
      const thread = threadKey(hostId, event.threadId);
      // An event about this thread came between any queued summary and a later one: it no longer replaces it.
      threadSummaries.delete(thread);
      const key = `${thread}\u0000${event.index}`;
      const at = entries.get(key);
      const held = at === undefined ? null : queue[at];
      const joined = held && event.type === "append" ? join(held.event, event) : event;
      if (at !== undefined && joined !== null) {
        queue[at] = { hostId, event: joined };
        return;
      }
      entries.set(key, queue.length);
      const keys = byThread.get(thread);
      if (keys === undefined) byThread.set(thread, [key]);
      else keys.push(key);
    } else if (event.type === "thread") {
      const thread = threadKey(hostId, event.thread.id);
      const at = threadSummaries.get(thread);
      const held = at === undefined ? null : queue[at];
      if (at !== undefined && held && held.event.type === "thread") {
        queue[at] = { hostId, event };
        return;
      }
      threadSummaries.set(thread, queue.length);
      queue.push({ hostId, event });
      return;
    } else if (event.type === "truncate" || event.type === "state") {
      forgetThread(threadKey(hostId, event.threadId));
    } else if (event.type === "threadRemoved") {
      forgetThread(threadKey(hostId, event.id));
    }
    queue.push({ hostId, event });
  };

  const drop = (hostId: string) => {
    // Nothing of this host's is queued: leave the batch (and its coalescing) exactly as it is.
    if (!queue.some((item) => item !== null && item.hostId === hostId)) return;
    const remaining = queue.filter((item) => item === null || item.hostId !== hostId);
    queue = [];
    entries.clear();
    byThread.clear();
    threadSummaries.clear();
    for (const item of remaining) {
      if (item !== null) append(item.hostId, item.event);
    }
  };

  const push = (hostId: string, event: Event) => {
    append(hostId, event);
    if (queue.length >= MAX_BATCH) flush();
    else schedule();
  };

  return { push, flush, drop };
}
