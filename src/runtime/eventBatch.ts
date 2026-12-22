import type { Event } from "@/protocol/Event";

/**
 * Host events gathered into one store update per frame. A streaming reply arrives as a stream of whole-entry events,
 * several a frame with a few threads working; each one applied on its own is a store write and a React commit, and
 * the screen shows only the last one anyway.
 *
 * Events go out in the order they came. An `entry` event replaces an earlier queued one for the same entry, when no
 * other event about that thread came between them: an entry event carries the whole entry, so the later one says
 * everything the earlier did.
 */

/** How long a batch waits when no frame comes: a hidden window gets no animation frames. */
const MAX_WAIT_MS = 50;
/** A batch this long goes out at once rather than wait for the frame. */
const MAX_BATCH = 500;

interface Queued {
  hostId: string | undefined;
  event: Event;
}

export interface EventBatcher {
  push(hostId: string | undefined, event: Event): void;
  /** Apply everything queued now: before a resync, and in tests. */
  flush(): void;
  /** Discard one host's pending events without applying them or disturbing other hosts. */
  drop(hostId: string | undefined): void;
}

export function createEventBatcher(apply: (hostId: string | undefined, event: Event) => void): EventBatcher {
  let queue: (Queued | null)[] = [];
  /** Where each thread's queued entries sit, by `host|thread|index`, since the last other event about that thread. */
  let entries = new Map<string, number>();
  let byThread = new Map<string, string[]>();
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const threadKey = (hostId: string | undefined, threadId: string) => `${hostId ?? ""}\u0000${threadId}`;

  const forgetThread = (key: string) => {
    for (const entryKey of byThread.get(key) ?? []) entries.delete(entryKey);
    byThread.delete(key);
  };

  const flush = () => {
    if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
    frame = null;
    timer = null;
    const batch = queue;
    queue = [];
    entries = new Map();
    byThread = new Map();
    for (const item of batch) {
      if (item !== null) apply(item.hostId, item.event);
    }
  };

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(flush, MAX_WAIT_MS);
    if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(flush);
  };

  const append = (hostId: string | undefined, event: Event) => {
    if (event.type === "entry") {
      const thread = threadKey(hostId, event.threadId);
      const key = `${thread}\u0000${event.index}`;
      const at = entries.get(key);
      if (at !== undefined) {
        queue[at] = { hostId, event };
        return;
      }
      entries.set(key, queue.length);
      const keys = byThread.get(thread);
      if (keys === undefined) byThread.set(thread, [key]);
      else keys.push(key);
    } else if (event.type === "truncate" || event.type === "state") {
      forgetThread(threadKey(hostId, event.threadId));
    } else if (event.type === "threadRemoved") {
      forgetThread(threadKey(hostId, event.id));
    }
    queue.push({ hostId, event });
  };

  const drop = (hostId: string | undefined) => {
    const remaining = queue.filter((item) => item === null || item.hostId !== hostId);
    queue = [];
    entries = new Map();
    byThread = new Map();
    for (const item of remaining) {
      if (item !== null) append(item.hostId, item.event);
    }
  };

  const push = (hostId: string | undefined, event: Event) => {
    append(hostId, event);
    if (queue.length >= MAX_BATCH) flush();
    else schedule();
  };

  return { push, flush, drop };
}
